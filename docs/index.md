---
title: El motor de Timbre
description: Qué es el motor fiscal de código abierto, cómo se despliega y dónde está cada parte de la documentación.
---

# El motor de Timbre

El motor convierte una venta en JSON en una Factura Electrónica v4.4 de Costa Rica: deriva el impuesto desde el catálogo CAByS, valida, numera, firma con XAdES, envía a Hacienda, sigue el documento hasta el veredicto y reporta por webhook firmado. Es software libre bajo AGPL-3.0 y corre con Docker Compose.

El motor autentica **proyectos** por API key. No conoce usuarios, organizaciones ni facturación: quien lo despliega decide quién crea los proyectos (ver [Inquilinato](architecture/tenancy.md)).

## Despliegue

El motor corre en tu infraestructura, con tu base de datos, tus llaves y tus certificados. Empezá por [Autoalojar el motor](autoalojar.md). La API se sirve bajo el prefijo `/core/v1` y su descripción OpenAPI en `/openapi.json`.

## Mapa de la documentación

**Desplegar y operar**

- [Autoalojar el motor](autoalojar.md): procesos, Docker Compose y credenciales de desarrollo.
- [Configuración](configuracion.md): variables de entorno y valores por defecto.
- [Operación y mantenimiento](operacion.md): logs, tests, migraciones y seed.
- [Pasar a producción](produccion.md): lista de verificación antes de emitir contra Hacienda.
- [Compuerta del sandbox](compuerta-sandbox.md): la prueba opt-in contra el sandbox de Hacienda.

**Llaves y seguridad**

- [Gestión de llaves](gestion-de-llaves.md): cifrado de sobre, llave maestra y OpenBao.
- [Rotación de llaves](rotacion-de-llaves.md): rotar sin tiempo de inactividad.
- [Plano de control](plano-de-control.md): cómo se crean cuentas, proyectos y API keys.
- [Inquilinato](architecture/tenancy.md): aislamiento por proyecto y row-level security.

**Integrar**

- [Referencia de la API](referencia-api.md): OpenAPI, un ejemplo en `curl` por endpoint, webhooks, artefactos y convenciones.
- [Catálogo CAByS](catalogo-cabys.md): cargar el catálogo y cotizar sin emitir.
- [Métricas](metricas.md) y [pruebas de carga](pruebas-de-carga.md).
- [Manual del producto](https://github.com/p3rcha/timbre/blob/main/docs/manual.md): el recorrido completo de la primera factura, con ejemplos de `curl`.

**Referencias fiscales**

- [Matriz de conformidad de la FE v4.4](fiscal/fe-v4.4-conformance-matrix.md)
- [APIs públicas de Hacienda](fiscal/hacienda-public-apis.md)
- [Manifiesto de fuentes de la FE v4.4](fiscal/hacienda-v4.4-source-manifest.md)
- [MH-DGT-RES-0027-2024](fiscal/mh-dgt-res-0027-2024.md): qué exige de la representación impresa.

## Contribuir

El código y las reglas de contribución están en el repositorio: [CONTRIBUTING.md](../CONTRIBUTING.md). Las vulnerabilidades se reportan en privado, según [SECURITY.md](../SECURITY.md).
