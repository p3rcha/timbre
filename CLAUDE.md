# CLAUDE.md

Guía para agentes de código que trabajan en este repositorio. Es el mismo
conjunto de reglas que [CONTRIBUTING.md](./CONTRIBUTING.md); si alguna vez
difieren, corregí ambos.

## Qué es

Timbre es el **motor fiscal**: una API HTTP más un worker que convierte una
venta en JSON en una Factura Electrónica v4.4 de Costa Rica: derivada,
validada, numerada, firmada con XAdES, enviada a Hacienda, seguida hasta el
veredicto y reportada por webhook firmado. Es software libre bajo
**AGPL-3.0-only** (ver [LICENSE](./LICENSE)).

No sabe nada de usuarios humanos, organizaciones, sesiones ni facturación.
Autentica **proyectos** por API key. Un producto separado y privado (Timbre
Cloud) va por delante; nada de este repositorio puede asumir que ese producto
existe, nombrar sus internos ni depender de él.

## Idioma

- **Inglés para todo el código y su historial**: identificadores, comentarios,
  docblocks, líneas de log, mensajes de error, nombres de tests, mensajes de
  commit, títulos y descripciones de PR, nombres de migraciones.
- **Español para toda la documentación (`.md`)**: README, manual, referencias
  fiscales, guías, plantillas de issues y PRs.
- **Los snippets dentro de la documentación no se traducen**: comandos, JSON,
  identificadores, campos y códigos de error van tal cual están en el código.
- **El vocabulario fiscal queda en español** exactamente como lo escribe el
  XSD de Hacienda (`clave`, `NumeroConsecutivo`, `Receptor`, `ResumenFactura`).
- Los docs se escriben para **desarrolladores**: comandos, formas de request,
  invariantes, razones. Sin tono de marketing ni resúmenes ejecutivos.
- La API devuelve códigos, no prosa: `{ error, message }`, donde `error` es una
  clave `snake_case` estable y `message` está en inglés para un desarrollador.
  Nunca localices `message`.

## Comandos

Docker con Compose es el único requisito del host; ejecutá desde la raíz del
repositorio. Las dependencias viven en la imagen, así que reconstruí después de
tocar `package.json` o `bun.lock`.

```sh
cp .env.example .env
docker compose up --build                            # api, worker, postgres, redis, migrate, seed
docker compose run --rm api bun run typecheck
docker compose run --rm api bun test                 # nivel unitario; los de integración se saltan solos
docker compose run --rm api bun run db:generate      # migración tras editar src/db/schema.ts
docker compose run --rm api bun run fiscal:verify-artifacts
docker compose run --rm api bun run docs:api         # regenera docs/api/ tras cambiar rutas o esquemas
```

Los tests de integración (`*.integration.test.ts`) necesitan PostgreSQL y Redis
reales y `RUN_DATABASE_INTEGRATION_TESTS=true`. **Truncan las tablas que
usan.** Nunca los apuntes a datos que importen y nunca los corras mientras hay
una corrida de carga en curso (ver `docs/pruebas-de-carga.md`). La compuerta del
sandbox de Hacienda (`test:sandbox`, `sandbox:smoke`) es opt-in y envía
documentos reales al sandbox; no la corras salvo que te lo pidan y tengas
credenciales.

CI (`.github/workflows/ci.yml`) corre migraciones, `typecheck` y `bun test`
contra contenedores de servicio. Un workflow
aparte (`commits.yml`) hace cumplir las reglas de título de PR y DCO de abajo.

## Arquitectura

Un solo paquete, `services/core/`, con dos entrypoints sobre el mismo código:
`src/server.ts` (API, nunca espera a Hacienda) y `src/worker.ts` (máquina de
estados fiscal sobre BullMQ más el drenado del outbox de webhooks). La
composición ocurre en los entrypoints; las rutas solo conocen dependencias
inyectadas y zod, los servicios conocen una interfaz de repositorio y los
stores la implementan.

Invariantes que deben sobrevivir a todo cambio:

- **El servidor es dueño de los valores fiscales.** El cliente envía código
  CAByS, cantidad, precio unitario y descuentos. Tarifa, base y totales se
  derivan con procedencia y la versión del catálogo queda fijada en la
  factura. Nunca aceptes un impuesto calculado por el cliente.
