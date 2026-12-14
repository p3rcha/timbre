---
title: Compuerta de aceptación del sandbox
description: La prueba opt-in que envía documentos reales al sandbox de Hacienda antes de desplegar una compilación.
---

# Compuerta de aceptación del sandbox

`bun run test:sandbox` envía un documento FE 4.4 completo al sandbox real de Hacienda por la ruta de código de producción (alta, numeración, generación de XML, validación XSD, firma XAdES, envío y sondeo) y pasa solo con un `aceptado` oficial. Es la compuerta de liberación del hito; un `rechazado` se reporta con su evidencia pero no la satisface.

Deben cumplirse ambas condiciones antes de enviar nada:

1. la aceptación explícita `TIMBRE_SANDBOX_ACCEPTANCE=true`, que `test:sandbox` y `sandbox:smoke` definen en línea, de modo que la aceptación vive en la invocación y no en un archivo `.env` donde persistiría sin que nadie lo note; y
2. las credenciales montadas.

Eso significa que un `bun test` simple nunca presenta un documento, ni siquiera en una máquina que mantiene credenciales montadas. Solo un `true` estricto abre la compuerta (`1`, `yes` y similares no) y, cuando el flag está ausente, ni siquiera se leen los archivos de secretos.

La compuerta es además **solo sandbox**: el ambiente está fijo en la fila del proyecto, la credencial del emisor y el endpoint de recepción, así que ninguna configuración puede apuntarla a producción. Cuando falta cualquiera de las dos condiciones, se omite e indica cuál; nunca imprime un PIN de certificado, una contraseña del IdP ni un token.

Las credenciales se leen de archivos montados en modo solo lectura dentro del contenedor, no de valores de entorno. Colocalas en un directorio (por defecto `./secrets`, se cambia con `TIMBRE_SANDBOX_SECRETS_DIR`) y apuntá las cuatro variables `*_PATH` a sus rutas dentro del contenedor, bajo `/run/secrets/hacienda`:

| Archivo | Variable | Contenido |
| --- | --- | --- |
| `certificate.p12` | `TIMBRE_SANDBOX_CERTIFICATE_PATH` | El certificado PKCS#12 de sandbox del emisor |
| `certificate.pin` | `TIMBRE_SANDBOX_CERTIFICATE_PIN_PATH` | Su PIN |
| `username` | `TIMBRE_SANDBOX_USERNAME_PATH` | Usuario del IdP de Hacienda |
| `password` | `TIMBRE_SANDBOX_PASSWORD_PATH` | Contraseña del IdP de Hacienda |

`TIMBRE_SANDBOX_ISSUER_IDENTIFICATION` y `TIMBRE_SANDBOX_ACTIVITY_CODE` también son obligatorias (ninguna es secreta). Opcionales: `TIMBRE_SANDBOX_ISSUER_IDENTIFICATION_TYPE` (por defecto `02`), `TIMBRE_SANDBOX_ISSUER_NAME`, `TIMBRE_SANDBOX_RECEIVER_IDENTIFICATION` y `_TYPE` (por defecto: autofacturación) y `TIMBRE_SANDBOX_EMAIL`. Ver `.env.example`.

```bash
docker compose run --rm api bun run test:sandbox   # la compuerta, como test
docker compose run --rm api bun run sandbox:smoke  # la misma corrida, con salida para operación
```

La corrida registra evidencia (clave, consecutivo, marcas de tiempo, hashes SHA-256 de los artefactos, una verificación XAdES independiente del XML firmado almacenado y un extracto redactado de la respuesta de Hacienda), y la factura, sus artefactos y su registro de eventos quedan en la base de datos para inspección.

Para correr la compuerta desde un `bun test` directo (en lugar de los scripts de arriba), pasá el flag explícitamente: `docker compose run --rm -e TIMBRE_SANDBOX_ACCEPTANCE=true api bun test src/e2e/hacienda-sandbox.test.ts`.

Antes de desplegar una compilación a producción, pasale esta compuerta. Una suite local en verde es necesaria pero no suficiente: el fixture de aceptación debe haber sido aceptado por el sandbox de Hacienda desde esa misma compilación.
