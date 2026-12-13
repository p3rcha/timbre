# Timbre — Manual del producto

Timbre convierte datos de ventas corrientes en facturas electrónicas de Costa Rica legalmente válidas.

Le enviás a Timbre un JSON con lo que vendiste: código CAByS, cantidad, precio unitario. De ahí en adelante Timbre se encarga de todo lo fiscal: deriva cada campo de impuesto desde el catálogo CAByS, valida el documento contra las reglas de la FE v4.4 de Hacienda, calcula cada total monetario, asigna el consecutivo oficial y la clave de 50 dígitos, genera el XML autoritativo, lo valida contra los XSD incluidos en el repositorio, lo firma con tu certificado (XAdES-EPES, comprometiéndose con la política de firma publicada por Hacienda), lo envía a Hacienda, le da seguimiento hasta que Hacienda emite su veredicto y te notifica con un webhook firmado. Cada artefacto que produce en el camino queda descargable y verificable por hash.

Este manual es para quien **integra** con Timbre. Para operar el servicio (Docker, migraciones, comandos de verificación, la compuerta de aceptación del sandbox), ver [`services/core/README.md`](../services/core/README.md).

> **Estado:** las limitaciones conocidas están en [Limitaciones actuales](#limitaciones-actuales). Leé esa sección antes de planificar una integración.

---

## Contenido

- [La idea principal](#la-idea-principal)
- [Conceptos clave](#conceptos-clave)
- [El ciclo de vida de la factura](#el-ciclo-de-vida-de-la-factura)
- [Primeros pasos](#primeros-pasos)
- [Recorrido: tu primera factura](#recorrido-tu-primera-factura)
- [Procedencia y reproducibilidad](#procedencia-y-reproducibilidad)
- [Seguir una factura](#seguir-una-factura)
- [Webhooks](#webhooks)
- [Artefactos fiscales](#artefactos-fiscales)
- [Referencia de la API](#referencia-de-la-api)
- [Referencia de estados y errores](#referencia-de-estados-y-errores)
- [Referencia de configuración](#referencia-de-configuración)
- [Limitaciones actuales](#limitaciones-actuales)
- [Pasar a producción](#pasar-a-producción)

---

## La idea principal

Tres decisiones determinan cómo se comporta Timbre, y conocerlas de entrada vuelve predecible el resto de la API.

**1. Es asíncrono, y la base de datos es la verdad.**
`POST /v1/invoices` no espera a Hacienda. Valida, calcula, numera, congela y guarda la factura, y retorna, normalmente en milisegundos. Un worker en segundo plano hace la firma, el envío y el sondeo. El resultado lo conocés leyendo la factura de nuevo o recibiendo un webhook. Nada de un documento fiscal vive solo en memoria: si un proceso muere a medio camino, el siguiente continúa desde la fila confirmada.

**2. El servidor es la autoridad sobre los valores fiscales.**
Vos describís una venta; Timbre decide el hecho fiscal. Una línea lleva solo lo que el servidor no puede saber (el código CAByS, la cantidad, el precio unitario, la unidad de medida, los descuentos y los códigos comerciales) y Timbre deriva el impuesto desde el catálogo CAByS vigente en la fecha de emisión, el régimen tributario del emisor y cualquier exoneración del comprador. Recalcula cada total con aritmética decimal (enviá `expectedTotal` y se negará a continuar si no coincide), asigna él mismo la `Clave` y el `NumeroConsecutivo` bajo un bloqueo de fila, y estampa la `FechaEmision`. Esos tres ya no son campos de la solicitud: el payload no los acepta. **Un impuesto o campo monetario derivado que enviés se rechaza, no se ignora**: no hay forma de sobrescribirlo, y `POST /v1/quotes` existe para que veas el impuesto antes de comprometer un número fiscal.

**3. Una vez numerada, la factura es inmutable.**
La finalización congela una instantánea de la entrada y del cálculo. Triggers de base de datos, no una convención de código, rechazan cualquier cambio posterior; el registro de eventos es de solo adición, y el XML firmado se escribe exactamente una vez y se reutiliza en cada reintento. Un reintento nunca puede generar una segunda firma para una clave que Hacienda quizá ya tiene, y el veredicto de Hacienda nunca se sobrescribe en silencio.

De ahí sale una cuarta propiedad: **un rechazo no es un error.** `rechazado` es el juicio legal de Hacienda sobre un envío válido. Timbre lo trata como estado terminal, nunca lo reintenta y te entrega el documento de respuesta firmado por Hacienda.

---

## Conceptos clave

| Concepto | Qué es |
| --- | --- |
| **Account** (cuenta) | El inquilino. Es dueña de exactamente un perfil de emisor. |
| **Project** (proyecto) | Una superficie de API que pertenece a una cuenta, fija a **un** ambiente (`sandbox` o `production`) durante toda su vida. Cambiar de ambiente implica un proyecto distinto. |
| **API key** | Credencial bearer limitada a un proyecto. Se revoca de forma individual; solo se guarda el hash. |
| **Perfil de emisor** | El contribuyente que emite los documentos: identificación, nombre comercial, régimen tributario y el certificado de firma PKCS#12 (cifrado en reposo, de solo escritura a través de la API). |
| **Régimen tributario** | El régimen del emisor ante Hacienda (`taxRegime`): `normal`, `simplificado` (no cobra IVA) o `zona_franca` (**no soportado**: se rechaza con `regime_unsupported`). |
| **Versión del catálogo CAByS** | Una instantánea inmutable y con fecha de vigencia del catálogo de bienes y servicios de Hacienda. Una consulta se resuelve contra la versión activa en una fecha dada; la versión que usó una factura queda fijada en la factura. |
| **Actividad económica** | Un código de actividad de Hacienda registrado para el emisor y citado en los documentos. |
| **Sucursal / terminal** | *Sucursal* y *punto de venta*. Juntos identifican la línea de numeración de la que toma un documento. |
| **Secuencia** | El contador por (emisor, ambiente, sucursal, terminal, tipo de documento) que produce consecutivos sin huecos. |
| **Invoice** (factura) | Un documento electrónico y toda su vida: instantánea de la entrada, cálculo, estado, artefactos y registro de eventos. |
| **Artefacto** | Una cadena de bytes fiscal almacenada: el XML generado, el XML firmado, la respuesta de Hacienda. Direccionada por hash y descargable. |
| **Evento** | Un registro de ciclo de vida de solo adición. Cada transición y cada descarga de artefacto agrega uno. |
| **Endpoint de webhook** | Una URL a la que Timbre entrega notificaciones firmadas, con su propio secreto de firma rotable. |

**Nota sobre las rutas.** Por brevedad, cada ruta de abajo se muestra como `/v1/...`; el prefijo desplegado es `/core/v1/...`.

---

## El ciclo de vida de la factura

```
draft ──finalize──▶ finalized ──enqueue──▶ queued ──▶ generated ──▶ signed ──▶ submitted ──▶ processing
  │                                                                                             │
  │  (mutable, sin número fiscal)                             Hacienda: aceptado ──▶ accepted   (terminal)
  │                                                           Hacienda: rechazado ─▶ rejected   (terminal)
  ▼
no se borra: un borrador simplemente nunca se vuelve fiscal      fallo reintentable ─▶ retry_pending ──▶ (se reanuda)
                                          no reintentable / presupuesto agotado ─▶ permanent_error (terminal)
```

Vos controlás los primeros tres estados. Todo desde `generated` en adelante le corresponde al worker.

- **`draft`**: creado pero no fiscal. Sin clave, sin consecutivo, nada enviado y deliberadamente **sin precio**: la venta se guarda como la enviaste y su impuesto se deriva después. Se puede abandonar sin riesgo.
- **`finalized`**: impuesto derivado contra el catálogo vigente *ahora*, receptor verificado, totales calculados, `Clave` y `NumeroConsecutivo` asignados, versión del catálogo fijada e instantánea congelada. **Esto consume un número consecutivo.**
- **`queued` → `processing`**: el worker está generando, firmando, enviando y sondeando.
- **`accepted` / `rejected`**: el veredicto de Hacienda. Terminal, nunca se reintenta.
- **`retry_pending`**: un fallo de transporte, 429, 5xx o autenticación queda programado para un reintento acotado y con jitter.
- **`permanent_error`**: un fallo no reintentable, un presupuesto de reintentos agotado o una ventana de sondeo agotada. Requiere a una persona.

Podés crear una factura en una llamada (`finalize: true`) o en dos (crear un borrador y finalizarlo después). Dos llamadas es lo correcto cuando una persona todavía debe aprobar la venta; una llamada es lo correcto para un punto de venta.

---

## Primeros pasos

Levantá el stack (detalles en el [README del servicio](../services/core/README.md)):

```bash
docker compose up --build
```

La API escucha en <http://127.0.0.1:3000>, la documentación interactiva en `/docs` y la especificación legible por máquina en `/openapi.json`.

Toda solicitud necesita una API key bearer:

```bash
curl -H "Authorization: Bearer timbre-local-development-key" \
     http://127.0.0.1:3000/core/v1/issuers
```

Esa key, ese proyecto y ese emisor de desarrollo se siembran automáticamente y son **valores públicos, falsos y solo locales**. Las solicitudes tienen límite de tasa por proyecto; al excederlo se devuelve `429` con `Retry-After`.

> **Ese listado responde hoy `503 service_unavailable` en un stack nuevo**, y el comando de arriba se muestra para comprobar que la autenticación funciona, no para devolver un cuerpo útil. El certificado del emisor sembrado es un marcador de posición que no es un contenedor PKCS#12 legible, y la respuesta del emisor incluye metadatos leídos del certificado, así que falla el listado completo y no solo esa fila. Es un fallo **exclusivo del desarrollo local**: un certificado real se analiza y se rechaza en el alta (`certificate_incomplete`), de modo que uno ilegible nunca llega al almacenamiento. Un `401` frente a este `503` te dice lo que el comando está para decirte.

---

## Recorrido: tu primera factura

### 1. Cargar un catálogo CAByS

Nada puede cotizarse hasta que una versión del catálogo esté **ingerida y activada**, y el seed de desarrollo no lo hace: en un stack nuevo, cada `POST /v1/quotes` y cada finalización responde `503 catalog_unavailable` hasta que una persona operadora corre la ingesta. Es un comando de shell y no una llamada a la API porque la versión activa decide el impuesto de todas las facturas futuras.

```bash
docker compose run --rm api bun run cabys:ingest \
  test/fixtures/cabys/snapshot-2026-01-01.jsonl --effective-from 2026-01-01 --activate
```

```
parsed 5 codes from test/fixtures/cabys/snapshot-2026-01-01.jsonl
sha256 93faf687e99feeb48dd8347493812186f61d9d2ce83b6e76d5fb93be76537380
ingested version 0b1d1f7e-1f2a-4f6c-9a3d-6b6a2b1f9c40 (5 codes, inactive)
activated version 0b1d1f7e-1f2a-4f6c-9a3d-6b6a2b1f9c40 effective 2026-01-01
```

La ruta se resuelve dentro del contenedor, `--effective-from` es la fecha desde la que la versión rige y `--activate` es lo que la vuelve autoritativa. La ingesta es idempotente por contenido (volver a correrla con el mismo archivo reporta la versión existente y no escribe nada) y la activación es a propósito un flag aparte, para poder cargar e inspeccionar una versión antes de que algo derive impuestos de ella. Este paso es por **despliegue**, no por emisor: hacelo una vez, antes del trabajo de emisor de abajo.

Ese archivo es el fixture de 5 códigos contra el que se cotiza el resto de este recorrido, y es el único catálogo del repositorio (ver la [limitación 3](#limitaciones-actuales)).

### 2. Dar de alta al emisor

Subí el certificado PKCS#12 real del contribuyente. Timbre lo valida antes de guardarlo: contraseña incorrecta, llave privada ausente, certificado vencido o aún no vigente y certificado cuya identificación no coincide con la del emisor se rechazan aquí y no al momento de firmar.

```bash
curl -X POST http://127.0.0.1:3000/core/v1/issuers \
  -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -d '{
    "identification": "3101123456",
    "tradeName": "Empresa de Prueba S.A.",
    "certificateBase64": "'"$(base64 -i certificate.p12)"'",
    "certificatePassword": "the-pin"
  }'
```

La respuesta devuelve solo **metadatos** del certificado: sujeto, emisor, serie, huella SHA-256 y ventana de vigencia. El certificado y su contraseña no se pueden volver a leer. Para rotarlo después, usá `PUT /v1/issuers/certificate`.

### 3. Darle a Timbre tus credenciales de Hacienda

```bash
curl -X PUT http://127.0.0.1:3000/core/v1/issuers/environments/sandbox/credentials \
  -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -d '{"haciendaUsername": "cpj-3-101-123456@stag.comprobanteselectronicos.go.cr",
       "haciendaPassword": "..."}'
```

Las credenciales son por ambiente y se cifran en reposo. La respuesta devuelve solo el nombre de usuario.

### 4. Registrar la actividad, la sucursal y la terminal

```bash
curl -X POST .../v1/issuers/activities \
  -d '{"code": "620100", "name": "Programación informática", "isDefault": true}'

curl -X POST .../v1/issuers/branches \
  -d '{"code": "001", "name": "Oficina central"}'

curl -X POST .../v1/issuers/branches/$BRANCH_ID/terminals \
  -d '{"code": "00001", "name": "Caja 1"}'
```

> Registrar la terminal también aprovisiona sus **secuencias** de numeración (una por ambiente y tipo de documento, de forma idempotente), así que no hace falta nada más antes de finalizar. Un `409 sequence_not_found` significa, por lo tanto, que estás emitiendo desde una sucursal o terminal que nunca registraste.

### 5. Registrar un endpoint de webhook

```bash
curl -X POST .../v1/webhooks/endpoints \
  -d '{"url": "https://your-app.example/hooks/timbre", "description": "billing"}'
```

La respuesta trae el `secret` **una sola vez**. Guardalo ahora; Timbre conserva solo una copia cifrada y no puede mostrarlo de nuevo.

### 6. Ver el impuesto antes de comprometerte: `POST /v1/quotes`

Una cotización corre **exactamente** la derivación y el cálculo que corre una factura real (misma versión del catálogo, misma tabla de tarifas, mismas reglas de régimen, misma calculadora) y luego se detiene. No se consume ningún consecutivo, no se asigna `Clave`, no se firma ni se guarda nada. Es el mismo código, importado y no reimplementado, que es lo que hace que una cotización y la factura que le sigue coincidan.

```bash
curl -X POST http://127.0.0.1:3000/core/v1/quotes \
  -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -d '{
    "issuerId": "22222222-2222-4222-8222-222222222222",
    "issueDate": "2026-07-22",
    "lines": [
      { "lineNumber": 1, "cabys": "2312000000300",
        "detail": "Harina de arroz, saco de 25 kg",
        "quantity": "2.000", "unitOfMeasure": "Unid", "unitPrice": "5000.00000" },
      { "lineNumber": 2, "cabys": "7331100000000",
        "detail": "Consultoria en gestion, hora profesional",
        "quantity": "3.000", "unitOfMeasure": "Sp", "unitPrice": "40000.00000" }
    ]
  }'
```

El sobre lleva solo lo que puede mover un número: `issuerId`, un `issueDate` opcional (una fecha de calendario de Costa Rica, por defecto hoy, que selecciona la versión del catálogo), un `currency` opcional, una `exoneration` opcional, las `lines`, `otherCharges` opcional y un `expectedTotal` opcional. No hay `receptor` ni medio de pago, porque ninguno cambia un total.

La respuesta trae las líneas cotizadas, el `ResumenFactura` completo, la procedencia de cada tarifa derivada y la versión del catálogo de la que depende toda la respuesta:

```json
{
  "catalogVersion": "0b1d1f7e-1f2a-4f6c-9a3d-6b6a2b1f9c40",
  "lines": [
    {
      "numeroLinea": 1,
      "montoTotal": "10000.00000",
      "subTotal": "10000.00000",
      "baseImponible": "10000.00000",
      "impuesto": [
        { "codigo": "01", "codigoTarifaIVA": "08",
          "monto": "1300.00000", "montoExoneracion": "0.00000", "montoNeto": "1300.00000" }
      ],
      "impuestoAsumidoEmisorFabrica": "0.00000",
      "impuestoNeto": "1300.00000",
      "montoTotalLinea": "11300.00000",
      "kind": "mercancia",
      "status": "gravado"
    }
  ],
  "resumen": {
    "totalMercanciasGravadas": "10000.00000",
    "totalServGravados": "120000.00000",
    "totalVenta": "130000.00000",
    "totalImpuesto": "16900.00000",
    "totalComprobante": "146900.00000"
  },
  "provenance": [
    { "scope": "line[1]", "cabys": "2312000000300",
      "catalogVersion": "0b1d1f7e-1f2a-4f6c-9a3d-6b6a2b1f9c40",
      "catalogRate": "13.00", "rule": "R-RATE-13", "confidence": "confirmed",
      "codigoTarifaIVA": "08", "overrides": [] }
  ],
  "warnings": []
}
```

Abreviado arriba: solo se muestra la primera de las dos líneas, y el `resumen` real trae cada rubro del `ResumenFactura`, no solo los cinco reproducidos. Fijate en `kind`: la línea 1 es `mercancia` y la línea 2 es `servicio` porque así lo dice el catálogo CAByS. No podés indicarlo vos, y la separación de mercancías y servicios del resumen sale solo del catálogo.

Una cotización se rechaza exactamente por las mismas reglas tributarias por las que se rechaza una factura, con los mismos códigos y estados (ver [Errores de derivación de impuestos](#errores-de-derivación-de-impuestos)), de modo que un payload que cotiza sin problema no será rechazado por las reglas tributarias al emitir. *No* verifica el receptor, la secuencia de numeración ni el tipo de documento: esos son asuntos de la emisión.

### 7. Crear la factura

```bash
curl -X POST http://127.0.0.1:3000/core/v1/invoices \
  -H "Authorization: Bearer $API_KEY" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: 3f6f0e9e-9d29-4a1e-9a25-2a5f2f0f1b77' \
  -d '{
    "issuerId": "22222222-2222-4222-8222-222222222222",
    "branchCode": "001",
    "terminalCode": "00001",
    "documentType": "FE",
    "finalize": true,
    "invoice": {
      "proveedorSistemas": "3101123456",
      "codigoActividadEmisor": "620100",
      "emisor": {
        "nombre": "Timbre Soluciones Fiscales SA",
        "identificacion": { "tipo": "02", "numero": "3101123456" },
        "ubicacion": {
          "provincia": "1", "canton": "01", "distrito": "01",
          "otrasSenas": "Avenida central, edificio 10, piso 3"
        },
        "correoElectronico": ["facturas@timbrecr.com"]
      },
      "receptor": {
        "nombre": "Comercializadora El Sol SA",
        "identificacion": { "tipo": "02", "numero": "3101987654" },
        "correoElectronico": "pagos@elsol.cr"
      },
      "condicionVenta": "01",
      "lines": [
        { "lineNumber": 1, "cabys": "2312000000300",
          "detail": "Harina de arroz, saco de 25 kg",
          "quantity": "2.000", "unitOfMeasure": "Unid", "unitPrice": "5000.00000" },
        { "lineNumber": 2, "cabys": "7331100000000",
          "detail": "Consultoria en gestion, hora profesional",
          "quantity": "3.000", "unitOfMeasure": "Sp", "unitPrice": "40000.00000" }
      ],
      "expectedTotal": "146900.00000"
    }
  }'
```

> **El `receptor` de arriba es inventado, y eso importa cuando lo corrés.** La validación del receptor está activa por defecto (`RECEIVER_VALIDATION_POLICY=required`), y un receptor que el padrón de Hacienda reporta con certeza como *no registrado* se rechaza bajo **toda** política: `best_effort` tolera "no se pudo confirmar", no "confirmado como inválido". Por eso este payload tal como está impreso devuelve `422 receiver_invalid`. Poné en `receptor` una identificación realmente registrada (verificá una antes con `POST /v1/receivers/validate`) o definí `RECEIVER_VALIDATION_POLICY=disabled` para una prueba local, que valida solo el formato y registra al receptor como `unknown`.

#### Qué enviás

`invoice` describe una **venta**, no un documento fiscal. En ella se encuentran dos vocabularios, a propósito:

- Los bloques que pasan tal cual al XML conservan los nombres de Hacienda (`emisor`, `receptor`, `condicionVenta`, `informacionReferencia`, `otros`), porque su contenido es vocabulario de Hacienda y renombrar solo las claves lo oscurecería.
- Lo que Timbre deriva o interpreta está en inglés y es de diseño propio de Timbre: `lines`, `currency`, `exoneration`, `otherCharges`, `paymentMethods`, `ivaReturned`, `expectedTotal`.

Una línea (`lines[]`) lleva `lineNumber`, `cabys` (13 dígitos), `detail`, `quantity`, `unitOfMeasure`, `unitPrice` y, opcionalmente, `discounts`, `commercialCode`, `transactionType`, `unitOfMeasureCommercial`, `serialNumbers`, `medicineRegistry`, `pharmaceuticalForm` e `ivaCollectedAtFactory`. Este último sigue siendo aportado por quien llama porque es un hecho sobre el tratamiento tributario previo del producto que el catálogo no trae.

Los montos y las tarifas son **cadenas decimales**, nunca números JSON, de modo que ningún valor queda expuesto al punto flotante binario.

#### Qué deriva Timbre

Todo lo demás de la línea y del documento: el bloque `Impuesto` completo (`codigo`, `codigoTarifaIVA`, `tarifa`, `monto`), el bloque `Exoneracion` cuando una autorización cubre el código CAByS de esa línea, `esServicio`, `montoTotal`, `subTotal`, `baseImponible`, `impuestoNeto`, `montoTotalLinea` y cada total del `ResumenFactura`, además de `Clave`, `NumeroConsecutivo` y `FechaEmision`.

Tres entradas deciden el impuesto: la **versión del catálogo CAByS** vigente en la fecha de emisión (que da la tarifa y la marca de bien o servicio), el **régimen tributario del emisor** (`taxRegime` en el perfil del emisor; un emisor `simplificado` no cobra IVA) y la **exoneración del comprador**, si el documento la lleva.

Una exoneración es una propiedad del comprador y de la fecha, no de una línea, por lo que va en el nivel superior de `invoice`:

```json
"exoneration": { "authorizationNumber": "AL-XXXXXXXX-XX" }
```

El número solo se verifica contra el límite del propio XSD (3 a 40 caracteres, `A-Z0-9-`) antes de enviarse: nunca se ha observado un número de autorización real, así que fijar localmente una forma rechazaría a un comprador exonerado antes de que Hacienda pudiera responder. Quien decide si un número existe es el 404 de Hacienda, no un patrón local.

Timbre la resuelve una vez con Hacienda, verifica que esté vigente en la fecha del documento y luego la aplica **por línea según la cobertura CAByS**: una autorización para equipo médico no exonera la papelería de la misma factura. Una autorización que no alcanza ninguna línea se rechaza (`exoneration_cabys_not_covered`) en lugar de ignorarse en silencio, y una consulta que falla también rechaza (`exoneration_unavailable`): cobrar 13% a un comprador legalmente exonerado es el único fallo que esta ruta existe para evitar.

#### La respuesta

Una creación exitosa devuelve `201` con los valores autoritativos:

```json
{
  "id": "f0ce82a6-2b49-4286-9739-60eaba313d26",
  "status": "queued",
  "environment": "sandbox",
  "documentType": "FE",
  "clave": "50625072600310112345600100001010000000001141984929",
  "numeroConsecutivo": "00100001010000000001",
  "totalComprobante": "146900.00000",
  "currency": "CRC",
  "cabysCatalogVersionId": "0b1d1f7e-1f2a-4f6c-9a3d-6b6a2b1f9c40",
  "receiverValidation": {
    "status": "valid", "source": "registry", "checkedAt": "2026-07-22T20:30:00.000Z"
  },
  "createdAt": "2026-07-22T20:30:00.000Z",
  "finalizedAt": "2026-07-22T20:30:00.000Z"
}
```

`cabysCatalogVersionId` es la versión del catálogo cuyas tarifas produjeron el impuesto de esta factura, fijada al finalizar. Es `null` en un borrador (un borrador se guarda sin precio) y en facturas emitidas antes de que existiera la derivación. `warnings` aparece cuando el cálculo tuvo observaciones que no bloquearon el documento.

**Cuándo se deriva el impuesto.** Al **finalizar**, no al crear el borrador, contra el catálogo vigente en ese instante. Un borrador creado en marzo y finalizado en abril recibe las tarifas de abril. Eso es correcto (el impuesto de un documento es el vigente cuando se emite, y la fecha de emisión es la que lee Hacienda), pero implica que un borrador no es una cotización. Si necesitás saber el número de antemano, cotizalo.

**Nada se numera hasta que el impuesto esté resuelto.** Cada [rechazo tributario](#errores-de-derivación-de-impuestos) ocurre antes de consumir un consecutivo, porque un consecutivo consumido y luego descartado es un hueco permanente en una secuencia fiscal, visible para Hacienda para siempre.

**Idempotencia.** Enviá `Idempotency-Key` (un UUID) y una solicitud reintentada devuelve la factura original con `200` en lugar de crear una segunda. Reutilizar una key con un cuerpo *distinto* da `409 idempotency_conflict`: la key queda ligada a la huella de la solicitud, así que un reintento del cliente nunca puede producir en silencio un documento distinto.

#### Migrar desde el contrato previo a la derivación

El payload con forma de venta reemplazó por completo al que tenía forma de XSD; no hay modo de compatibilidad. En la práctica hay cuatro puntos que duelen:

1. **`esServicio` ahora se rechaza.** Era un campo legítimo para quien llama bajo el contrato anterior, así que un cliente en migración es lo más probable que todavía lo envíe, y devuelve `422 tax_supplied_by_caller`. Ahora el catálogo decide la separación entre bienes y servicios. El mismo rechazo cubre `impuesto`, `baseImponible`, `impuestoNeto`, `montoTotalLinea`, `subTotal`, `montoTotal` e `impuestoAsumidoEmisorFabrica`. Son rechazos, no sobrescrituras silenciosas: una factura cuyo impuesto aportaste vos nunca se emite con los números de Timbre a tus espaldas.
2. **`clave`, `numeroConsecutivo` y `fechaEmision` ya no van en la solicitud.** El servidor siempre los sobrescribía; ahora ya no los pide. Enviarlos da `400`.
3. **`detalleServicio` y `resumenFactura` desaparecieron.** Las líneas viven en `lines`; el resumen se deriva por completo.
4. **Los borradores creados antes del cambio no se pueden finalizar.** Devuelven `422 draft_predates_derivation`: su payload guardado no registra ninguna correspondencia de CAByS a tarifa, así que re-derivar su impuesto implicaría inventarla. Volvé a crearlos con el contrato en forma de venta; cuesta una solicitud.

Las líneas de surtido CAByS (`detalleSurtido`) no están soportadas por la derivación actual: enviá cada componente como su propia línea de venta.

---

## Procedencia y reproducibilidad

Derivar tu impuesto obliga a Timbre a poder explicarlo. Cada línea derivada registra **por qué** su impuesto es el que es:

| Campo | Qué registra |
| --- | --- |
| `catalogVersion` | La versión del catálogo CAByS contra la que se resolvió la línea |
| `catalogRate` | El porcentaje que esa versión publica para ese código (por ejemplo `13.00`) |
| `rule` | El id de la regla de correspondencia que convirtió ese porcentaje en un `CodigoTarifaIVA`, por ejemplo `R-RATE-13` |
| `confidence` | `confirmed` o `provisional`: qué tan respaldada está esa regla en una fuente autoritativa |
| `codigoTarifaIVA` | El código que produjo la regla |
| `overrides` | Reglas de contexto que se activaron y cambiaron lo que daría la tabla de tarifas por sí sola: `R-REGIME-SIMPLIFICADO`, `R-IVA-COBRADO-FABRICA`, `R-EXONERATION` |

`POST /v1/quotes` devuelve este arreglo directamente. En una factura se escribe en la instantánea congelada del cálculo al finalizar, junto con `cabysCatalogVersionId` en la propia factura. La instantánea es inmutable por trigger de base de datos, pero **hoy no se puede leer a través de la API**: la respuesta de la factura expone la versión del catálogo y lo demás requiere acceso a la base de datos.

**Reproducibilidad.** La versión del catálogo queda fijada en la factura, así que el impuesto sigue siendo explicable cuando el catálogo avanza: el mismo documento re-derivado contra su versión fijada llega a la misma respuesta el año siguiente. La vigencia de una exoneración se juzga contra la fecha del propio documento, nunca contra "ahora", por la misma razón. Dos facturas de una misma venta que no coinciden diferirán en `cabysCatalogVersionId`, que es lo primero que hay que comparar.

**Qué significa `provisional`, y por qué importa.** El catálogo de Hacienda responde con un *porcentaje*; el XML necesita un *código*, y los porcentajes colisionan: 4% es `04` o `06` (transitorio), y 0% podría ser legítimamente `01`, `10` (exenta) o `11` (no sujeta). Solo **`R-RATE-13`, la tarifa general del 13%, es `confirmed`**. Toda otra regla de tarifa (8%, 4%, 2%, 1% y 0%) es `provisional`, a la espera de la tabla de códigos autoritativa de *Anexos y Estructuras v4.4*. Una regla provisional se resuelve con normalidad y produce un documento, pero estampa su id de regla en la procedencia, de modo que cuando llegue la tabla, todo documento emitido bajo una regla que resulte incorrecta se encuentra con una sola consulta.

El caso del 0% es el que hay que vigilar: elegir entre `01`, `10` y `11` no mueve `TotalComprobante`, así que nada en el dinero se ve mal, pero sí mueve los rubros del `ResumenFactura` y, por lo tanto, tu D-104.

Cuando ninguna regla modela una tarifa, Timbre **rechaza** (`422 tariff_ambiguous`) en lugar de adivinar. Una tarifa CAByS de 0,5% se rechaza hoy exactamente por esto: el significado del código `05` está genuinamente en disputa y nada en el proyecto lo resuelve.

---

## Seguir una factura

Hay tres maneras, de menor a mayor cantidad de información:

**Leerla de nuevo.**

```bash
curl .../v1/invoices/$ID -H "Authorization: Bearer $API_KEY"
```

Devuelve el `status` actual, los identificadores fiscales, los totales, el registro de validación del receptor y `cabysCatalogVersionId`, la versión del catálogo contra la que se derivó su impuesto. Toda respuesta trae `environment`, así que un documento de sandbox nunca se confunde con uno de producción.

La lectura de una sola factura también trae `representation` (el estado del PDF imprimible; ver [La representación imprimible](#la-representación-imprimible-pdf)) y `artifacts`, un enlace por cada archivo almacenado hasta el momento:

```json
"representation": { "status": "ready" },
"artifacts": [
  { "type": "signed_xml", "url": "/core/v1/invoices/f0ce…/artifacts/signed_xml", "sha256": "9f2c…", "contentType": "application/xml; charset=utf-8" },
  { "type": "hacienda_response_xml", "url": "/core/v1/invoices/f0ce…/artifacts/hacienda_response_xml", "sha256": "41aa…", "contentType": "application/xml; charset=utf-8" },
  { "type": "representation_pdf", "url": "/core/v1/invoices/f0ce…/artifacts/representation_pdf", "sha256": "c07e…", "contentType": "application/pdf" }
]
```

`url` es una ruta, no una URL absoluta: anteponé el host con el que llamás a la API y descargala con la misma API key.

**Leer su registro de eventos.**

```bash
curl .../v1/invoices/$ID/events
```

Una lista ordenada y de solo adición de cada transición (`created`, `finalized`, `queued`, `generated`, `signed`, `submission_started`, `processing`, `poll_scheduled`, `retry_scheduled`, `accepted`/`rejected`/`permanent_error`, `representation_ready`/`representation_failed`, `artifact_downloaded`), cada una con `fromStatus`, `toStatus`, un `detail` saneado y una marca de tiempo. Es la pista de auditoría: responde "qué pasó y cuándo" sin tener que revisar logs.

**Recibir un webhook.** El equivalente por notificación de los dos anteriores; ver abajo.

Si una factura se finalizó pero nunca llegó a la cola (una caída del broker en el peor momento), `POST /v1/invoices/$ID/retry` la vuelve a encolar. Es deliberadamente estrecho: solo funciona sobre una factura `finalized`, así que nunca sirve para reenviar un documento que Hacienda ya juzgó.

---

## Webhooks

Timbre publica siete tipos de evento:

| Tipo | Significado |
| --- | --- |
| `invoice.finalized` | Numerada, congelada, a punto de procesarse |
| `invoice.processing` | Hacienda acusó recibo; a la espera de un veredicto |
| `invoice.accepted` | **Terminal.** Hacienda aceptó el documento |
| `invoice.rejected` | **Terminal.** Hacienda lo rechazó |
| `invoice.permanent_error` | **Terminal.** Timbre no pudo completarlo; requiere atención |
| `invoice.representation_ready` | El PDF de un documento aceptado está almacenado. Trae `data.artifacts`: un enlace y un hash por cada archivo que le debés al comprador |
| `invoice.representation_failed` | Se desistió de generar el PDF. Los artefactos XML no se ven afectados |

Los dos últimos no reportan cambio de estado (`status` y `previousStatus` son `null`): el documento está `accepted` desde antes. `invoice.accepted` se envía **antes** de que exista el PDF, así que si reenviás el PDF a tu comprador, esperá `invoice.representation_ready`. Cada uno se dispara como máximo una vez por documento.

Los registros de entrega se escriben **en la misma transacción de base de datos que el evento de ciclo de vida que reportan**. Un veredicto confirmado siempre debe su notificación: no existe una ventana en la que una factura esté `accepted` pero nada se haya encolado para avisarte. La entrega es al-menos-una-vez y acotada; que un consumidor esté caído nunca puede cambiar el estado fiscal de una factura.

Cada solicitud lleva:

```
Timbre-Delivery-Id: 7b65254a-e21d-46b3-97a9-3477ffc8add8
Timbre-Event-Type:  invoice.accepted
Timbre-Signature:   t=1784965429,v1=ad7a4cf3...
Content-Type:       application/json
```

### Verificar una entrega

Sobre los bytes **crudos** del cuerpo; no vuelvas a serializar el JSON, la firma cubre exactamente lo que se envió:

1. Extraé `t` y cada valor `v1` de `Timbre-Signature`.
2. Rechazá si `|now − t|` supera tu tolerancia (300 s es un valor razonable). Junto con que el id de entrega está ligado a la firma, esta es la defensa contra repetición.
3. Calculá `HMAC-SHA256(secret, "v1:" + deliveryId + ":" + t + ":" + rawBody)` y aceptá si coincide con **cualquiera** de los valores `v1` presentados, comparados en tiempo constante.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyTimbreWebhook({ header, deliveryId, rawBody, secrets, toleranceSeconds = 300 }) {
  const parts = header.split(",").map((p) => p.trim());
  const t = Number(parts.find((p) => p.startsWith("t="))?.slice(2));
  const presented = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!Number.isInteger(t) || presented.length === 0) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - t) > toleranceSeconds) return false;

  return secrets.some((secret) => {
    const expected = createHmac("sha256", secret)
      .update(`v1:${deliveryId}:${t}:${rawBody}`, "utf8")
      .digest("hex");
    return presented.some(
      (candidate) =>
        candidate.length === expected.length &&
        timingSafeEqual(Buffer.from(candidate), Buffer.from(expected)),
    );
  });
}
```

**Deduplicá por `Timbre-Delivery-Id`.** Es estable entre reintentos y también aparece como `id` dentro del payload, así que el cuerpo por sí solo basta.

### Payload

```json
{
  "specVersion": 1,
  "id": "7b65254a-e21d-46b3-97a9-3477ffc8add8",
  "type": "invoice.accepted",
  "environment": "sandbox",
  "data": {
    "invoiceId": "f0ce82a6-2b49-4286-9739-60eaba313d26",
    "eventId": "…",
    "eventType": "accepted",
    "status": "accepted",
    "previousStatus": "processing",
    "documentType": "FE",
    "environment": "sandbox",
    "clave": "50625072600310112345600100001010000000001141984929",
    "numeroConsecutivo": "00100001010000000001",
    "totalComprobante": "146900.00000",
    "currency": "CRC",
    "occurredAt": "2026-07-25T18:00:00.000Z",
    "detail": { "state": "aceptado" }
  }
}
```

Las claves van ordenadas y el JSON no lleva espacios porque esos bytes exactos son los que cubre el HMAC. El payload deliberadamente no trae la identificación del receptor ni el detalle de líneas; para eso consultá la factura o sus artefactos.

`invoice.representation_ready` agrega una clave a `data`, con la misma forma que `artifacts` en la lectura de la factura:

```json
"artifacts": [
  { "contentType": "application/xml; charset=utf-8", "sha256": "9f2c…", "type": "signed_xml", "url": "/core/v1/invoices/f0ce…/artifacts/signed_xml" },
  { "contentType": "application/xml; charset=utf-8", "sha256": "41aa…", "type": "hacienda_response_xml", "url": "/core/v1/invoices/f0ce…/artifacts/hacienda_response_xml" },
  { "contentType": "application/pdf", "sha256": "c07e…", "type": "representation_pdf", "url": "/core/v1/invoices/f0ce…/artifacts/representation_pdf" }
]
```

Todos los demás payloads son byte por byte idénticos a como eran antes de que existiera esa clave.

### Rotar un secreto

```bash
curl -X POST ".../v1/webhooks/endpoints/$ID/secrets?overlapSeconds=86400"
```

El secreto nuevo se devuelve una sola vez; el anterior sigue firmando hasta que termine la superposición. Durante esa ventana cada solicitud lleva **dos** valores `v1`, así que un consumidor que verifique con cualquiera de los dos secretos tiene éxito y podés desplegar el nuevo sin un despliegue coordinado. `overlapSeconds=0` es un corte inmediato.

### Evidencia de entregas y pruebas

```bash
curl ".../v1/webhooks/deliveries?invoiceId=$ID&status=failed&limit=50"
curl -X POST ".../v1/webhooks/endpoints/$ID/test"
```

La evidencia registra los intentos, el último estado HTTP, una muestra acotada y redactada del cuerpo de tu respuesta, los tiempos y la marca de entrega. Una entrega de prueba viaja por el outbox ordinario con firma y reintentos ordinarios, así que una prueba exitosa demuestra la ruta real.

Deshabilitar un endpoint (`DELETE /v1/webhooks/endpoints/$ID`) detiene la distribución nueva y pausa los intentos; las filas de entrega existentes se conservan como evidencia.

---

## Artefactos fiscales

```bash
curl -O -J ".../v1/invoices/$ID/artifacts/signed_xml" -H "Authorization: Bearer $API_KEY"
```

| Artefacto | Qué es |
| --- | --- |
| `generated_xml` | El documento FE 4.4 sin firmar que generó Timbre |
| `signed_xml` | El documento firmado con XAdES que efectivamente se envió |
| `hacienda_response_xml` | La respuesta firmada de Hacienda (presente al llegar a un estado terminal, cuando Hacienda la entrega) |
| `representation_pdf` | La representación imprimible de un documento **aceptado**; ver abajo |

Los bytes se sirven tal cual (re-serializar `signed_xml` rompería la firma sobre ellos) y `ETag` lleva el SHA-256 registrado cuando se escribió el artefacto, para que puedas demostrar que recibiste el mismo documento que Timbre firmó y envió. Cada descarga agrega un evento `artifact_downloaded` a la pista de auditoría de la factura.

`404 artifact_not_found` significa que la factura todavía no llegó a la etapa que lo produce; `404 invoice_not_found` significa que el id no pertenece a tu proyecto; `403 representation_not_enabled` significa que se pidió el PDF de un documento cuya cuenta no incluía PDF cuando fue aceptado, y esperar no lo producirá.

### La representación imprimible (PDF)

Cuando Hacienda acepta un documento, Timbre genera su representación una sola vez, a partir de las mismas instantáneas congeladas con las que se generó el XML firmado, y la guarda como `representation_pdf`. Un documento rechazado nunca la recibe: según MH-DGT-RES-0027-2024 art. 9, un comprobante rechazado no tiene validez.

**Hacérsela llegar a tu comprador es un paso de tu sistema.** Timbre no envía correo al receptor. MH-DGT-RES-0027-2024 art. 5 permite entregar la representación por correo electrónico "o puesta a disposición por algún otro medio electrónico autorizado por el cliente", y solo tu sistema sabe qué canal acordó tu comprador. Esperá `invoice.representation_ready` (o consultá la factura hasta que `representation.status` sea `ready`) y luego reenviá el XML firmado, la respuesta de Hacienda y el PDF: los tres enlaces de `artifacts`.

`representation.status` es uno de:

| Estado | Significado |
| --- | --- |
| `awaiting_acceptance` | Hacienda todavía no aceptó el documento |
| `pending` | Aceptado; el PDF se está generando |
| `ready` | Almacenado; su enlace está en `artifacts` |
| `failed` | Se desistió de generarlo; los artefactos XML no se ven afectados |
| `not_enabled` | La cuenta no incluía PDF cuando se aceptó el documento. Trae `code: "representation_not_enabled"` |
| `not_applicable` | Rechazado o con fallo permanente: no hay un documento válido que representar |

Quien aprovisiona la cuenta define si incluye PDF (`POST /core/v1/control/accounts/{id}/features`); un despliegue autoalojado siempre lo incluye. El ajuste aplica a los documentos aceptados después de cambiarlo, nunca a los ya decididos.

**Qué hay en la página.** La parte superior es lo que lee un comprador: emisor, cliente, fecha, líneas y totales. Todo lo demás que dice el XML firmado (clave, consecutivo, códigos de actividad, códigos de ubicación de la DGT, los rubros del resumen) está en una franja *Información fiscal* al pie. No se omite nada: el art. 5 exige que la representación muestre legiblemente el contenido del comprobante.

**Personalización de marca** (`PUT /v1/issuers/branding`): logo, color de acento, canales de contacto, `headerStyle` (`band` o `minimal`), `logoPosition` (`left` o `center`), `paymentInstructions` y `footerNote` (texto libre, cada uno en su propio recuadro rotulado, ninguno parte del documento firmado), `showLineCodes` (una columna CAByS en lugar de un código pequeño bajo cada descripción) y `qrEnabled`.

**El QR está apagado por defecto.** El art. 5 pide un QR de al menos 2,5 × 2,5 cm en la esquina inferior derecha, pero el Transitorio III suspende ese requisito hasta que la DGT anuncie su entrada en vigencia, y el art. 4 no define qué debe codificar. Cuando se habilita, codifica la clave de 50 dígitos (el identificador que usa toda consulta a Hacienda) y nada más. Los cambios de marca aplican a los documentos generados después: un PDF almacenado se escribe una vez y nunca se redibuja.

---

## Referencia de la API

Toda ruta requiere `Authorization: Bearer <api-key>` y se limita al proyecto que llama. La especificación autoritativa y viva es `/openapi.json`; `/docs` la presenta.

### Emisores

| Método | Ruta | Propósito |
| --- | --- | --- |
| `POST` | `/v1/issuers` | Dar de alta el perfil del emisor con su certificado de firma |
| `GET` | `/v1/issuers` | Leer el perfil y los metadatos del certificado |
| `PUT` | `/v1/issuers/certificate` | Rotar el certificado de firma |
| `PUT` | `/v1/issuers/environments/{environment}/credentials` | Definir las credenciales de Hacienda para un ambiente |
| `POST` | `/v1/issuers/activities` | Registrar una actividad económica |
| `GET` | `/v1/issuers/activities` | Listar las actividades registradas |
| `POST` | `/v1/issuers/branches` | Registrar una sucursal |
| `POST` | `/v1/issuers/branches/{branchId}/terminals` | Registrar una terminal bajo una sucursal |

### Facturas

| Método | Ruta | Propósito |
| --- | --- | --- |
| `POST` | `/v1/invoices` | Crear un borrador, o crear y finalizar en una sola llamada |
| `POST` | `/v1/invoices/{id}/finalize` | Numerar, congelar y encolar un borrador |
| `GET` | `/v1/invoices/{id}` | Leer el estado actual |
| `GET` | `/v1/invoices/{id}/events` | Leer la pista de auditoría de solo adición |
| `POST` | `/v1/invoices/{id}/retry` | Reencolar una factura finalizada que nunca llegó a la cola |
| `GET` | `/v1/invoices/{id}/artifacts/{artifactType}` | Descargar `generated_xml`, `signed_xml`, `hacienda_response_xml` o `representation_pdf` |

### Cotizaciones y catálogo

| Método | Ruta | Propósito |
| --- | --- | --- |
| `POST` | `/v1/quotes` | Cotizar una venta: la misma derivación, sin efectos fiscales |
| `GET` | `/v1/catalogs/cabys` | Buscar en la versión activa del catálogo CAByS (`q`, `asOf` opcional, `limit`) |

### Webhooks

| Método | Ruta | Propósito |
| --- | --- | --- |
| `POST` | `/v1/webhooks/endpoints` | Registrar un endpoint; devuelve el secreto una sola vez |
| `GET` | `/v1/webhooks/endpoints` | Listar endpoints (nunca los secretos) |
| `POST` | `/v1/webhooks/endpoints/{id}/secrets` | Rotar el secreto con una ventana de superposición |
| `POST` | `/v1/webhooks/endpoints/{id}/test` | Encolar una entrega `webhook.test` |
| `DELETE` | `/v1/webhooks/endpoints/{id}` | Deshabilitar un endpoint |
| `GET` | `/v1/webhooks/deliveries` | Evidencia de entregas, filtrable por `invoiceId`, `status`, `limit` |

### Otros

| Método | Ruta | Propósito |
| --- | --- | --- |
| `GET` | `/health` | Verificación de vida; sin autenticación |
| `POST` | `/v1/receivers/validate` | Verificar una identificación de receptor contra el padrón de contribuyentes en caché |

---

## Referencia de estados y errores

### Estados de la factura

`draft` · `finalized` · `queued` · `generated` · `signed` · `submitted` · `processing` · `accepted` · `rejected` · `retry_pending` · `permanent_error`

Terminales: `accepted`, `rejected`, `permanent_error`.

### Errores de factura

| Código | HTTP | Significado |
| --- | --- | --- |
| `issuer_not_found` | 404 | El emisor no pertenece a este proyecto, o está inactivo |
| `invoice_not_found` | 404 | No existe esa factura en este proyecto |
| `artifact_not_found` | 404 | La factura todavía no produjo ese artefacto |
| `representation_not_enabled` | 403 | Se pidió el PDF y la cuenta no incluía PDF cuando se aceptó el documento |
| `environment_mismatch` | 422 | El ambiente indicado no es el del proyecto |
| `unsupported_document_type` | 422 | El tipo de documento no tiene generador de XML, así que no puede emitirse. Los cuatro tipos `FE`, `TE`, `NC` y `ND` pueden emitirse ([limitación 5](#limitaciones-actuales)) y el esquema de creación rechaza cualquier otro con `400 invalid_payload`, por lo que lo que llega a este código es un borrador guardado con un tipo que la versión actual ya no genera. La verificación ocurre antes de consumir un consecutivo |
| `receptor_required` | 422 | Se creó una `FE` sin `receptor`. Solo `FacturaElectronica_V4.4.xsd` hace obligatorio `Receptor`; emití un `TE` para una venta a un comprador sin identificar |
| `unsupported_field_for_document_type` | 422 | El payload trae un campo que el esquema del tipo de documento no declara. Hoy es un `TE` con `codigoActividadReceptor` o un `transactionType` de línea: `TiqueteElectronico_V4.4.xsd` no tiene elemento para ninguno, así que el documento se rechaza en lugar de emitirse con el campo omitido |
| `informacion_referencia_required` | 422 | Se creó una `NC` o `ND` sin referencia, o con una cuyo `numero` no es una clave de 50 caracteres. Ambas notas existen solo como correcciones de un documento que Hacienda conoce, y Hacienda rechaza las referencias desconocidas (-29). Se verifica al crear y de nuevo al finalizar un borrador guardado, ambas veces antes de consumir un consecutivo |
| `receiver_invalid` | 422 | El padrón dice que la identificación del receptor es inválida |
| `receiver_unconfirmed` | 422 | No se pudo confirmar el receptor y la política es `required` |
| `expected_total_mismatch` | 422 | Tu `expectedTotal` no coincide con el cálculo autoritativo |
| `invalid_identification` | 422 | La identificación del emisor no sirve para generar la clave |
| `sequence_not_found` | 409 | No existe secuencia de numeración para esta sucursal, terminal y tipo |
| `consecutive_overflow` | 409 | Se agotó el espacio de consecutivos de 20 dígitos de esta línea |
| `idempotency_conflict` | 409 | La idempotency key se reutilizó con un cuerpo distinto |
| `invalid_transition` | 409 | La operación no aplica al estado actual de la factura |
| `queue_unavailable` | 503 | Finalizada, pero el broker rechazó el trabajo: reintentá con `/retry` |

Los fallos de validación devuelven `400` con `invalid_payload`, `invalid_path_parameter`, `invalid_query_parameter` o `invalid_idempotency_key`, y `invalid_payload` incluye un arreglo `issues`.

### Errores de derivación de impuestos

Aplican por igual a `POST /v1/invoices`, `POST /v1/invoices/{id}/finalize` y `POST /v1/quotes`. **Todos ocurren antes de consumir un consecutivo**, así que un rechazo nunca deja un hueco en tu numeración.

| Código | HTTP | Qué significa para vos |
| --- | --- | --- |
| `tax_supplied_by_caller` | 422 | Enviaste un campo que Timbre deriva, casi siempre `esServicio`, que era legítimo bajo el contrato anterior. Quitalo; no hay forma de sobrescribirlo. También se levanta con `detalleSurtido`, que esta versión no modela. |
| `cabys_unknown` | 422 | El código CAByS no está en la versión del catálogo vigente en la fecha de emisión. Verificalo con `GET /v1/catalogs/cabys`; la respuesta puede variar según la fecha. |
| `tariff_ambiguous` | 422 | El catálogo publica una tarifa que ninguna regla modela (hoy: 0,5%). Timbre rechaza en lugar de adivinar un `CodigoTarifaIVA`. Hace falta una regla, no un cambio de payload: reportalo. |
| `regime_unsupported` | 422 | El régimen tributario del emisor no está modelado. Los emisores `zona_franca` se rechazan de plano: solo `normal` y `simplificado` derivan. |
| `exoneration_not_found` | 422 | Hacienda no reconoce el número de autorización. Una afirmación sin verificar nunca se degrada en silencio a una línea a precio completo. |
| `exoneration_expired` | 422 | La autorización existe pero no está vigente en la fecha **del documento** (ambos extremos incluidos). |
| `exoneration_cabys_not_covered` | 422 | La autorización está vigente pero no cubre ninguno de los códigos CAByS del documento: una exoneración que no puede aplicarse se rechaza en lugar de ignorarse. Cubrir *algunas* líneas es normal; las demás simplemente se gravan completas. |
| `exoneration_unavailable` | 422 | No se pudo verificar la autorización con Hacienda. Timbre rechaza en lugar de cobrar la tarifa completa a un comprador posiblemente exonerado. Reintentá cuando Hacienda se recupere. |
| `exoneration_authorization_malformed` | **400** | El valor no podía ser un número de autorización (largo fuera de 3 a 40, o caracteres fuera de `A-Z0-9-`), así que no se intentó ninguna consulta. Es un 400 y no un 422 porque es un campo mal formado como cualquier otro: en esta API, 422 significa "una solicitud bien formada que las reglas tributarias rechazan". |
| `draft_predates_derivation` | 422 | El borrador se guardó antes de que Timbre derivara el impuesto en el servidor, y su payload registrado no puede re-derivarse. Volvé a crearlo con el contrato en forma de venta. |
| `unsupported_document_type` | 422 | No es una regla tributaria; se lista aquí solo porque comparte la misma ruta de alcance: igual que `draft_predates_derivation`, se levanta en `POST /v1/invoices/{id}/finalize` contra el `documentType` propio de un **borrador guardado**, antes de cualquier numeración. `FE`, `TE`, `NC` y `ND` tienen generador desde el 2026-08-23, así que ahora solo se dispara para un borrador registrado con un tipo que la versión ya no genera. `POST /v1/quotes` no puede levantarlo, porque no lleva tipo de documento. |
| `expected_total_mismatch` | 422 | Tu `expectedTotal` no coincide con el total autoritativo. |
| `catalog_unavailable` | **503** | Ninguna versión del catálogo CAByS está vigente en la fecha de emisión, así que no se puede derivar impuesto. No hiciste nada mal; no se escribió nada y un borrador queda intacto. |

Un código más, `cabys_withdrawn`, figura en el contrato pero **hoy no puede levantarse**: el catálogo guarda la columna `estado` de Hacienda sin que nada establezca su semántica, así que ningún código ramifica sobre ella. Se lista para que el contrato publicado sea el contrato completo y no el subconjunto que resulta alcanzable.

### Errores de emisor

`issuer_already_onboarded` · `branch_not_found` · `duplicate_activity_code` · `duplicate_branch_code` · `duplicate_terminal_code` · y la familia de certificados: `certificate_password_invalid`, `certificate_incomplete`, `certificate_invalid`, `certificate_not_yet_valid`, `certificate_expired`, `certificate_identification_missing`, `certificate_identification_mismatch`.

### Errores de webhook

`endpoint_not_found` (404) · `endpoint_disabled` (409) · `duplicate_endpoint` (409) · `invalid_endpoint_url` (422).

---

## Referencia de configuración

Se define por variables de entorno; `compose.yaml` documenta cada valor por defecto. Las que conviene conocer como integrador:

| Variable | Por defecto | Efecto |
| --- | --- | --- |
| `RECEIVER_VALIDATION_POLICY` | `required` | `required` rechaza receptores no confirmables, `best_effort` registra una advertencia, `disabled` verifica solo el formato. Las consultas van al padrón público de Hacienda y se cachean (24 h las positivas, 1 h las negativas). |
| `INVOICE_MAX_ATTEMPTS` | `8` | Presupuesto de reintentos para fallos *reintentables* de Hacienda. Un rechazo nunca lo consume. |
| `INVOICE_POLL_INTERVAL_MS` × `INVOICE_POLL_MAX_ATTEMPTS` | 15 s × 160 | Cuánto tiempo puede una factura permanecer en `procesando` (~40 min) antes de escalar a `permanent_error`. |
| `INVOICE_WORKER_CONCURRENCY` | `10` | Trabajos simultáneos que procesa el worker BullMQ de facturas. BullMQ usa 1 por defecto, lo que serializa cada ida y vuelta de envío y sondeo: una ráfaga de envíos se encola uno detrás de otro incluso después de que Hacienda ya los aceptó. |
| `WEBHOOK_MAX_ATTEMPTS` | `8` | Intentos de entrega antes de marcar una entrega como `failed`. |
| `WEBHOOK_SECRET_OVERLAP_SECONDS` | `86400` | Superposición por defecto en una rotación. |
| `WEBHOOK_TIMEOUT_MS` / `WEBHOOK_LEASE_MS` | 10 s / 60 s | Tiempo límite HTTP por entrega, y cuánto se reserva una entrega reclamada. El lease debe superar al timeout; el servicio se niega a arrancar en caso contrario. |
| `RATE_LIMIT_WINDOW_SECONDS` | `60` | Ventana del límite de tasa; el techo por proyecto es un atributo del proyecto. |
| `API_DOCS_ENABLED` | `false` | Sirve `/docs` y `/openapi.json`, ambos sin autenticación. |

Los endpoints de IdP y de recepción de Hacienda son configuración fija del servidor, en lista permitida. Nada en una solicitud puede redirigir un envío a otro lugar.

---

## Limitaciones actuales

Verificadas contra la versión actual. Son huecos, no opiniones: planificá en torno a ellos.

**1. La firma local no puede tener éxito con el emisor sembrado, y su certificado se lee como ilegible, por diseño.**
El material del certificado sembrado es falso a propósito. Leer el perfil del emisor lo devuelve con `certificateUnreadable: true` y sin metadatos de `certificate`; firmar una factura termina en `permanent_error` con un mensaje de análisis del certificado. Dá de alta un certificado real (de sandbox) a través de la API para ejercitar la firma de forma local.

**2. Los cuatro documentos de venta pueden emitirse: `FE`, `TE`, `NC` y `ND`.** Cada uno se genera contra su propio XSD incluido y se valida contra él antes de firmar. Tres reglas por tipo se aplican al crear, antes de consumir un consecutivo:

- **`NC` y `ND` requieren una referencia.** Al menos una entrada `informacionReferencia` cuyo `numero` sea la clave de 50 caracteres del documento que se corrige. Hacienda verifica las claves referenciadas contra su propia base de datos y rechaza las desconocidas (-29), así que una nota sin referencia se rechaza aquí y no se numera para que Hacienda la rechace después.
- **`FE` requiere `receptor`; `TE`, `NC` y `ND` no.** Solo `FacturaElectronica_V4.4.xsd` declara `Receptor` con `minOccurs` 1. Un tiquete a un cliente de paso que no da cédula se emite sin `Receptor` y no se intenta ninguna consulta al padrón.
- **`TE` rechaza `codigoActividadReceptor` y el `transactionType` de línea.** `TiqueteElectronico_V4.4.xsd` no declara ningún elemento para ninguno: no es opcional, está ausente. Un payload que lleve alguno se rechaza (`unsupported_field_for_document_type`) en lugar de emitirse con el campo omitido en silencio.

Lo que todavía NO distingue el tipo de documento es la **derivación de impuestos**: `resolveTariff` ve una tarifa y no un tipo de documento, así que los códigos transitorios que la nota 8.1 restringe a las notas (`05`, `06`, `07`) siguen inalcanzables en todos los tipos. En concreto, una línea al 8% sigue rechazándose (`tariff_ambiguous`) incluso en una `NC` o `ND`, donde el código `07` ahora sería legal. Ver la [limitación 8](#limitaciones-actuales).

**3. No hay catálogo cargado hasta que lo cargues, y el único del repositorio es un fixture de 5 códigos.** El seed de desarrollo no ingiere CAByS, así que un stack nuevo no puede derivar ningún impuesto: las cotizaciones y finalizaciones responden `503 catalog_unavailable` hasta que una persona operadora corra `cabys:ingest ... --activate` (ver el [paso 1 del recorrido](#1-cargar-un-catálogo-cabys)). Lo que trae el repositorio es `services/core/test/fixtures/cabys/snapshot-2026-01-01.jsonl`: cinco códigos, disponibles para ingerir, solo para uso local. Todavía no hay una fuente CAByS masiva conectada; cuál es el artefacto autoritativo y si puede redistribuirse es una pregunta abierta. Cargar una versión sigue siendo una acción de operación con acceso a shell, no una llamada a la API, porque decide el impuesto de todas las facturas futuras.

**4. Solo la elección del código para tarifa cero sigue siendo provisional.** Desde el 2026-08-22 las correspondencias de tarifa están confirmadas contra la nota 8.1 de *Anexos y Estructuras*: 13%→`08`, 4%→`04`, 2%→`03`, 1%→`02`, y una regla nueva mapea 0,5%→`09` (antes se rechazaba de plano). Una línea al 8% se **rechaza** (`tariff_ambiguous`) porque su único código, el transitorio `07`, la nota 8.1 lo restringe a notas de crédito y débito. Timbre ahora las emite, pero `resolveTariff` recibe una tarifa y nada más, y se comparte con `POST /v1/quotes`, que no lleva tipo de documento, así que el rechazo sigue aplicando a todos los tipos. Levantarlo requiere pasar el tipo de documento por la derivación y una regla autoritativa para todo el conjunto transitorio, que nada aquí provee. La única correspondencia provisional que queda es 0%→`01`: el porcentaje del catálogo no distingue el cero con crédito completo (`01`) de la exenta (`10`) ni del cero sin crédito (`11`), así que los documentos bajo esa regla quedan marcados en la procedencia y son localizables por id de regla. Las tarifas reducidas por actividad (salud 4%, educación 2%, seguros 2%) y los impuestos específicos (alcohol, bebidas embotelladas, cemento, tabaco) siguen **sin derivarse en absoluto**: se difirieron a propósito, no se pasaron por alto. Si tu negocio los necesita, decilo antes de adoptar Timbre: un documento que requiera uno no puede emitirse correctamente hoy.

**5. El caso de éxito de la ruta de exoneraciones no está verificado.** El 404 ("no existe tal autorización") está confirmado contra el endpoint real; la forma del 200 no, porque no se contó con un número de autorización real para probar. El mapeo de campos del cliente se construyó a partir de fuentes secundarias. Falla en la dirección segura (rechazando en lugar de gravar mal), pero hasta que pase un número real, tratá la facturación con exoneración como no comprobada.

---

## Pasar a producción

1. **Pasá la compuerta del sandbox con la compilación que vas a desplegar**; ver el README del servicio. Una suite unitaria en verde es necesaria pero no suficiente.
2. **Resolvé la gestión de llaves en serio.** `TIMBRE_MASTER_KEY` es una llave AES-GCM guardada en el entorno; producción pide cifrado de sobre respaldado por un KMS (AWS KMS, Vault Transit).
3. **Conectá un cliente verificado del padrón de contribuyentes** y devolvé `RECEIVER_VALIDATION_POLICY` a `required`.
4. **Usá un proyecto de producción.** El ambiente es fijo por proyecto; no podés cambiar uno existente.
5. **Verificá las firmas de los webhooks y deduplicá por id de entrega** antes de actuar sobre una notificación.
6. **Mantené `/docs` cerrado** (`API_DOCS_ENABLED=false`) salvo que exponerlo sea una decisión deliberada: no tiene autenticación.
7. **Conservá los artefactos.** El XML firmado y la respuesta de Hacienda son tu evidencia fiscal; se registran sus hashes SHA-256 para que puedas demostrar la integridad más adelante.
