---
title: Operación y mantenimiento
description: Inspeccionar el stack, correr tests, migraciones y seed dentro de contenedores.
---

# Operación y mantenimiento

## Operación

Inspeccioná los servicios, seguí los logs de la aplicación o detené el stack:

```bash
docker compose ps
docker compose logs --follow api worker
docker compose down
```

Los volúmenes nombrados de PostgreSQL y Redis persisten tras `docker compose down`. El siguiente comando es destructivo: también borra todos los datos locales de base de datos y de colas guardados en esos volúmenes.

```bash
docker compose down -v
```

## Verificación y mantenimiento solo con contenedores

Corré los tests, la verificación de tipos y el build dentro de la imagen de la API:

```bash
docker compose run --rm api bun test
docker compose run --rm api bun run typecheck
docker compose run --rm api bun run build
```

Corré las migraciones o el seed de desarrollo manualmente dentro de sus contenedores dedicados:

```bash
docker compose run --rm migrate
docker compose run --rm seed
```

Los trabajos de migración y seed ya corren automáticamente durante `docker compose up`. El seed de desarrollo es idempotente y está protegido por `LOCAL_DEVELOPMENT_SEED_ENABLED=true`. Se puede volver a correr sin problema contra una base sembrada antes de que se fijaran las variables `LOCAL_*_ID`: donde ya existe una fila bajo su clave natural (hash de la API key, emisor por cuenta, credencial por emisor y ambiente), el seed adopta esa fila en lugar de insertar una segunda.

Las dependencias se instalan en la imagen al construirla, así que tras cambiar `package.json` o `bun.lock` hay que reconstruir las imágenes o los contenedores fallan al importar por un paquete faltante:

```bash
docker compose build api worker
docker compose up -d --build
```
