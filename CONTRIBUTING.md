# Cómo contribuir a Timbre

Gracias por querer mejorar Timbre. Este motor firma y envía documentos fiscales reales a Hacienda, así que un error aquí le cuesta dinero a alguien más. Por eso las reglas de esta guía son más estrictas que en un proyecto común, y cada una existe por una razón concreta.

Al participar aceptás el [Código de Conducta](CODE_OF_CONDUCT.md). Si encontraste una vulnerabilidad, **no abras un issue**: seguí [SECURITY.md](SECURITY.md).

## Idioma

| Qué | Idioma |
| --- | --- |
| Código: identificadores, comentarios, logs, mensajes de error, nombres de tests | **Inglés** |
| Mensajes de commit, títulos y descripciones de PR | **Inglés** |
| Toda la documentación (`.md`): README, manual, referencias fiscales, esta guía, plantillas | **Español** |
| Snippets de código dentro de la documentación (comandos, JSON, identificadores, campos y códigos de error) | Tal cual están en el código, **sin traducir** |
| Vocabulario fiscal que exige el XSD de Hacienda (`clave`, `numeroConsecutivo`, `Receptor`, …) | Se queda en español, tal cual |

Los issues y las discusiones pueden escribirse en español o en inglés.

## Preparar el entorno

El único requisito en tu máquina es Docker con Docker Compose. Corré todo desde la raíz del repositorio.

```bash
cp .env.example .env
docker compose up --build
```

La API queda en <http://127.0.0.1:3000>, con documentación interactiva en `/docs`. Los valores de `.env.example` son solo para desarrollo local: nunca los uses fuera de tu máquina.

Verificá tu cambio dentro de las imágenes, no en tu entorno:

```bash
docker compose run --rm api bun run typecheck
docker compose run --rm api bun test
```

Los tests de integración (los `*.integration.test.ts`) usan PostgreSQL y Redis reales y están desactivados salvo que definas `RUN_DATABASE_INTEGRATION_TESTS=true`. **Vacían las tablas que usan**: corrélos solo contra una base desechable, nunca contra datos que te importen. El resto de comandos (migraciones, sandbox de Hacienda, pruebas de carga) está en la [documentación de operación](docs/index.md).

Si cambiás `services/core/src/db/schema.ts`, generá la migración con `bun run db:generate` y commiteala junto al cambio. Las migraciones se generan, nunca se escriben a mano.

## Antes de escribir código

1. **Abrí un issue primero** si el cambio es grande, toca el modelo de datos o cambia el contrato de la API. Un PR grande que nadie esperaba suele tardar más en revisarse que en escribirse.
2. Los cambios chicos y claros (un typo, un test faltante, un bug evidente) pueden ir directo a PR.
3. Buscá si ya existe un issue o PR sobre lo mismo.

## Reglas del código

- **TypeScript estricto.** `bun run typecheck` debe pasar sin errores.
- **Cada módulo lleva un docblock** que diga de qué falla se cuida, no que repita su nombre. Leé dos o tres archivos existentes antes de escribir uno nuevo.
- **Todo cambio de comportamiento trae un test.** Los tests viven junto a lo que prueban: `foo.ts` y `foo.test.ts`.
- **Nunca commitees secretos**: certificados, PIN, contraseñas del IdP, tokens ni llaves privadas. `secrets/`, `*.p12` y `.env` ya están en `.gitignore`; el único `.p12` versionado es un certificado de prueba autofirmado (ver `services/core/test/fixtures/certificates/README.md`).
- **Los artefactos oficiales de Hacienda no se editan.** Los archivos de `services/core/resources/` se verifican byte a byte con `bun run fiscal:verify-artifacts`. Si Hacienda publica una versión nueva, se actualiza el manifiesto junto con los archivos.
- **No copies código de origen incierto.** Si una implementación de la comunidad tiene otra licencia (por ejemplo AGPL en otro proyecto), se consulta como referencia, pero no se copia ni se adapta aquí sin que su licencia lo permita de forma explícita.
- **La referencia de la API se genera, no se escribe.** `docs/api/` sale de los esquemas que validan las solicitudes; si cambiás una ruta o un esquema, corré `docker compose run --rm api bun run docs:api` y commiteá el resultado. Un test falla si queda desactualizada.
- **La API devuelve códigos, no prosa.** Un error es `{ error, message }`: `error` es una clave estable en `snake_case` y `message` es inglés para quien desarrolla. Nada de eso se le muestra a una persona final.

