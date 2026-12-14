---
title: Pasar a producción
description: La lista de verificación antes de emitir contra el ambiente de producción de Hacienda.
---

# Pasar a producción

1. **Pasá la compuerta del sandbox con la compilación que vas a desplegar**; ver [la compuerta de aceptación del sandbox](compuerta-sandbox.md). Una suite unitaria en verde es necesaria pero no suficiente.
2. **Resolvé la gestión de llaves en serio.** `TIMBRE_MASTER_KEY` es una llave AES-GCM guardada en el entorno; producción pide cifrado de sobre respaldado por un KMS (AWS KMS, Vault Transit).
3. **Conectá un cliente verificado del padrón de contribuyentes** y devolvé `RECEIVER_VALIDATION_POLICY` a `required`.
4. **Usá un proyecto de producción.** El ambiente es fijo por proyecto; no podés cambiar uno existente.
5. **Verificá las firmas de los webhooks y deduplicá por id de entrega** antes de actuar sobre una notificación.
6. **Mantené `/docs` cerrado** (`API_DOCS_ENABLED=false`) salvo que exponerlo sea una decisión deliberada: no tiene autenticación.
7. **Conservá los artefactos.** El XML firmado y la respuesta de Hacienda son tu evidencia fiscal; se registran sus hashes SHA-256 para que puedas demostrar la integridad más adelante.
