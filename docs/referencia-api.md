---
title: Referencia de la API
description: La descripción OpenAPI del motor, la verificación de webhooks, los artefactos y las convenciones de la API.
---

# Referencia de la API

El motor describe su API en OpenAPI 3.1. El documento completo está versionado en [`api/openapi.json`](api/openapi.json), y las páginas de esta sección se generan desde él, con un ejemplo en `curl` por endpoint: [emisores](api/emisores.md), [receptores](api/receptores.md), [catálogos](api/catalogos.md), [cotizaciones](api/cotizaciones.md), [facturas](api/facturas.md), [webhooks](api/webhooks.md) y [salud, operación y uso](api/sistema.md). No se editan a mano: cambian con el código (`bun run docs:api`).

## Documentación de la API

El stack de desarrollo de Compose habilita la documentación de la API por defecto. `GET /docs` y `GET /openapi.json` no tienen autenticación a propósito y no están cubiertos por el límite de tasa por proyecto. `API_DOCS_ENABLED`, junto con los controles de despliegue y de acceso a la red, forman su frontera de acceso; no consideres la autenticación por API key del proyecto como protección de estas rutas. No habilites la documentación en producción salvo que exponerla sea una decisión operativa explícita.

El script de Scalar lo sirve el propio motor en `GET /docs/scalar.js`, desde un bundle vendorizado en `services/core/resources/scalar/` y fijado por SHA-256. El visor está configurado para no contactar a terceros (sin tipografías alojadas, telemetría, agente de IA ni MCP), así que la documentación interactiva funciona en una red sin salida y la Content Security Policy solo necesita permitir el mismo origen.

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
