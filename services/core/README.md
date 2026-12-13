# Timbre Core

Gateway y worker de facturación electrónica de Costa Rica.

Este documento es la guía de **operación**: levantar el stack, migraciones, comandos de verificación y la compuerta de aceptación del sandbox de Hacienda. Si vas a **integrar** con la API (qué hace Timbre, cómo dar de alta un emisor, emitir una factura, verificar un webhook y descargar artefactos fiscales), leé en su lugar el [manual del producto](../../docs/manual.md).

## Procesos

- `api` autentica proyectos, da de alta emisores, deriva el impuesto de cada línea desde el catálogo CAByS, valida y calcula facturas, asigna la numeración fiscal, congela la instantánea y encola el procesamiento. Nunca espera a Hacienda.
- `worker` corre dos ciclos independientes sin exponer un puerto HTTP: la máquina de estados fiscal (generar → firmar → enviar → sondear → veredicto terminal) sobre BullMQ, y el ciclo de entrega de webhooks que drena el outbox.
- `migrate` aplica las migraciones de base de datos antes de que arranquen los procesos de la aplicación.
- `seed` crea el proyecto y el emisor de desarrollo local una vez que terminan las migraciones.

Implementado: el dominio FE v4.4 completo y su calculadora, el servicio del catálogo CAByS, la derivación autoritativa de impuestos (tarifa CAByS + régimen del emisor + exoneración del receptor, con rastro de procedencia y la versión del catálogo fijada en la factura), numeración atómica, generación de XML validado contra XSD, firma XAdES, autenticación, envío y sondeo contra Hacienda, la API del ciclo de vida de la factura, webhooks firmados, descarga de artefactos y la representación PDF imprimible de los documentos aceptados (con la marca del emisor, anunciada por `invoice.representation_ready`).

No implementado: enviar los documentos por correo al receptor (lo entrega quien integra; ver el manual), derivación de tarifas reducidas por actividad e impuestos específicos (ambos diferidos por decisión), emisores `zona_franca` (rechazados, no soportados) y líneas de surtido CAByS (`detalleSurtido`).

## Desarrollo local con Docker

Docker con Docker Compose es el único requisito del host. Corré todos los comandos de este README desde la raíz del repositorio.

Levantá el stack de desarrollo completo:

```bash
docker compose up --build
```

La API queda disponible en <http://127.0.0.1:3000>. En el stack de desarrollo, la documentación interactiva está en <http://127.0.0.1:3000/docs> y el documento OpenAPI en <http://127.0.0.1:3000/openapi.json>. Tanto la API como el worker usan recarga en caliente. PostgreSQL y Redis son privados a la red de Compose y no se exponen en puertos del host.

Compose trae valores por defecto seguros para local. Para personalizarlos, copiá la plantilla antes de levantar el stack:

```bash
cp .env.example .env
```

Compose lee el `.env` de la raíz solo para interpolar las expresiones `${VARIABLE}` de `compose.yaml`; no inyecta automáticamente cada entrada de `.env` en los contenedores. El archivo de Compose mapea explícitamente cada valor soportado hacia los servicios que lo usan.

Mantené `DATABASE_URL` sincronizada al cambiar `POSTGRES_USER`, `POSTGRES_PASSWORD` o `POSTGRES_DB`. Codificá con porcentaje (percent-encode) los caracteres reservados de URI en las credenciales incrustadas en `DATABASE_URL`; PostgreSQL sigue recibiendo los valores crudos correspondientes.

### Identidad y credenciales de desarrollo

Los valores por defecto de abajo son públicos y solo para desarrollo. Nunca los uses en producción ni con datos reales de contribuyentes:

- API key: `timbre-local-development-key`
- ID del proyecto: `11111111-1111-4111-8111-111111111111`
- ID del emisor: `22222222-2222-4222-8222-222222222222`

El certificado P12 sembrado, su contraseña y el usuario y la contraseña de Hacienda son deliberadamente falsos. No pueden firmar documentos ni autenticarse con Hacienda. `LOCAL_DEVELOPMENT_SEED_ENABLED=true` existe solo como compuerta explícita de seguridad del seed local; no debe habilitarse como mecanismo de siembra en producción.

Con el stack saludable, esta sonda autenticada dentro del contenedor pide un ID de factura válido pero inexistente e imprime el estado esperado `404`:

```bash
docker compose exec api bun -e 'const response = await fetch("http://127.0.0.1:3000/core/v1/invoices/00000000-0000-4000-8000-000000000000", { headers: { Authorization: "Bearer timbre-local-development-key" } }); console.log(response.status); if (response.status !== 404) process.exit(1)'
```

## Operación

Inspeccioná los servicios, seguí los logs de la aplicación o detené el stack:

```bash
docker compose ps
docker compose logs --follow api worker
docker compose down
```

Los volúmenes nombrados de PostgreSQL y Redis persisten tras `docker compose down`. El siguiente comando es destructivo: también borra todos los datos locales de base de datos y de colas guardados en esos volúmenes.

```bash
docker compose down -v
```

## Verificación y mantenimiento solo con contenedores

Corré los tests, la verificación de tipos y el build dentro de la imagen de la API:

```bash
docker compose run --rm api bun test
docker compose run --rm api bun run typecheck
docker compose run --rm api bun run build
```

Corré las migraciones o el seed de desarrollo manualmente dentro de sus contenedores dedicados:

```bash
docker compose run --rm migrate
docker compose run --rm seed
```

Los trabajos de migración y seed ya corren automáticamente durante `docker compose up`. El seed de desarrollo es idempotente y está protegido por `LOCAL_DEVELOPMENT_SEED_ENABLED=true`. Se puede volver a correr sin problema contra una base sembrada antes de que se fijaran las variables `LOCAL_*_ID`: donde ya existe una fila bajo su clave natural (hash de la API key, emisor por cuenta, credencial por emisor y ambiente), el seed adopta esa fila en lugar de insertar una segunda.