### Cambios fiscales

Un cambio que toque el cálculo de impuestos, la numeración, el XML, la firma o el ciclo de vida con Hacienda se revisa con más cuidado, y el PR debe responder tres preguntas:

- ¿Qué parte de la normativa o del esquema de Hacienda respalda el cambio? Citá la fuente (resolución, versión del XSD, campo).
- ¿Qué pasa con un documento que ya está en vuelo o ya fue aceptado?
- ¿Qué test falla si alguien deshace el cambio por error?

Un número consecutivo duplicado o un hueco en la secuencia es un problema que la autoridad tributaria resuelve contra el contribuyente. Ante la duda, pregunta antes de implementar.

## Commits

Usamos [Conventional Commits](https://www.conventionalcommits.org/es/v1.0.0/), en inglés y en imperativo:

```
<tipo>(<ámbito>): <resumen corto en minúsculas, sin punto final>

<cuerpo opcional: el porqué, no el qué>

Signed-off-by: Nombre Apellido <correo@ejemplo.com>
```

**Tipos permitidos:**

| Tipo | Cuándo |
| --- | --- |
| `feat` | Capacidad nueva para quien usa el motor |
| `fix` | Corrige un comportamiento incorrecto |
| `perf` | Mejora de rendimiento sin cambio de comportamiento |
| `refactor` | Reestructura sin cambiar comportamiento |
| `test` | Solo tests |
| `docs` | Solo documentación |
| `build` | Dockerfiles, dependencias, scripts de build |
| `ci` | Workflows de GitHub Actions |
| `chore` | Mantenimiento que no encaja en lo anterior |
| `ops` | Despliegue y operación (backups, límites de recursos) |
| `revert` | Revierte un commit anterior |

**Ámbitos habituales:** `fiscal`, `hacienda`, `invoices`, `issuers`, `webhooks`, `cabys`, `representation`, `api-keys`, `db`, `queue`, `kms`, `deps`.

Un cambio incompatible con la API se marca con `!` (`feat(invoices)!: ...`) y lleva un pie `BREAKING CHANGE:` que explique cómo migrar.

Buenos ejemplos:

```
feat(webhooks): resend a failed delivery
fix(hacienda): abort the token request on the timer that answers the caller
docs(contributing): explain the fiscal review checklist
```

### Firma de origen (DCO)

Todo commit lleva `Signed-off-by`. Se agrega con `git commit -s`. Con esa línea certificás el [Developer Certificate of Origin](https://developercertificate.org/): que escribiste el cambio o tenés derecho a enviarlo bajo la licencia del proyecto (AGPL-3.0). El CI rechaza un PR con commits sin firmar.

## Pull requests

1. Hacé un fork y creá una rama desde `main`: `feat/webhook-resend`, `fix/token-timeout`.
2. Mantené el PR **chico y con un solo propósito**. Dos ideas distintas son dos PRs.
3. El **título del PR sigue el formato de commit** (`tipo(ámbito): resumen`): los PRs se integran con *squash* y ese título se vuelve el mensaje del commit en `main`. El CI lo valida.
4. Completá la plantilla del PR. Los PRs de la comunidad se integran solo con CI en verde y una aprobación de quien mantiene el proyecto.
5. Respondé a la revisión con commits nuevos en lugar de reescribir la historia mientras se revisa; el *squash* final limpia el resultado.

## Reportar un bug o proponer una mejora

Usá las plantillas de [Issues](https://github.com/p3rcha/timbre/issues/new/choose). Un buen reporte de bug incluye la versión o el commit, los pasos para reproducirlo y qué esperabas que pasara. **Nunca pegues** certificados, claves de API, PIN ni credenciales de Hacienda; para un payload real, anonimizá cédulas y nombres.

## Licencia de tus contribuciones

Al enviar un cambio aceptás que se distribuya bajo la [AGPL-3.0](LICENSE) del proyecto, igual que el resto del código.
