---
title: Catálogo CAByS
description: Cargar una versión del catálogo, leerlo y cotizar una venta sin emitir nada.
---

# Catálogo CAByS

El Catálogo de Bienes y Servicios (CAByS) de Hacienda se guarda como una serie de instantáneas inmutables con fecha de vigencia, en lugar de consultarse en vivo: cada archivo ingerido se convierte en su propia versión del catálogo, y una consulta o búsqueda se resuelve contra la versión activa a una fecha dada. Cargar una versión nueva decide qué impuesto derivará cada factura futura, así que es una acción de operación con acceso a shell, no un endpoint de la API:

```bash
docker compose run --rm api bun run cabys:ingest <path> --effective-from YYYY-MM-DD [--activate]
```

- `<path>`: una instantánea JSONL normalizada, una fila CAByS por línea (la forma exacta está en `src/cabys/snapshot.ts`), resuelta relativa al directorio de trabajo del contenedor. `test/fixtures/cabys/snapshot-2026-01-01.jsonl` es un fixture de 5 códigos solo para uso local; todavía no hay una fuente masiva conectada.
- `--effective-from YYYY-MM-DD`: obligatorio; la fecha desde la que la versión empieza a atender consultas una vez activa.
- `--activate`: opcional. Sin él, la versión se ingiere pero permanece inactiva.

La ingesta es idempotente por contenido: el SHA-256 se calcula sobre los bytes crudos del archivo, no sobre las filas analizadas, y se compara con toda versión existente antes de escribir nada, así que volver a correrla sobre el mismo archivo reporta el id de la versión existente y no escribe nada. Una versión cuyo número de filas es menos de la mitad del de su predecesora se rechaza de plano por considerarse una descarga truncada y no una revisión.

La activación es un paso separado y deliberado de la ingesta. Una versión recién ingerida se escribe en la base de datos pero es invisible para las rutas de lectura del propio catálogo (la consulta y la búsqueda solo resuelven la versión activa en una fecha dada), así que puede quedar cargada e inspeccionada (consultá `cabys_codes` por su id de versión directamente) antes de que algo la vuelva autoritativa. Volvé a correr el comando con `--activate`, o incluí el flag desde la primera vez, cuando el contenido se vea bien.

## Leer el catálogo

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

## Cotizar una venta sin emitir nada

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

La respuesta trae `lines`, el `resumen` completo, `warnings`, el `catalogVersion` contra el que se resolvió cada línea (una cotización nunca abarca dos versiones) y `provenance`: por línea, la tarifa del catálogo, el id de la regla que la mapeó a un `CodigoTarifaIVA`, la `confidence` de esa regla (`confirmed` o `provisional`) y las reglas de contexto que se activaron. Solo `R-RATE-13` es `confirmed`; ver el [manual](manual.md#procedencia-y-reproducibilidad).

Los rechazos son 422 con los códigos de error de derivación de impuestos, `400` para `exoneration_authorization_malformed` (un valor que no podía ser un número de autorización, así que no se intentó consulta), `404` para un emisor fuera del proyecto y `503 catalog_unavailable` cuando ninguna versión está vigente en la fecha cotizada. El [manual del producto](manual.md#errores-de-derivación-de-impuestos) explica qué significa cada uno para quien integra.

El cliente CAByS también tiene un test de contrato en vivo, protegido de la misma forma que la [compuerta de aceptación del sandbox](compuerta-sandbox.md), para que la suite ordinaria nunca dependa de que Hacienda esté accesible. No necesita credenciales: el endpoint es público:

```bash
docker compose run --rm -e RUN_HACIENDA_CABYS_LIVE=true api bun test src/hacienda/cabys-live.test.ts
```
