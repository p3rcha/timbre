/**
 * Apply pending migrations.
 *
 * A script rather than `drizzle-kit migrate` directly, so the production
 * image never needs drizzle-kit (or TypeScript) installed at runtime -- only
 * drizzle-orm and postgres, both already runtime dependencies. Also reports
 * the destination before applying anything: silently migrating the wrong
 * database is a bad afternoon.
 */
import { drizzle } from "drizzle-orm/postgres-js"
import { migrate } from "drizzle-orm/postgres-js/migrator"
import postgres from "postgres"

const databaseUrl = process.argv[2] ?? process.env.DATABASE_URL

if (!databaseUrl) {
  console.error("Usage: bun run scripts/migrate.ts [database-url]")
  console.error("DATABASE_URL must be set when no argument is given.")
  process.exit(1)
}

/** Never print the password that is inside the URL. */
function describe(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.host}${parsed.pathname}`
  } catch {
    return "an unparseable database url"
  }
}

console.info(`Applying migrations to ${describe(databaseUrl)}`)

/*
 * `max: 1` because migrations run in sequence and a pool would let two
 * connections race for the same advisory lock. `onnotice` swallows Postgres
 * NOTICEs ("schema drizzle already exists, skipping" on every run), which
 * say nothing and are noisy enough to hide a real warning.
 */
const client = postgres(databaseUrl, { max: 1, onnotice: () => {} })

try {
  await migrate(drizzle(client), { migrationsFolder: "./drizzle" })
  console.info("Migrations applied.")
} finally {
  await client.end()
}