Las dependencias se instalan en la imagen al construirla, así que tras cambiar `package.json` o `bun.lock` hay que reconstruir las imágenes o los contenedores fallan al importar por un paquete faltante:

```bash
docker compose build api worker
docker compose up -d --build
```

## Documentación de la API

El stack de desarrollo de Compose habilita la documentación de la API por defecto. `GET /docs` y `GET /openapi.json` no tienen autenticación a propósito y no están cubiertos por el límite de tasa por proyecto. `API_DOCS_ENABLED`, junto con los controles de despliegue y de acceso a la red, forman su frontera de acceso; no consideres la autenticación por API key del proyecto como protección de estas rutas. No habilites la documentación en producción salvo que exponerla sea una decisión operativa explícita.

El navegador de quien visita descarga el script de Scalar fijado a una versión exacta desde `https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.62.9`. Quien opera debe contemplar el acceso de red del navegador, y la Content Security Policy debe permitir ese origen y recurso exactos de jsDelivr donde corresponda.

## Webhooks

Los veredictos fiscales terminales (`invoice.accepted`, `invoice.rejected`, `invoice.permanent_error`), dos hitos (`invoice.finalized`, `invoice.processing`) y el resultado del PDF (`invoice.representation_ready`, con un enlace y un hash por cada artefacto, e `invoice.representation_failed`) se entregan a los endpoints que un proyecto registra en `/core/v1/webhooks/endpoints`. Los registros de entrega se crean en la misma transacción de PostgreSQL que el evento del ciclo de vida de la factura que reportan, así que un veredicto confirmado siempre debe su notificación; la entrega en sí es al-menos-una-vez y acotada, y una caída del consumidor nunca cambia el estado fiscal de una factura.

Registrar un endpoint devuelve su secreto de firma exactamente una vez: Timbre guarda solo un sobre cifrado y no puede mostrarlo de nuevo. Se rota con `POST /core/v1/webhooks/endpoints/{id}/secrets`: el secreto anterior sigue firmando durante `WEBHOOK_SECRET_OVERLAP_SECONDS` (`?overlapSeconds=` lo sobrescribe), de modo que los consumidores pueden adoptar el nuevo secreto sin un despliegue coordinado. `POST .../{id}/test` encola un payload `webhook.test` por el outbox ordinario, y `GET /core/v1/webhooks/deliveries` devuelve la evidencia de entrega (intentos, código de estado, muestra redactada de la respuesta).

Cada solicitud lleva:

```
Timbre-Delivery-Id: <uuid>            estable entre reintentos; deduplicá por él
Timbre-Event-Type:  invoice.accepted
Timbre-Signature:   t=<unix-seconds>,v1=<hex>[,v1=<hex>]
```

Procedimiento de verificación, sobre el cuerpo **crudo** de la solicitud:

1. Extraé `t` y cada valor `v1` de `Timbre-Signature`.
2. Rechazá la solicitud cuando `|now - t|` supere tu tolerancia (300 segundos es un valor razonable). Con el id de entrega ligado a la firma, esta es la defensa contra repetición.
3. Calculá `HMAC-SHA256(secret, "v1:" + deliveryId + ":" + t + ":" + rawBody)` y aceptá cuando coincida con cualquiera de los `v1` presentados mediante una comparación en tiempo constante. Durante una rotación hay más de un `v1`; coincidir con cualquiera es éxito.

No vuelvas a serializar el JSON antes de verificar: la firma cubre los bytes exactos enviados.

## Artefactos fiscales

`GET /core/v1/invoices/{id}/artifacts/{artifactType}` devuelve los bytes almacenados de `generated_xml`, `signed_xml`, `hacienda_response_xml` o `representation_pdf`. `GET /core/v1/invoices/{id}` lista los almacenados como enlaces en `artifacts`, con el estado del PDF en `representation`. `ETag` lleva el SHA-256 registrado cuando se escribió el artefacto, para que quien llama confirme que recibió el mismo documento que Timbre firmó y envió. Cada descarga agrega un evento `artifact_downloaded` a la pista de auditoría de la factura, visible mediante `GET /core/v1/invoices/{id}/events`.

## Convenciones de la API

Las descripciones de la API, los identificadores del código, los mensajes HTTP y todos los identificadores internos y externos permanecen solo en inglés. Las interfaces de usuario y los clientes deben traducir las claves estables de estado y de error mediante i18n.

## Catálogo CAByS

El Catálogo de Bienes y Servicios (CAByS) de Hacienda se guarda como una serie de instantáneas inmutables con fecha de vigencia, en lugar de consultarse en vivo: cada archivo ingerido se convierte en su propia versión del catálogo, y una consulta o búsqueda se resuelve contra la versión activa a una fecha dada. Cargar una versión nueva decide qué impuesto derivará cada factura futura, así que es una acción de operación con acceso a shell, no un endpoint de la API:

```bash
docker compose run --rm api bun run cabys:ingest <path> --effective-from YYYY-MM-DD [--activate]
```

- `<path>`: una instantánea JSONL normalizada, una fila CAByS por línea (la forma exacta está en `src/cabys/snapshot.ts`), resuelta relativa al directorio de trabajo del contenedor. `test/fixtures/cabys/snapshot-2026-01-01.jsonl` es un fixture de 5 códigos solo para uso local; todavía no hay una fuente masiva conectada.
- `--effective-from YYYY-MM-DD`: obligatorio; la fecha desde la que la versión empieza a atender consultas una vez activa.
- `--activate`: opcional. Sin él, la versión se ingiere pero permanece inactiva.

La ingesta es idempotente por contenido: el SHA-256 se calcula sobre los bytes crudos del archivo, no sobre las filas analizadas, y se compara con toda versión existente antes de escribir nada, así que volver a correrla sobre el mismo archivo reporta el id de la versión existente y no escribe nada. Una versión cuyo número de filas es menos de la mitad del de su predecesora se rechaza de plano por considerarse una descarga truncada y no una revisión.

