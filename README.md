# Timbre

Motor de facturación electrónica para Costa Rica (Factura Electrónica v4.4 de Hacienda), expuesto como API HTTP. Recibís un JSON con la venta; el motor deriva los impuestos desde el catálogo CAByS, valida contra el XSD oficial, numera, firma (XAdES), envía a Hacienda, sigue el documento hasta su veredicto y notifica por webhook firmado.

[AGPL-3.0](LICENSE) · Bun · Hono · PostgreSQL (Drizzle) · BullMQ/Redis

Este repositorio es solo el **motor fiscal**: no tiene usuarios humanos, sesiones ni cobro. Autentica proyectos con API keys. La capa de usuarios y organizaciones (Timbre Cloud) es un producto aparte que consume esta API.

## Inicio rápido

Requisito: Docker con Docker Compose.

```bash
cp .env.example .env
docker compose up --build
```

- API: <http://127.0.0.1:3000> · docs interactivas: `/docs` · spec: `/openapi.json`
- El seed local crea un proyecto, una API key y un emisor **de desarrollo** (valores públicos, solo para tu máquina; ver `.env.example`).

Cargá el catálogo CAByS de prueba y cotizá una venta:

```bash
docker compose run --rm api bun run cabys:ingest \
  test/fixtures/cabys/snapshot-2026-01-01.jsonl --effective-from 2026-01-01 --activate

curl -s http://127.0.0.1:3000/core/v1/quotes \
  -H "Authorization: Bearer timbre-local-development-key" \
  -H "Content-Type: application/json" \
  -d '{
    "issuerId": "22222222-2222-4222-8222-222222222222",
    "issueDate": "2026-07-22",
    "lines": [{
      "lineNumber": 1, "cabys": "2312000000300", "detail": "Harina de arroz, saco de 25 kg",
      "quantity": "2.000", "unitOfMeasure": "Unid", "unitPrice": "5000.00000"
    }]
  }'
```

La respuesta trae las líneas calculadas, el `ResumenFactura` completo y la procedencia de cada tarifa derivada. Para emitir de verdad (certificado, credenciales, `POST /core/v1/invoices`, webhooks, descarga del XML firmado) seguí el [recorrido completo del manual](docs/manual.md#recorrido-tu-primera-factura).

## Cómo funciona

```
cliente ──▶ api (Hono) ──▶ PostgreSQL     valida, calcula, numera, congela, encola; responde sin esperar a Hacienda
                │
                └────────▶ Redis/BullMQ ──▶ worker ──▶ Hacienda
                                              │         generar XML → firmar → enviar → sondear → veredicto
                                              └──▶ outbox de webhooks (firmados) ──▶ tu servidor
```

- **El servidor decide los valores fiscales.** Una línea lleva solo lo que el servidor no puede saber (CAByS, cantidad, precio, descuentos). Tarifa, base imponible y totales se derivan.
- **Una factura numerada es inmutable.** Triggers de base de datos, no convención de código, rechazan cambios al snapshot congelado.
- **Un rechazo no es un error.** `rechazado` es el veredicto de Hacienda sobre un envío válido: estado terminal, sin reintentos.
- **Aislamiento por inquilino** con filas protegidas por RLS en PostgreSQL ([diseño](docs/architecture/tenancy.md)).

Dos procesos, un mismo código: `src/server.ts` (API) y `src/worker.ts` (máquina de estados fiscal y entrega de webhooks).

## Estructura

```
services/core/
  src/fiscal/      dominio FE v4.4: esquemas, calculadora, numeración, generador XML, firma XAdES
  src/hacienda/    clientes de Hacienda: autenticación, recepción, padrón, CAByS, exoneraciones
  src/invoices/    ciclo de vida y máquina de estados
  src/webhooks/    outbox firmado y entrega
  src/cabys/       catálogo CAByS versionado y detección de deriva
  src/representation/  PDF de los documentos aceptados
  src/e2e/         compuerta de aceptación contra el sandbox de Hacienda
  drizzle/         migraciones (generadas, nunca a mano)
  resources/       XSD oficiales y fuentes, verificados por SHA-256
docs/              manual, referencias fiscales, arquitectura
```

## Comandos habituales

Todo corre en contenedores; desde la raíz del repositorio:

| Comando | Qué hace |
| --- | --- |
| `docker compose run --rm api bun run typecheck` | Verificación de tipos |
| `docker compose run --rm api bun test` | Tests unitarios (los de integración requieren `RUN_DATABASE_INTEGRATION_TESTS=true` y **vacían tablas**) |
| `docker compose run --rm api bun run db:generate` | Genera la migración tras cambiar `src/db/schema.ts` |
| `docker compose run --rm api bun run fiscal:verify-artifacts` | Verifica los XSD y fuentes contra su manifiesto |
| `docker compose run --rm api bun run docs:api` | Regenera `docs/api/` (OpenAPI y referencia) tras cambiar rutas o esquemas |
| `docker compose logs --follow api worker` | Sigue los logs |
| `docker compose down -v` | Detiene todo y **borra** los datos locales |

El detalle (migraciones, llaves y rotación, métricas, pruebas de carga, compuerta del sandbox) está en la [documentación del motor](docs/index.md).

## Documentación

Toda la documentación está en español, salvo el código, sus comentarios, los snippets y los identificadores, que están en inglés.

| Documento | Contenido |
| --- | --- |
| [Manual](docs/manual.md) | Modelo, recorrido de la primera factura, webhooks, artefactos, referencia de errores, limitaciones |
| [Documentación del motor](docs/index.md) | Autoalojar, configuración, operación, llaves y KMS, métricas, carga, sandbox |
| [Inquilinato](docs/architecture/tenancy.md) | Un motor, dos despliegues: autoalojado y alojado |
| [Matriz de conformidad FE v4.4](docs/fiscal/fe-v4.4-conformance-matrix.md) | Cada campo del XSD y cómo lo trata Timbre |
| [Manifiesto de fuentes](docs/fiscal/hacienda-v4.4-source-manifest.md) | Artefactos oficiales incluidos, con checksums |
| [APIs públicas de Hacienda](docs/fiscal/hacienda-public-apis.md) | Endpoints sin credenciales, con respuestas verificadas |
| [MH-DGT-RES-0027-2024](docs/fiscal/mh-dgt-res-0027-2024.md) | Qué exige la resolución de la representación impresa y cómo lo aplica el motor |

## Estado

Emite en producción. Lo que aún no está implementado (envío del documento por correo al receptor, líneas de surtido, emisores de zona franca) está en [Limitaciones actuales](docs/manual.md#limitaciones-actuales).

## Contribuir

Leé [CONTRIBUTING.md](CONTRIBUTING.md) (entorno, Conventional Commits, DCO, revisión de cambios fiscales). Las vulnerabilidades van por [SECURITY.md](SECURITY.md), nunca en un issue público. Rige el [Código de Conducta](CODE_OF_CONDUCT.md).

## Licencia

[AGPL-3.0-only](LICENSE).

Los XSD de `services/core/resources/hacienda/` son artefactos oficiales de Hacienda y las fuentes IBM Plex de `services/core/resources/fonts/` van bajo SIL OFL 1.1 (`LICENSE.txt` junto a ellas); ambos conservan sus propias condiciones.
