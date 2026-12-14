---
title: Salud, operación y uso
description: Referencia de los endpoints de salud, operación y uso del motor, con un ejemplo en curl para cada uno.
---

# Salud, operación y uso

Los ejemplos asumen un motor local en `http://127.0.0.1:3000` y una llave en `TIMBRE_API_KEY` (en desarrollo, `export TIMBRE_API_KEY=timbre-local-development-key`). Los cuerpos muestran la forma de la solicitud con valores de relleno: reemplazalos por los de tu venta.

## GET /health

Check gateway health

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The gateway is healthy. | `HealthResponse` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/health"
```

## GET /core/v1/ops/summary

Operational summary: invoice status counts, stuck documents, webhook delivery backlog, PDF render backlog

A document is STUCK when it has sat in any non-terminal status longer than the stuck threshold (configurable per read via ?stuckThresholdMs=). Hacienda's own SLA for reaching a verdict is three hours, so the default flags well before that. Webhook delivery counts span every endpoint of the calling project. Representation counts span every PDF render owed to the calling project's accepted invoices -- a render failure never moves fiscal state, so this is how an unfinished render becomes visible instead of silent.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `stuckThresholdMs` | query | no | integer |  |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The current operational picture. | `OpsSummaryResponse` |
| 400 | Invalid query parameter. | `ApiError` |
| 401 | Bearer authentication failed. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/ops/summary" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## GET /core/v1/usage

Documents filed this month against this account's allowance

The same figures the engine enforces against, so a caller displaying them can never disagree with a refusal. The environment is the calling project's own and is not a parameter — a project is pinned to one environment for life, and accepting one from the caller would be a tenant identifier somebody would try changing.

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | This month's usage and the ceiling it is measured against. | `UsageResponse` |
| 401 | Bearer authentication failed. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/usage" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```
