<!--
El título del PR sigue Conventional Commits, en inglés: tipo(ámbito): resumen
Ejemplo: fix(hacienda): abort the token request on the timer that answers the caller
Los PRs se integran con squash: este título será el commit en `main`.
-->

## Qué cambia y por qué

<!-- El problema que resuelve y la decisión que tomaste. El qué se ve en el diff; aquí va el porqué. -->

Cierra #

## Tipo de cambio

- [ ] `feat`: capacidad nueva
- [ ] `fix`: corrección de un comportamiento incorrecto
- [ ] `refactor` / `perf`: sin cambio de comportamiento
- [ ] `docs` / `test` / `ci` / `build` / `chore`
- [ ] **Cambio incompatible** de la API (título con `!` y pie `BREAKING CHANGE:`)

## Lista de verificación

- [ ] Los commits están firmados (`git commit -s`, DCO) y siguen Conventional Commits
- [ ] `bun run typecheck` y `bun test` pasan
- [ ] Hay tests que fallan si este cambio se deshace
- [ ] Código, comentarios, logs y mensajes de error están en inglés
- [ ] Cada módulo nuevo tiene su docblock (de qué falla se cuida)
- [ ] La documentación afectada está actualizada
- [ ] Si cambié `schema.ts`, incluí la migración generada con `bun run db:generate`
- [ ] No incluyo secretos, certificados reales ni datos de contribuyentes

## Solo si toca lo fiscal (cálculo, numeración, XML, firma, ciclo con Hacienda)

- **Fuente normativa o del esquema que lo respalda:**
- **Qué pasa con un documento ya en vuelo o ya aceptado:**
- **Cómo lo verifiqué** (test, validación XSD, sandbox de Hacienda):