La activación es un paso separado y deliberado de la ingesta. Una versión recién ingerida se escribe en la base de datos pero es invisible para las rutas de lectura del propio catálogo (la consulta y la búsqueda solo resuelven la versión activa en una fecha dada), así que puede quedar cargada e inspeccionada (consultá `cabys_codes` por su id de versión directamente) antes de que algo la vuelva autoritativa. Volvé a correr el comando con `--activate`, o incluí el flag desde la primera vez, cuando el contenido se vea bien.

### Leer el catálogo

`GET /core/v1/catalogs/cabys` es la única superficie de API del servicio sobre el catálogo: la ingesta y la activación siguen siendo solo por CLI, como se explicó. Como toda ruta `/core/v1/*`, requiere `Authorization: Bearer <api-key>`.

| Parámetro de consulta | Obligatorio | Significado |
| --- | --- | --- |
| `q` | sí | Mínimo 2 caracteres. Una cadena numérica coincide con un prefijo de código; cualquier otra cosa coincide con la descripción, sin distinguir mayúsculas. |
| `asOf` | no | `YYYY-MM-DD`. Por defecto, hoy en hora de Costa Rica (UTC-6, sin horario de verano), la misma convención que usa `FechaEmision`, de modo que una búsqueda y una factura emitida en el mismo minuto nunca discrepen sobre qué versión del catálogo está vigente. |
| `limit` | no | 1 a 100, por defecto 25. |

```bash
curl -H "Authorization: Bearer $API_KEY" \
  "http://127.0.0.1:3000/core/v1/catalogs/cabys?q=arroz&asOf=2026-06-01"
```

La respuesta trae tanto las coincidencias como la versión del catálogo de la que provienen:

```json
{
  "catalogVersion": { "id": "...", "effectiveFrom": "2026-06-01" },
  "results": [
    { "code": "2312000000300", "description": "Harina de arroz", "rate": "13.00", "isService": false, "status": "", "catalogVersionId": "..." }
  ]
}
```

Si ninguna versión del catálogo está vigente en `asOf`, se reporta `503 catalog_unavailable`: una señal de caída, nunca un resultado vacío. Un `asOf` bien formado pero imposible (por ejemplo `2026-13-45`) reporta `400`, no `503`.

La detección de deriva reporta; nunca corrige. `detectCabysDrift` (`src/cabys/drift-detector.ts`) compara la versión activa contra la consulta en vivo `/fe/cabys` de Hacienda, revisando antes los códigos realmente facturados en facturas reales que la cola larga, y registra una fila en `cabys_drift_events` cuando una tarifa cambió o un código desapareció aguas arriba. Nunca reescribe `cabys_codes`: una corrección automática cambiaría el impuesto de facturas en vuelo sin que nadie lo decida, que es exactamente lo que fijar una versión busca evitar. **Todavía no tiene un ejecutor programado**: hoy solo corre desde sus propios tests.

### Cotizar una venta sin emitir nada

`POST /core/v1/quotes` corre la misma derivación guiada por CAByS y el mismo cálculo monetario que corre una factura real (misma versión del catálogo, misma tabla de tarifas, mismas reglas de régimen, el mismo `calculateInvoice`) y se detiene ahí: sin consecutivo consumido, sin clave asignada, sin nada firmado ni almacenado. La ruta de facturas y este endpoint llaman a las mismas funciones (`deriveSaleLines` / `assembleSaleLine` en `src/invoices/quote-service.ts`), que es lo que evita que una cotización y la factura que le sigue discrepen. Como toda ruta `/core/v1/*`, requiere `Authorization: Bearer <api-key>`.

El cuerpo de la solicitud lleva solo lo que puede mover un número: no hay receptor ni medio de pago, porque ninguno lo mueve:

| Campo | Obligatorio | Significado |
| --- | --- | --- |
| `issuerId` | sí | Limitado al proyecto que llama, de modo que un proyecto no puede cotizar contra el emisor de otro. Su `taxRegime` es parte de la respuesta. |
| `issueDate` | no | `YYYY-MM-DD`; selecciona la versión del catálogo, igual que la `FechaEmision` de una factura. Por defecto, hoy en hora de Costa Rica (UTC-6, sin horario de verano). |
| `lines` | sí | De 1 a 1000 líneas de venta: `lineNumber`, `cabys`, `detail`, `quantity`, `unitOfMeasure`, `unitPrice`, más los campos opcionales de línea. Un impuesto o campo monetario derivado aquí se rechaza con `tax_supplied_by_caller`. |
| `currency` | no | `{ code, exchangeRate }`, devuelto tal cual: nunca se convierte ningún monto. Por defecto CRC a la par. |
| `exoneration` | no | `{ authorizationNumber }`. Se resuelve una vez por documento contra Hacienda y luego se aplica por línea según la cobertura CAByS. |
| `otherCharges` | no | Hasta 15, pasados a la calculadora con la forma del XSD. |
| `expectedTotal` | no | Una verificación cruzada, nunca una sobrescritura: la cotización se rechaza si discrepa. |

```bash
curl -X POST http://127.0.0.1:3000/core/v1/quotes \
  -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -d '{"issuerId": "22222222-2222-4222-8222-222222222222",
       "issueDate": "2026-07-22",
       "lines": [{"lineNumber": 1, "cabys": "2312000000300",
                  "detail": "Harina de arroz, saco de 25 kg",
                  "quantity": "2.000", "unitOfMeasure": "Unid",
                  "unitPrice": "5000.00000"}]}'
```

