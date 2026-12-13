import { describe, expect, test } from "bun:test"
import { sql } from "drizzle-orm"
import { createDatabase } from "./client"
import { withTenant } from "./tenant-scope"

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" ? describe : describe.skip

describeDatabase("withTenant", () => {
  test("sets app.account_id for the duration of the transaction only", async () => {
    const databaseUrl = process.env.DATABASE_URL
    if (!databaseUrl) {
      throw new Error(
        "DATABASE_URL is required and existing migrations must be applied before running database integration tests"
      )
    }
    const { db, close } = createDatabase(databaseUrl)
    try {
      const accountId = "11111111-1111-1111-1111-111111111111"

      const seen = await withTenant(db, accountId, async (tx) => {
        const [row] = await tx.execute(
          sql`select current_setting('app.account_id', true) as value`
        )
        return (row as { value: string }).value
      })
      expect(seen).toBe(accountId)

      /*
       * Not `null`: Postgres creates a session-level placeholder for a
       * custom-namespace GUC the first time it's set, and a transaction-local
       * `set_config` reverts to that placeholder's default -- the empty
       * string -- on commit, never back to "undefined". Verified directly
       * against Postgres 18 via psql before writing this assertion. An empty
       * string still fails every `::uuid` cast an RLS policy performs on it,
       * so isolation holds either way; this only pins the actual value.
       */
      const [afterRow] = await db.execute(
        sql`select current_setting('app.account_id', true) as value`
      )
      expect((afterRow as { value: string | null }).value).toBe("")
    } finally {
      await close()
    }
  })
})
