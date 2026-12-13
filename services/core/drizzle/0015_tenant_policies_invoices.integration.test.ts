import { describe, expect, test } from "bun:test"
import postgres from "postgres"

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" ? describe : describe.skip

describeDatabase("0015 tenant policies", () => {
  test("policies exist on projects and electronic_invoices", async () => {
    const databaseUrl = process.env.DATABASE_URL
    if (!databaseUrl) {
      throw new Error(
        "DATABASE_URL is required and existing migrations must be applied before running database integration tests"
      )
    }
    const sqlClient = postgres(databaseUrl, { prepare: false })
    try {
      const rows = await sqlClient`
        select tablename, policyname from pg_policies
        where tablename in ('projects', 'electronic_invoices')
        order by tablename
      `
      expect(rows.map((r) => r.tablename)).toEqual([
        "electronic_invoices",
        "projects",
      ])
    } finally {
      await sqlClient.end()
    }
  })
})