La respuesta trae `lines`, el `resumen` completo, `warnings`, el `catalogVersion` contra el que se resolvió cada línea (una cotización nunca abarca dos versiones) y `provenance`: por línea, la tarifa del catálogo, el id de la regla que la mapeó a un `CodigoTarifaIVA`, la `confidence` de esa regla (`confirmed` o `provisional`) y las reglas de contexto que se activaron. Solo `R-RATE-13` es `confirmed`; ver el [manual](../../docs/manual.md#procedencia-y-reproducibilidad).

Los rechazos son 422 con los códigos de error de derivación de impuestos, `400` para `exoneration_authorization_malformed` (un valor que no podía ser un número de autorización, así que no se intentó consulta), `404` para un emisor fuera del proyecto y `503 catalog_unavailable` cuando ninguna versión está vigente en la fecha cotizada. El [manual del producto](../../docs/manual.md#errores-de-derivación-de-impuestos) explica qué significa cada uno para quien integra.

El cliente CAByS también tiene un test de contrato en vivo, protegido de la misma forma que la compuerta de aceptación del sandbox de abajo, para que la suite ordinaria nunca dependa de que Hacienda esté accesible. No necesita credenciales: el endpoint es público:

```bash
docker compose run --rm -e RUN_HACIENDA_CABYS_LIVE=true api bun test src/hacienda/cabys-live.test.ts
```

## Compuerta de aceptación del sandbox de Hacienda

`bun run test:sandbox` envía un documento FE 4.4 completo al sandbox real de Hacienda por la ruta de código de producción (alta, numeración, generación de XML, validación XSD, firma XAdES, envío y sondeo) y pasa solo con un `aceptado` oficial. Es la compuerta de liberación del hito; un `rechazado` se reporta con su evidencia pero no la satisface.

Deben cumplirse ambas condiciones antes de enviar nada:

1. la aceptación explícita `TIMBRE_SANDBOX_ACCEPTANCE=true`, que `test:sandbox` y `sandbox:smoke` definen en línea, de modo que la aceptación vive en la invocación y no en un archivo `.env` donde persistiría sin que nadie lo note; y
2. las credenciales montadas.

Eso significa que un `bun test` simple nunca presenta un documento, ni siquiera en una máquina que mantiene credenciales montadas. Solo un `true` estricto abre la compuerta (`1`, `yes` y similares no) y, cuando el flag está ausente, ni siquiera se leen los archivos de secretos.

La compuerta es además **solo sandbox**: el ambiente está fijo en la fila del proyecto, la credencial del emisor y el endpoint de recepción, así que ninguna configuración puede apuntarla a producción. Cuando falta cualquiera de las dos condiciones, se omite e indica cuál; nunca imprime un PIN de certificado, una contraseña del IdP ni un token.

Las credenciales se leen de archivos montados en modo solo lectura dentro del contenedor, no de valores de entorno. Colocalas en un directorio (por defecto `./secrets`, se cambia con `TIMBRE_SANDBOX_SECRETS_DIR`) y apuntá las cuatro variables `*_PATH` a sus rutas dentro del contenedor, bajo `/run/secrets/hacienda`:

| Archivo | Variable | Contenido |
| --- | --- | --- |
| `certificate.p12` | `TIMBRE_SANDBOX_CERTIFICATE_PATH` | El certificado PKCS#12 de sandbox del emisor |
| `certificate.pin` | `TIMBRE_SANDBOX_CERTIFICATE_PIN_PATH` | Su PIN |
| `username` | `TIMBRE_SANDBOX_USERNAME_PATH` | Usuario del IdP de Hacienda |
| `password` | `TIMBRE_SANDBOX_PASSWORD_PATH` | Contraseña del IdP de Hacienda |

`TIMBRE_SANDBOX_ISSUER_IDENTIFICATION` y `TIMBRE_SANDBOX_ACTIVITY_CODE` también son obligatorias (ninguna es secreta). Opcionales: `TIMBRE_SANDBOX_ISSUER_IDENTIFICATION_TYPE` (por defecto `02`), `TIMBRE_SANDBOX_ISSUER_NAME`, `TIMBRE_SANDBOX_RECEIVER_IDENTIFICATION` y `_TYPE` (por defecto: autofacturación) y `TIMBRE_SANDBOX_EMAIL`. Ver `.env.example`.

```bash
docker compose run --rm api bun run test:sandbox   # la compuerta, como test
docker compose run --rm api bun run sandbox:smoke  # la misma corrida, con salida para operación
```

La corrida registra evidencia (clave, consecutivo, marcas de tiempo, hashes SHA-256 de los artefactos, una verificación XAdES independiente del XML firmado almacenado y un extracto redactado de la respuesta de Hacienda), y la factura, sus artefactos y su registro de eventos quedan en la base de datos para inspección.

Para correr la compuerta desde un `bun test` directo (en lugar de los scripts de arriba), pasá el flag explícitamente: `docker compose run --rm -e TIMBRE_SANDBOX_ACCEPTANCE=true api bun test src/e2e/hacienda-sandbox.test.ts`.

Antes de desplegar una compilación a producción, pasale esta compuerta. Una suite local en verde es necesaria pero no suficiente: el fixture de aceptación debe haber sido aceptado por el sandbox de Hacienda desde esa misma compilación.

## Métricas

`GET /core/v1/ops/metrics` sirve la exposición de Prometheus para el proyecto que
llama, junto al JSON de `GET /core/v1/ops/summary`.

```
timbre_invoices{project="...",status="accepted"} 4000
timbre_invoices_non_terminal{project="..."} 0
timbre_invoices_stuck{project="..."} 0
timbre_invoices_stuck_oldest_age_seconds{project="..."} 1800
timbre_webhook_deliveries_pending{project="..."} 5
```

Está limitado a un proyecto, porque la key de proyecto es la única autenticación
que tiene la API: un scraper corre un objetivo por proyecto. La vista de operador
entre cuentas requiere una autenticación de operador real y está ausente a
propósito, en lugar de aproximarse.

Se rige por tres reglas, cada una evita una forma en que un endpoint de métricas
miente:

- **Las edades son segundos.** El sufijo `_seconds` es lo que asumen todos los
  paneles y umbrales de alerta; emitir milisegundos bajo ese nombre es un error
  silencioso de factor 1000 en cada alerta construida sobre él.
- **Una edad ausente no emite muestra**, en lugar de cero. Cero significa "el
  elemento más antiguo es nuevo", que es lo opuesto a "no hay elementos": una
  cola vacía se vería como una línea plana y sana para siempre. Los conteos son
  distintos: cero facturas atascadas es un cero real y útil, y se emite.
- **Los ids de factura se cuentan, nunca se exportan.** `/summary` nombra los
  documentos atascados porque es una lectura autenticada para un proyecto; las
  métricas se raspan, se retienen y con frecuencia se envían a un panel de
  terceros. Además, una etiqueta con valor UUID es un problema de cardinalidad
  sin límite.

## Plano de control

El aprovisionamiento (crear cuentas, proyectos y API keys) vive detrás de su
propia credencial en `/core/v1/control`, y **no se monta en absoluto salvo que
`TIMBRE_CONTROL_PLANE_TOKEN` esté definido**. Un despliegue autoalojado con un
solo contribuyente no tiene nada que aprovisionar, así que la superficie no
debería existir para ser sondeada.

```sh
export TIMBRE_CONTROL_PLANE_TOKEN=$(openssl rand -base64 48)

curl -X POST localhost:3000/core/v1/control/accounts   -H "authorization: Bearer $TIMBRE_CONTROL_PLANE_TOKEN"   -H 'content-type: application/json'   -d '{"name":"Contadores CR"}'

curl -X POST localhost:3000/core/v1/control/accounts/$ACCOUNT/projects   -H "authorization: Bearer $TIMBRE_CONTROL_PLANE_TOKEN"   -H 'content-type: application/json'   -d '{"name":"production","environment":"production",
       "webhookUrl":"https://example.com/hook","rateLimit":1000}'

curl -X POST localhost:3000/core/v1/control/projects/$PROJECT/api-keys   -H "authorization: Bearer $TIMBRE_CONTROL_PLANE_TOKEN"
```

Que los documentos aceptados de una cuenta reciban un PDF es una capacidad que el
plano de control activa o desactiva, igual que las dos asignaciones:
`POST /core/v1/control/accounts/$ACCOUNT/features` con
`{"representationEnabled": false}` para un plan que no incluye PDF. Por defecto es
`true`, así que un despliegue autoalojado y toda cuenta anterior al flag siguen
generándolo. Aplica a los documentos aceptados a partir de ese momento.

Ver `docs/architecture/tenancy.md` para cómo esto separa un despliegue autoalojado
de uno multiinquilino.

### Dos credenciales que nunca deben cruzarse

| | token de control | API key de proyecto |
| --- | --- | --- |
| Crear cuentas, proyectos, keys | sí | **no** |
| Emitir y leer documentos | **no** | sí, dentro de su propia cuenta |
| En manos de | el plano de control del despliegue | el cliente |

Una key de proyecto que pudiera crear cuentas sería una escalada de privilegios
de un cliente hacia todos, así que son superficies separadas y no un permiso más
dentro de la misma key. El gateway registra las rutas de control **antes** del
middleware de key de proyecto que coincide con `/core/v1/*`, y
`routes/control.test.ts` fija ambas direcciones (una key de proyecto es rechazada
en el plano de control, y el token de control es rechazado en las rutas del
cliente), porque ese orden es el tipo de cosa que una edición posterior podría
deshacer en silencio.

### De qué se cuida

**El secreto de la API key se muestra una sola vez.** Solo se guarda su SHA-256 y
ninguna ruta de lectura lo devuelve de nuevo: una key recuperable desde la base
de datos es una key que una persona operadora, un respaldo o un volcado pueden
usar para presentar documentos como contribuyente ajeno. Lleva el prefijo
`timbre_sk_` para que una fuga sea fácil de encontrar con grep y de detectar con
herramientas de escaneo de secretos.

**El token se compara en tiempo constante**, y cada rechazo es idéntico byte por
byte sin importar qué falló: un mensaje que distinguiera "sin encabezado" de
"token incorrecto" le diría a quien sondea que el plano de control está habilitado
aquí.

**Un tiempo de revocación nunca se mueve.** Revocar dos veces conserva el primero:
el momento en que una credencial dejó de ser válida es un hecho de auditoría.

**Nada se crea a medio conectar.** Un proyecto bajo una cuenta inexistente
autenticaría keys hacia la nada, y cada consulta de alcance del código se une a
través de la cuenta, así que la referencia se verifica y no se da por buena. Las
URL de webhook deben ser `https`: las notificaciones de facturas llevan una clave
y una identificación de contribuyente.

### Qué deliberadamente no hace

Usuarios, sesiones, permisos, planes, facturación. Eso le corresponde a quien
llame, y dejarlo fuera es lo que permite que el mismo motor sirva a un
contribuyente autoalojado y a una oferta alojada multiinquilino sin saber en
cuál está.

## Gestión de llaves

Los secretos en reposo (el PKCS#12, su PIN, la contraseña del IdP de Hacienda)
pasan por `KeyProvider` (`lib/key-provider.ts`). Hay tres implementaciones,
elegidas solo por configuración; `createKeyProvider` es la única fábrica desde la
que construyen todos los puntos de entrada, porque una API que sella sobres que
el worker no puede abrir sería el peor bug disponible aquí.

| configuración | proveedor | custodia |
| --- | --- | --- |
| nada definido (por defecto) | `localMasterKeyProvider` | `TIMBRE_MASTER_KEY`, en el entorno de este proceso |
| `TIMBRE_KEY_CURRENT_ID` + `TIMBRE_KEY_CURRENT` | `rotatingKeyProvider` | igual, pero la llave tiene nombre y es rotable |
| `TIMBRE_TRANSIT_URL` + `TIMBRE_TRANSIT_TOKEN` | `transitKeyProvider` | un gestor de llaves externo del que este proceso nunca tiene una llave |

### ¿Alcanza con la opción por defecto?

Depende de quién seas, y la respuesta honesta no es la misma para todos.

`localMasterKeyProvider` **no es criptografía débil**: es AES-256-GCM, la misma
primitiva que usa la ruta del gestor de llaves. Lo que le falta es CUSTODIA. La
llave vive en el entorno del proceso, de modo que:

- un volcado de la base de datos más un `.env` filtrado es cada certificado de
  firma almacenado;
- no hay forma de revocar el acceso de la aplicación después del hecho;
- nada registra que un certificado se haya abierto alguna vez.

**Autoalojar un solo contribuyente, en una máquina que controlás:** la opción por
defecto es defendible. Definí una `TIMBRE_MASTER_KEY` real (el valor por defecto
de Compose son 32 bytes en cero, un valor publicado) y protegela como al propio
certificado. Con `NODE_ENV=production` (la imagen de producción lo fija) el proceso
se niega a arrancar con la llave en cero.

**Custodiar certificados de otras personas:** no lo es. Una sola fuga del entorno
es la identidad de firma de todos los clientes, y no podés demostrarle a ninguno
que no ocurrió.

### El gestor de llaves externo: OpenBao

```sh
docker compose -f compose.yaml -f compose.kms.yaml up -d
docker compose -f compose.yaml -f compose.kms.yaml exec api bun run kms:init
```

**OpenBao**, no HashiCorp Vault: Vault pasó a la BUSL en 2023 y ya no es software
libre. OpenBao es el fork de la Linux Foundation bajo MPL-2.0, compatible a nivel
de API y autoalojable en un solo contenedor. Un KMS en la nube (AWS, GCP, Azure)
implementa las mismas dos operaciones y se conecta detrás de `TransitClient` sin
que cambie ningún llamador.

**No se escribió ningún servidor de llaves aquí, y es deliberado.** La criptografía
ya estaba resuelta; lo que aporta un gestor de llaves es control de acceso,
auditoría, sellado y desellado, alta disponibilidad y respaldo del material de
llaves. Construir eso mal es peor que no tenerlo, porque otorga una confianza que
no se ha ganado.

**Cifrado de sobre, no cifrado remoto.** Transit cifraría con gusto cualquier
payload, y usarlo así sería incorrecto por partida doble: un PKCS#12 pesa varios
kilobytes y cada firma se volvería una ida y vuelta que lo lleva, y el gestor de
llaves terminaría guardando la llave privada del contribuyente, lo opuesto al
objetivo. Por eso cada secreto se cifra localmente bajo una **llave de datos de
un solo uso** y solo esa llave de 32 bytes se envía a envolver. El gestor de
llaves nunca ve un certificado.

`compose.kms.yaml` corre OpenBao en modo `-dev`: en memoria, autodesellado, con
un token raíz fijo. Cada una de esas características es incorrecta para
producción, que necesita almacenamiento persistente, una estrategia real de
desellado y un AppRole acotado en lugar de root. **Reiniciar ese contenedor
destruye la llave de Transit y todo secreto sellado bajo ella**: aceptable para
una base de datos de desarrollo, catastrófico en cualquier otro lado.

### Adoptar un gestor de llaves es una migración, no un precipicio

Todo certificado ya almacenado se selló bajo `TIMBRE_MASTER_KEY`, que el gestor de
llaves nunca tuvo. Por eso el proveedor Transit mantiene a la llave local capaz de
**leer** mientras todo lo nuevo se sella en el gestor de llaves:

```sh
# 1. Configurá el gestor de llaves en api Y worker, y reinícialos.
#    TIMBRE_MASTER_KEY se queda exactamente como está.
# 2. Mové lo que ya está almacenado.
docker compose exec api bun run keys:rotate -- --dry-run
docker compose exec api bun run keys:rotate
```

El paso 1 antes del paso 2 no es una preferencia de estilo: la rutina escribe
sobres que la configuración anterior no puede leer.

La misma rutina maneja la rotación de la propia llave del gestor de llaves:
rotala en OpenBao (`POST /v1/transit/keys/{key}/rotate`) y luego corré
`keys:rotate` para mover las filas almacenadas a la versión nueva. `keys:rotate`
le pregunta al gestor de llaves cuál es la versión actual en lugar de suponerla,
porque el id de llave del sobre registra la versión y adivinar saltaría filas
como hechas mientras siguen en una versión a punto de retirarse.

### Verificado contra un OpenBao real

`bun run test:kms` (protegido por `RUN_TRANSIT_INTEGRATION_TESTS`) ejercita el
formato de red contra un servidor en vivo: un falso escrito junto al cliente
estaría de acuerdo con él por construcción, así que una mala lectura de la forma
de respuesta de `datakey` o del prefijo del texto cifrado pasaría todos los tests
unitarios y fallaría con el primer certificado real.

De punta a punta, se corrió toda la cadena: un certificado real sellado bajo
OpenBao, abierto por el worker, usado para firmar una Factura Electrónica y
aceptado por el sandbox de Hacienda.

## Rotación de llaves

Los secretos en reposo (el PKCS#12, su PIN, la contraseña del IdP de Hacienda) se
sellan a través de `KeyProvider`. Rotar la llave que los sella requiere tres
cosas, y el orden importa:

```sh
# 1. Generá una llave nueva de 32 bytes.
openssl rand -base64 32

# 2. Configurala en api Y worker, y reinícialos. TIMBRE_MASTER_KEY
#    se queda exactamente como estaba: es la que abre todo lo sellado hasta ahora.
#      TIMBRE_KEY_CURRENT_ID=2026-08-primary
#      TIMBRE_KEY_CURRENT=<la llave en base64>

# 3. Solo entonces, volvé a cifrar lo almacenado.
docker compose exec api bun run keys:rotate -- --dry-run
docker compose exec api bun run keys:rotate
```

El paso 2 antes del paso 3 no es una preferencia de estilo: la rutina escribe
sobres en un formato que la configuración anterior no puede leer, así que
correrla contra servicios que no se reconfiguraron es una caída. El script se
niega a arrancar cuando no hay una llave actual configurada, pero no puede saber
si los servicios *en ejecución* se reiniciaron: esa parte es tuya.

Cuando una rotación posterior retire una llave, mantenela disponible para lectura
listándola en `TIMBRE_KEY_PREVIOUS` (`[{"id":"...","key":"base64"}]`) hasta que
`keys:rotate` reporte que no queda nada por mover. Solo entonces es seguro
descartarla.

### Qué lo hizo posible

El sobre almacenado era `[version][iv][ciphertext]` y **no llevaba identificador
de llave**, así que dada una fila no había forma de saber qué llave la selló. Eso
es lo que realmente bloqueaba la rotación, no la ausencia de un ciclo de
recifrado: dos llaves no podían estar vivas a la vez y no se podía verificar que
una pasada de recifrado hubiera terminado. Los sobres ahora son
`[2][idLength][id][iv][ciphertext]`.

Los sobres versión 1 se leen **para siempre**. Todo certificado que ya está en una
base de datos es uno, y una rotación que exigiera volver a dar de alta a cada
emisor no es una rotación que nadie correría. `TIMBRE_MASTER_KEY` es lo que los
abre, razón por la cual nunca se elimina.

Un despliegue que no define ninguna de las variables de rotación obtiene
`localMasterKeyProvider` y sobres versión 1, byte por byte lo que tenía antes. La
rotación es opcional y aditiva. Una configuración a medias (un id sin llave, o
llaves previas sin una actual) se **rechaza al arrancar** en lugar de recurrir a
un valor por defecto, porque una persona operadora que cree haber rotado y no lo
hizo es el peor resultado disponible.

### La regla que la rutina no rompe

**Verificar antes de escribir.** Un certificado de firma no es regenerable: la
llave del emisor existe en un solo lugar, y una fila sobrescrita con un sobre que
no se puede abrir es un certificado destruido, no uno que baste volver a
procesar. Cada fila se sella, los bytes sellados se vuelven a abrir, el resultado
se compara con el texto plano y solo entonces ocurre el UPDATE, una fila por
transacción. Una fila que falla queda exactamente como estaba y se nombra en el
reporte; una fila cuyo sobre no se puede analizar en absoluto se reporta y **nunca
se reescribe**, porque reemplazar un valor ilegible por otro valor ilegible
destruye la evidencia de lo que salió mal.

Las filas que ya están selladas bajo la llave actual se omiten, así que la
rutina es segura de correr dos veces y se puede reanudar tras una interrupción.
"Correla hasta que reporte que no queda nada por rotar" es una buena forma de
terminar.

## Pruebas de carga y de fallos

Ambos drivers corren contra `compose.load.yaml`, una **superposición** que
sustituye exactamente tres direcciones (el IdP de Hacienda, su API de recepción y
su padrón de contribuyentes) por un stub HTTP del propio repositorio. Todo lo
demás (api, worker, Postgres, Redis) es el mismo código que corre la topología
por defecto, porque una corrida de carga que cambia lo que se está probando mide
otra cosa.

```sh
docker compose -f compose.yaml -f compose.load.yaml up -d
docker compose -f compose.yaml -f compose.load.yaml run --rm loadgen   # carga
docker compose -f compose.yaml -f compose.load.yaml run --rm chaos     # fallos
./scripts/overnight.sh                                                 # toda la matriz
```

En Windows, corré la matriz con el port de PowerShell:

```powershell
.\scripts\overnight.ps1
.\scripts\overnight.ps1 -SoakTotal 5000   # una noche más corta
```

**No corras `bash scripts/overnight.sh` en Windows.** En un Windows 11 típico,
`bash` resuelve a `C:\Windows\System32\bash.exe`, que es WSL: una vista distinta
del sistema de archivos (`G:\code\timbre` es `/mnt/g/code/timbre`) y
potencialmente un contexto de Docker distinto. Parece que debería funcionar y
luego no lo hace, lo cual es peor que no tenerlo. Git Bash sí funciona si lo
preferís: `& "C:\Program Files\Git\bin\bash.exe" scripts/overnight.sh`.

Los dos scripts se mantienen sincronizados a mano. Si cambiás uno, cambiá el otro.
El port de PowerShell escapa el JSON de la política de fallos como
`{\"key\":value}`, lo cual no es decoración: Windows PowerShell le entrega a un
`.exe` nativo una línea de comandos aplanada y le quita las comillas dobles sin
escapar en el camino, así que el stub recibiría un JSON mal formado y rechazaría
la política.

Los reportes se guardan en `./load-runs/` en el host (ignorado por git) como
pares de archivos `.json` y `.md`. Ambos drivers terminan con código distinto de
cero cuando fallan, así que una corrida desatendida se juzga por su código de
salida.

**No corras `RUN_DATABASE_INTEGRATION_TESTS=true bun test` mientras una corrida
está en curso.** Vacía `electronic_invoices` por completo, lo que borra las filas
que la corrida está por juzgar; entonces cada invariante se cumple de forma vacua
sobre una tabla vacía. El driver hace fallar una corrida cuyas creaciones
aceptadas no dejaron filas, así que esto se detecta y no se cree, pero la corrida
igual se desperdicia.

Las fases de fallos son lentas por naturaleza, no por ineficiencia: cada documento
sondea a Hacienda cada `INVOICE_POLL_INTERVAL_MS` (15 s) hasta que se resuelve, y
`processingQueries` decide cuántos de esos sondeos no son terminales. Una fase de
fallos de mil documentos son decenas de minutos de mayormente esperar.

Es una superposición y no un perfil de compose a propósito: un perfil vive en
`compose.yaml`, a un `--profile` mal escrito de un stack que cree estar hablando
con Hacienda mientras habla con un stub.

### Qué prueba realmente una corrida

El rendimiento y la latencia son la salida SECUNDARIA. La salida primaria es
`src/loadtest/invariants.ts`, y una corrida que es rápida mientras viola una de
estas ha fallado:

| Invariante | Por qué es la que importa |
| --- | --- |
| `no_duplicate_consecutive` | Dos documentos bajo un mismo `NumeroConsecutivo` son una colisión que la autoridad tributaria resuelve contra el contribuyente. Lo único que lo impide es el `SELECT ... FOR UPDATE` en `allocateNumbering`, razón por la cual la contención tiene que demostrarlo. |
| `no_gap_in_consumed_range` | Un consecutivo consumido y luego abandonado es un hueco permanente en una secuencia fiscal. |
| `sequence_matches_consumed` | El contador avanzó pero ningún documento lleva el número. |
| `draft_holds_no_consecutive` | Se tomó un número antes de que se hubieran activado todos los rechazos. |
| `no_duplicate_clave` | Colisión de identidad de documento. |
| `numero_consecutivo_matches_consecutive` | Un error de formato que solo aparece bajo concurrencia pasa todas las verificaciones anteriores: único, contiguo y equivocado. |
| `no_blind_resubmission` | Volver a enviar con POST un documento cuyo destino se desconoce es una presentación fiscal duplicada. |
| `all_invoices_terminal` | Un documento atascado es un documento sin presentar. |

`LOAD_REFUSAL_RATIO` mezcla en la carga creaciones deliberadamente inválidas. No
son ruido: la regla de que cada rechazo ocurre *antes* de consumir un consecutivo
solo puede detectarse rota mientras la secuencia está disputada.

**Terminal no es lo mismo que exitoso.** `permanent_error` es terminal, así que
todas las invariantes anteriores pueden cumplirse en una corrida en la que nunca
se presentó nada, que es lo que la primera versión de este arnés reportó como
APROBADO sobre 21 documentos que habían fallado al firmar.
`LOAD_MAX_PERMANENT_ERRORS` (por defecto 0) es lo que lo impide, y el reporte lo
dice claramente cuando se activa.

### El stub de Hacienda

`src/testing/hacienda-stub.ts`, servido por `scripts/hacienda-stub.ts`. Existe
junto a `src/hacienda/fake-server.ts` porque ese es un falso a nivel de `fetch`
dentro de un solo proceso: el contenedor `worker` no puede alcanzar una función en
el heap del ejecutor de tests.

Los fallos se sortean con un PRNG **con semilla** (`STUB_SEED`, impresa en cada
reporte), así que los fallos de una corrida nocturna son reproducibles. Los
controles son `STUB_LATENCY_MS`, `STUB_SUBMIT_THROTTLE_RATE`,
`STUB_SUBMIT_LOST_RATE`, `STUB_SUBMIT_ERROR_RATE`, `STUB_QUERY_ERROR_RATE`,
`STUB_REGISTRY_UNKNOWN_RATE`, `STUB_REGISTRY_ERROR_RATE`,
`STUB_PROCESSING_QUERIES` y `STUB_REJECT_RATE`, todos modificables también en
tiempo de ejecución mediante `POST /__control` (que **rechaza un campo
desconocido** en lugar de ignorarlo, para que un control mal escrito no pueda
reportar un fallo que nunca inyectó).

La distinción sobre la que gira toda la suite de fallos es la que hay entre los
dos envíos ambiguos, indistinguibles para el cliente en el momento del fallo:

- `submitErrorRate`: 500, documento **conservado**. La consulta lo encuentra; un
  nuevo POST sería una presentación duplicada.
- `submitLostRate`: 500, **nada conservado**. La consulta da 404; exactamente un
  nuevo POST confirmado como seguro es lo correcto.

Un 429 es un tercer caso y no es ambiguo en absoluto: Hacienda respondió y se
negó a tomar el documento, así que reintentar es lo correcto. El stub los cuenta
por separado (`refused`) precisamente para que la invariante no confunda un
reintento correcto con una presentación duplicada.

**Reiniciá el stub entre corridas** (`overnight.sh` lo hace). Guarda estado por
clave en memoria, y un stub desactualizado es el único modo de fallo que hace que
una fase reporte éxito sobre un fallo que nunca se disparó.

### El certificado de firma

El seed de desarrollo guarda un PKCS#12 de relleno que no se puede analizar, lo
cual es correcto para un seed y fatal para una corrida de carga: cada documento
llega al worker, falla al firmar y termina en `permanent_error` sin haber probado
nada. Ambos drivers instalan primero un certificado generado por la ruta real
`PUT /core/v1/issuers/certificate` (a través de ella, no alrededor), de modo que
la validación del alta se ejercita y no se omite.

`src/testing/load-certificate.ts` genera uno en proceso, por corrida. Es
autofirmado, está rotulado NON-PRODUCTION en su propio sujeto y lleva el
SERIALNUMBER (`CPJ-3-101-123456`) que exige el alta de emisores, razón por la cual
el antiguo `test-only.p12`, cuyo sujeto es un CN simple, no puede usarse aquí.

Se genera en lugar de versionarse porque `.gitignore` rechaza `*.p12` de plano, y
esa protección vale más que un fixture en caché: ningún PKCS#12 puede llegar al
repositorio por accidente, sin juzgar caso por caso cuáles son "seguros". Un
clon nuevo no necesita ningún paso extra.

## Referencias fiscales

La documentación oficial v4.4 del Ministerio de Hacienda de Costa Rica es la
autoridad.
