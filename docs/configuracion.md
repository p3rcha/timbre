---
title: Referencia de configuración
description: Las variables de entorno que cambian el comportamiento del motor y sus valores por defecto.
---

# Referencia de configuración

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
