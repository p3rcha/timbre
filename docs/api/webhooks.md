---
title: Webhooks
description: Referencia de los endpoints de webhooks del motor, con un ejemplo en curl para cada uno.
---

# Webhooks

Los ejemplos asumen un motor local en `http://127.0.0.1:3000` y una llave en `TIMBRE_API_KEY` (en desarrollo, `export TIMBRE_API_KEY=timbre-local-development-key`). Los cuerpos muestran la forma de la solicitud con valores de relleno: reemplazalos por los de tu venta.

## POST /core/v1/webhooks/endpoints

Register a webhook endpoint

Creates an endpoint and issues its first signing secret. The secret is returned exactly once and cannot be read again.

### Cuerpo

Esquema `CreateWebhookEndpointRequest`, `application/json`.

| Campo | Tipo | Requerido | Descripción |
| --- | --- | --- | --- |
| `url` | string (uri) | sí | HTTPS destination for signed webhook deliveries. Plain http is accepted only for loopback addresses in local development. |
| `description` | string | no | Optional operator note identifying this endpoint. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 201 | The endpoint was created; the response carries its secret. | `CreatedWebhookEndpointResponse` |
| 400 | The request payload is invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 409 | This project already has an endpoint with that URL. | `ApiError` |
| 422 | The URL is not an acceptable delivery destination. | `ApiError` |

### Ejemplo

```bash
curl -X POST "http://127.0.0.1:3000/core/v1/webhooks/endpoints" \
  -H "Authorization: Bearer $TIMBRE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
  "url": "https://example.com/hooks/timbre"
}'
```

## GET /core/v1/webhooks/endpoints

List this project's webhook endpoints

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The project's endpoints. Never includes secrets. | `WebhookEndpointsResponse` |
| 401 | Bearer authentication failed. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/webhooks/endpoints" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## POST /core/v1/webhooks/endpoints/{id}/secrets

Rotate an endpoint's signing secret

Issues a new secret while the previous one keeps signing for the overlap window, so a consumer can adopt the new secret without a coordinated deploy. During the overlap Timbre-Signature carries one v1 value per active secret.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `id` | path | sí | string (uuid) | UUID of the webhook endpoint. |
| `overlapSeconds` | query | no | integer,null | How long the previous secret keeps signing alongside the new one. Defaults to the server's configured overlap; 0 is an immediate cutover. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The new secret, shown exactly once. | `RotatedWebhookSecretResponse` |
| 400 | The path or query parameter is invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | The endpoint does not exist for this project. | `ApiError` |

### Ejemplo

```bash
curl -X POST "http://127.0.0.1:3000/core/v1/webhooks/endpoints/$ID/secrets" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## DELETE /core/v1/webhooks/endpoints/{id}

Disable a webhook endpoint

Deactivates the endpoint. New events stop fanning out to it; already-created deliveries are kept as evidence and are not attempted while it is disabled.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `id` | path | sí | string (uuid) | UUID of the webhook endpoint. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The endpoint is now disabled. | `WebhookEndpointResponse` |
| 400 | The path parameter is invalid. | `ApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | The endpoint does not exist for this project. | `ApiError` |

### Ejemplo

```bash
curl -X DELETE "http://127.0.0.1:3000/core/v1/webhooks/endpoints/$ID" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## POST /core/v1/webhooks/endpoints/{id}/test

Enqueue a test delivery

Enqueues a `webhook.test` payload through the ordinary outbox, so it is signed and retried exactly like a real notification.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `id` | path | sí | string (uuid) | UUID of the webhook endpoint. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 202 | The test delivery was enqueued. | `TestWebhookDeliveryResponse` |
| 400 | The path parameter is invalid. | `ApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | The endpoint does not exist for this project. | `ApiError` |
| 409 | The endpoint is disabled. | `ApiError` |

### Ejemplo

```bash
curl -X POST "http://127.0.0.1:3000/core/v1/webhooks/endpoints/$ID/test" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## GET /core/v1/webhooks/deliveries

List webhook delivery evidence

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `invoiceId` | query | no | string (uuid) | Only deliveries reporting this invoice. |
| `status` | query | no | "pending" \| "delivered" \| "failed" | Only deliveries in this state. |
| `limit` | query | no | integer | Maximum deliveries to return, newest first. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | Matching deliveries, newest first. | `WebhookDeliveriesResponse` |
| 400 | A query parameter is invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/webhooks/deliveries" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## POST /core/v1/webhooks/deliveries/{id}/redeliver

Send a failed delivery again

Puts a delivery that exhausted its retries back in the outbox, due now and with a full retry budget. It keeps its id and payload, so a consumer that deduplicates on the payload `id` sees the event it missed, not a new one.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `id` | path | sí | string (uuid) | UUID of the webhook delivery. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 202 | The delivery is pending again. | `WebhookDeliveryResponse` |
| 400 | The path parameter is invalid. | `ApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | The delivery does not exist for this project. | `ApiError` |
| 409 | The delivery has not failed, or its endpoint is disabled. | `ApiError` |

### Ejemplo

```bash
curl -X POST "http://127.0.0.1:3000/core/v1/webhooks/deliveries/$ID/redeliver" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```
