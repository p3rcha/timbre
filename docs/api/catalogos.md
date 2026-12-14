---
title: Catálogos
description: Referencia de los endpoints de catálogos del motor, con un ejemplo en curl para cada uno.
---

# Catálogos

Los ejemplos asumen un motor local en `http://127.0.0.1:3000` y una llave en `TIMBRE_API_KEY` (en desarrollo, `export TIMBRE_API_KEY=timbre-local-development-key`). Los cuerpos muestran la forma de la solicitud con valores de relleno: reemplazalos por los de tu venta.

## GET /core/v1/catalogs/cabys

Search the CAByS catalog as of a date

A numeric query matches a code prefix; anything else matches the description. Results come from the catalog version in force on `asOf`, which defaults to today in Costa Rica time (UTC-6, no DST) -- the same convention `FechaEmision` uses.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `q` | query | sí | string |  |
| `asOf` | query | no | string |  |
| `limit` | query | no | integer |  |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | Matching catalog entries and the version they came from. | `SearchCabysResponse` |
| 400 | The query parameters are invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 503 | No catalog version is effective on the requested date. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/catalogs/cabys?q=arroz" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```
