---
title: Cotizaciones
description: Referencia de los endpoints de cotizaciones del motor, con un ejemplo en curl para cada uno.
---

# Cotizaciones

Los ejemplos asumen un motor local en `http://127.0.0.1:3000` y una llave en `TIMBRE_API_KEY` (en desarrollo, `export TIMBRE_API_KEY=timbre-local-development-key`). Los cuerpos muestran la forma de la solicitud con valores de relleno: reemplazalos por los de tu venta.

## POST /core/v1/quotes

Price a sale without issuing anything

Runs the same CAByS-driven tax derivation and monetary calculation a real invoice runs, and stops there: no consecutive is consumed, no clave allocated, no signature produced and no invoice stored. The response carries the full line breakdown, the ResumenFactura totals, the provenance behind every derived tariff, and the catalog version the answer depends on.

### Cuerpo

Esquema `QuoteRequest`, `application/json`.

| Campo | Tipo | Requerido | Descripción |
| --- | --- | --- | --- |
| `issuerId` | string (uuid) | sí |  |
| `issueDate` | string | no |  |
| `currency` | object | no |  |
| `exoneration` | object | no |  |
| `lines` | object[] | sí |  |
| `otherCharges` | object[] | no |  |
| `ivaReturned` | string | no |  |
| `expectedTotal` | string | no |  |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The priced sale. | `QuoteResponse` |
| 400 | The request payload is invalid, including `exoneration_authorization_malformed` -- a value that could not be an authorization number at all, so no lookup was attempted. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | The issuer is not available to this project. | `ApiError` |
| 422 | The sale cannot be priced: `cabys_unknown`, `cabys_withdrawn`, `tariff_ambiguous`, `tax_supplied_by_caller`, `regime_unsupported`, `expected_total_mismatch`, `exoneration_not_found`, `exoneration_expired`, `exoneration_cabys_not_covered` or `exoneration_unavailable`. | `ApiError` |
| 503 | No CAByS catalog version is effective on the quoted date. | `ApiError` |

### Ejemplo

```bash
curl -X POST "http://127.0.0.1:3000/core/v1/quotes" \
  -H "Authorization: Bearer $TIMBRE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
  "issuerId": "00000000-0000-4000-8000-000000000000",
  "lines": [
    {
      "lineNumber": 1,
      "cabys": "string",
      "detail": "string",
      "quantity": "string",
      "unitOfMeasure": "1",
      "unitPrice": "string"
    }
  ]
}'
```
