---
title: Receptores
description: Referencia de los endpoints de receptores del motor, con un ejemplo en curl para cada uno.
---

# Receptores

Los ejemplos asumen un motor local en `http://127.0.0.1:3000` y una llave en `TIMBRE_API_KEY` (en desarrollo, `export TIMBRE_API_KEY=timbre-local-development-key`). Los cuerpos muestran la forma de la solicitud con valores de relleno: reemplazalos por los de tu venta.

## POST /core/v1/receivers/validate

Validate a Receptor identification against Hacienda's cached taxpayer registry

### Cuerpo

Esquema `ValidateReceiverRequest`, `application/json`.

| Campo | Tipo | Requerido | Descripción |
| --- | --- | --- | --- |
| `identificacion` | object | sí | The Receptor identification to validate. |
| `policy` | "required" \| "best_effort" \| "disabled" | no | Overrides the server's default receiver-validation policy for this request. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The receiver validation result. | `object` |
| 400 | The request payload is invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |

### Ejemplo

```bash
curl -X POST "http://127.0.0.1:3000/core/v1/receivers/validate" \
  -H "Authorization: Bearer $TIMBRE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
  "identificacion": {
    "tipo": "02",
    "numero": "3101123456"
  }
}'
```
