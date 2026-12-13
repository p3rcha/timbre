---
title: Autoalojar el motor
description: Levantar el motor con Docker Compose, qué procesos corren y las credenciales de desarrollo local.
---

# Autoalojar el motor

## Procesos

- `api` autentica proyectos, da de alta emisores, deriva el impuesto de cada línea desde el catálogo CAByS, valida y calcula facturas, asigna la numeración fiscal, congela la instantánea y encola el procesamiento. Nunca espera a Hacienda.
- `worker` corre dos ciclos independientes sin exponer un puerto HTTP: la máquina de estados fiscal (generar → firmar → enviar → sondear → veredicto terminal) sobre BullMQ, y el ciclo de entrega de webhooks que drena el outbox.
- `migrate` aplica las migraciones de base de datos antes de que arranquen los procesos de la aplicación.
- `seed` crea el proyecto y el emisor de desarrollo local una vez que terminan las migraciones.

Implementado: el dominio FE v4.4 completo y su calculadora, el servicio del catálogo CAByS, la derivación autoritativa de impuestos (tarifa CAByS + régimen del emisor + exoneración del receptor, con rastro de procedencia y la versión del catálogo fijada en la factura), numeración atómica, generación de XML validado contra XSD, firma XAdES, autenticación, envío y sondeo contra Hacienda, la API del ciclo de vida de la factura, webhooks firmados, descarga de artefactos y la representación PDF imprimible de los documentos aceptados (con la marca del emisor, anunciada por `invoice.representation_ready`).

No implementado: enviar los documentos por correo al receptor (lo entrega quien integra; ver el manual), derivación de tarifas reducidas por actividad e impuestos específicos (ambos diferidos por decisión), emisores `zona_franca` (rechazados, no soportados) y líneas de surtido CAByS (`detalleSurtido`).

## Desarrollo local con Docker

Docker con Docker Compose es el único requisito del host. Corré todos los comandos de esta guía desde la raíz del repositorio.

Levantá el stack de desarrollo completo:

```bash
docker compose up --build
```

La API queda disponible en <http://127.0.0.1:3000>. En el stack de desarrollo, la documentación interactiva está en <http://127.0.0.1:3000/docs> y el documento OpenAPI en <http://127.0.0.1:3000/openapi.json>. Tanto la API como el worker usan recarga en caliente. PostgreSQL y Redis son privados a la red de Compose y no se exponen en puertos del host.

Compose trae valores por defecto seguros para local. Para personalizarlos, copiá la plantilla antes de levantar el stack:

```bash
cp .env.example .env
```

Compose lee el `.env` de la raíz solo para interpolar las expresiones `${VARIABLE}` de `compose.yaml`; no inyecta automáticamente cada entrada de `.env` en los contenedores. El archivo de Compose mapea explícitamente cada valor soportado hacia los servicios que lo usan.

Mantené `DATABASE_URL` sincronizada al cambiar `POSTGRES_USER`, `POSTGRES_PASSWORD` o `POSTGRES_DB`. Codificá con porcentaje (percent-encode) los caracteres reservados de URI en las credenciales incrustadas en `DATABASE_URL`; PostgreSQL sigue recibiendo los valores crudos correspondientes.

### Identidad y credenciales de desarrollo

Los valores por defecto de abajo son públicos y solo para desarrollo. Nunca los uses en producción ni con datos reales de contribuyentes:

- API key: `timbre-local-development-key`
- ID del proyecto: `11111111-1111-4111-8111-111111111111`
- ID del emisor: `22222222-2222-4222-8222-222222222222`

El certificado P12 sembrado, su contraseña y el usuario y la contraseña de Hacienda son deliberadamente falsos. No pueden firmar documentos ni autenticarse con Hacienda. `LOCAL_DEVELOPMENT_SEED_ENABLED=true` existe solo como compuerta explícita de seguridad del seed local; no debe habilitarse como mecanismo de siembra en producción.

Con el stack saludable, esta sonda autenticada dentro del contenedor pide un ID de factura válido pero inexistente e imprime el estado esperado `404`:

```bash
docker compose exec api bun -e 'const response = await fetch("http://127.0.0.1:3000/core/v1/invoices/00000000-0000-4000-8000-000000000000", { headers: { Authorization: "Bearer timbre-local-development-key" } }); console.log(response.status); if (response.status !== 404) process.exit(1)'
```