- **La numeración no tiene huecos y es única.** La asignación toma
  `SELECT ... FOR UPDATE` sobre el contador y una restricción de unicidad en la
  base la respalda. Un `NumeroConsecutivo` duplicado o faltante se resuelve
  contra el contribuyente.
- **Una factura numerada es inmutable.** Triggers de base de datos rechazan
  cambios al snapshot congelado; el log de eventos es append-only. No rodees un
  trigger para arreglar datos.
- **`rechazado` es un veredicto, no un error.** Es terminal y nunca se
  reintenta.
- **El aislamiento por inquilino** se aplica en el código y con row-level
  security de PostgreSQL (`docs/architecture/tenancy.md`). Toda consulta está
  acotada al proyecto.
- **Los secretos se cifran en reposo** (cifrado de sobre, `TIMBRE_MASTER_KEY` o
  Vault transit) y son de solo escritura por la API. Nunca aparecen en logs,
  errores, respuestas, fixtures ni commits.
- `src/config.ts` parsea cada variable de entorno una sola vez, al arrancar,
  con zod. Un valor inválido detiene el proceso nombrando la variable.
- Toda ruta está en el documento OpenAPI o no se publica; los rate limits y la
  autenticación se cablean de forma central, no por ruta.

## Convenciones que muerden

- Solo `bun`, nunca `npm`/`npx`. Formato estilo Prettier como los archivos
  existentes: sin punto y coma, comillas dobles, 2 espacios. Archivos en
  `kebab-case.ts`, exports con nombre, palabras completas (`context`, no `c`).
  Los tests viven junto a su sujeto; `*.integration.test.ts` para el nivel con
  base de datos real.
- **Todo módulo lleva docblock** que diga la falla que previene, no que repita
  su nombre. Leé dos archivos existentes antes de escribir uno.
- Las migraciones de `services/core/drizzle/` las genera `drizzle-kit` y se
  commitean con su snapshot; nunca escribas a mano ni edites una ya aplicada.
- `services/core/resources/` está vendorizado y se verifica byte a byte por
  SHA-256 (`manifest.json`). Nunca lo edites, reformatees ni dejes que la
  normalización de saltos de línea lo toque (ver `.gitattributes`). Una nueva
  versión de Hacienda significa archivos nuevos más una actualización del
  manifiesto.
- Dinero y tarifas son strings decimales vía `decimal.js`; nunca `number`.
- No copies código de implementaciones con licencia incompatible con AGPL-3.0
  o con licencia desconocida.

## Commits y pull requests

- **Conventional Commits**, en inglés, imperativo, resumen en minúscula, sin
  punto final, 100 caracteres o menos: `type(scope): summary`. Tipos: `feat`,
  `fix`, `perf`, `refactor`, `test`, `docs`, `build`, `ci`, `chore`, `ops`,
  `revert`. Cambio incompatible de la API: `!` más un footer
  `BREAKING CHANGE:`.
- **Todo commit lleva sign-off** (`git commit -s`, DCO). CI rechaza un PR con un
  commit sin firmar.
- **Los commits son solo de quien los escribe.** No agregues trailers
  `Co-Authored-By` ni atribución a herramientas o agentes en commits, PRs ni
  documentos.
- Los PRs se hacen squash-merge, así que el **título del PR es el mensaje del
  commit en `main`** y sigue el mismo formato. Completá
  `.github/PULL_REQUEST_TEMPLATE.md`, incluida su sección fiscal cuando el
  cambio toca cálculo, numeración, XML, firma o el ciclo de vida de Hacienda.
- Un propósito por PR. Un cambio de comportamiento llega con un test que falla
  si el cambio se deshace.
- Nunca reescribas el historial de una rama que otra persona revisó; empujá
  commits de seguimiento y dejá que el squash limpie.

## Seguridad y secretos

- Nunca commitees certificados, PINs, credenciales de IdP, tokens ni llaves
  privadas. El único `.p12` versionado es el fixture autofirmado no productivo
  documentado en `services/core/test/fixtures/certificates/README.md`.
- Las vulnerabilidades se reportan en privado (ver [SECURITY.md](./SECURITY.md));
  nunca discutas una sin corregir en un issue, PR o mensaje de commit.
- La entrega de webhooks rechaza direcciones privadas y nunca sigue
  redirecciones. Mantenelo así al tocar `src/webhooks/`.
