# syntax=docker/dockerfile:1
#
# Deliberately does NOT use `bun build` to bundle src/server.ts and
# src/worker.ts. `src/fiscal/v4.4/xml-validator.ts` locates the vendored XSDs
# relative to its own `import.meta.url` three directories up
# (src/fiscal/v4.4/ -> services/core/); a bundle collapses that file into a
# single dist/*.js sitting one directory down (services/core/dist/), which
# would make that path resolution walk three levels *above* the app entirely.
# Running from source with `bun src/server.ts` keeps the module graph -- and
# therefore that relative path -- exactly as it is in development.
FROM oven/bun:1.3.10-alpine AS base
WORKDIR /app

# `--nonet` is already enforced inside xml-validator.ts; installing xmllint
# with no cache index left behind keeps the final image from also carrying an
# apk package database an attacker with code execution could use to fetch
# and install anything else.
RUN apk add --no-cache libxml2-utils

FROM base AS deps
COPY package.json bun.lock ./
# --production excludes drizzle-kit, typescript and @types/* -- none of
# which the running process (or scripts/migrate.ts) needs -- so they never
# reach the image that's actually exposed to the network.
RUN bun install --frozen-lockfile --production

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun package.json ./
COPY --chown=bun:bun src ./src
COPY --chown=bun:bun drizzle ./drizzle
COPY --chown=bun:bun drizzle.config.ts ./
COPY --chown=bun:bun scripts/migrate.ts ./scripts/migrate.ts
# Vendored Hacienda XSDs and PDF-rendering fonts, both read at runtime.
COPY --chown=bun:bun resources ./resources

# oven/bun images ship an unprivileged `bun` user (uid/gid 1000) for exactly
# this; nothing in this image needs to write anywhere but the artifact
# archive volume, and even the resources/drizzle/src trees are read-only from
# the app's own perspective.
USER bun

EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=5s --retries=5 --start-period=10s \
  CMD bun -e "const r = await fetch('http://127.0.0.1:3000/health'); if (!r.ok) process.exit(1)"

# The API runs this default. The worker runs `bun src/worker.ts`, and a
# one-off migration runs `bun scripts/migrate.ts`, each as its own container
# command.
CMD ["bun", "src/server.ts"]
