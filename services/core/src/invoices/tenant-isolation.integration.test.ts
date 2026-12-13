import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { eq, inArray } from "drizzle-orm"
import { createDatabase } from "../db/client"
import { withTenant } from "../db/tenant-scope"
import { accounts, electronicInvoices, issuerProfiles, projects } from "../db/schema"

/**
 * The test that actually proves isolation: Tasks 1-3 proved the withTenant
 * mechanism runs, not that it blocks a cross-tenant read. This asserts
 * against the real Postgres RLS policies, under the real
 * `timbre_app` NOBYPASSRLS role.
 *
 * `APP_DATABASE_URL` is not set in every environment this suite runs in --
 * the role is a manual, per-environment setup step, deliberately kept
 * out of the migration chain. Skips cleanly rather than failing CI on a
 * machine without the secret. Also respects `RUN_DATABASE_INTEGRATION_TESTS`
 * like every other database-integration suite in this repo, so a bare `bun
 * test` (no database configured at all) never tries to connect.
 */
const appUrl = process.env.APP_DATABASE_URL
const shouldRun =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && Boolean(appUrl)

const accountA = "dddddddd-0000-4000-8000-0000000000a1"
const accountB = "dddddddd-0000-4000-8000-0000000000b1"
const projectA = "dddddddd-0000-4000-8000-0000000000a2"
const projectB = "dddddddd-0000-4000-8000-0000000000b2"
const issuerA = "dddddddd-0000-4000-8000-0000000000a3"
const issuerB = "dddddddd-0000-4000-8000-0000000000b3"

describe.skipIf(!shouldRun)("cross-tenant isolation via timbre_app role", () => {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) {
    throw new Error(
      "DATABASE_URL is required and existing migrations must be applied before running database integration tests"
    )
  }
  const bypass = createDatabase(databaseUrl)

  /*
   * A `beforeAll`, not fixture setup inlined into the first test: every test
   * below must be independently correct under `-t` filtering, which skips
   * whichever tests don't match and would otherwise skip this setup too.
   */
  beforeAll(async () => {
    await bypass.db
      .delete(electronicInvoices)
      .where(inArray(electronicInvoices.projectId, [projectA, projectB]))
    await bypass.db
      .delete(issuerProfiles)
      .where(inArray(issuerProfiles.id, [issuerA, issuerB]))
    await bypass.db.delete(projects).where(inArray(projects.id, [projectA, projectB]))
    await bypass.db.delete(accounts).where(inArray(accounts.id, [accountA, accountB]))

    await bypass.db
      .insert(accounts)
      .values([{ id: accountA, name: "Tenant A" }, { id: accountB, name: "Tenant B" }])
    await bypass.db.insert(projects).values([
      {
        id: projectA,
        accountId: accountA,
        name: "A's project",
        webhookUrl: "https://example.test/webhook",
        environment: "sandbox",
        rateLimit: 10,
      },
      {
        id: projectB,
        accountId: accountB,
        name: "B's project",
        webhookUrl: "https://example.test/webhook",
        environment: "sandbox",
        rateLimit: 10,
      },
    ])
    await bypass.db.insert(issuerProfiles).values([
      {
        id: issuerA,
        accountId: accountA,
        identification: "3101888888",
        tradeName: "Tenant A Issuer",
        certificateP12: new TextEncoder().encode("not-a-real-cert"),
        certificatePassword: "not-a-real-password",
        active: true,
      },
      {
        id: issuerB,
        accountId: accountB,
        identification: "3101999999",
        tradeName: "Tenant B Issuer",
        certificateP12: new TextEncoder().encode("not-a-real-cert"),
        certificatePassword: "not-a-real-password",
        active: true,
      },
    ])
  })

  afterAll(() => bypass.close())

  test("account A cannot read account B's electronic_invoices row", async () => {
    const scoped = createDatabase(appUrl!)

    try {
      /*
       * `issuerId: issuerA` on a row whose `projectId` is B's is deliberate:
       * both policies join through `projects.account_id` by design, never through `issuer_profiles.account_id`. A policy wrongly written against the issuer's
       * account would call this row A's and let account A read it. Giving the
       * issuer and the project DIFFERENT owning accounts is what makes a
       * wrong-join policy diverge from a correct one here -- with both on the
       * same account, a wrong-join policy would have produced the exact same
       * pass/fail result as the correct one, and this test would not have
       * caught it.
       */
      const [invoiceB] = await bypass.db
        .insert(electronicInvoices)
        .values({
          projectId: projectB,
          issuerId: issuerA,
          environment: "sandbox",
          documentType: "FE",
          branchCode: "001",
          terminalCode: "00001",
        })
        .returning()

      if (!invoiceB) {
        throw new Error("fixture insert returned no row")
      }

      const rowsSeenAsA = await withTenant(scoped.db, accountA, (tx) =>
        tx.select().from(electronicInvoices).where(eq(electronicInvoices.id, invoiceB.id))
      )
      expect(rowsSeenAsA).toEqual([])

      const rowsSeenAsB = await withTenant(scoped.db, accountB, (tx) =>
        tx.select().from(electronicInvoices).where(eq(electronicInvoices.id, invoiceB.id))
      )
      expect(rowsSeenAsB).toHaveLength(1)
    } finally {
      await scoped.close()
    }
  })

  /**
   * A `limit(1)` against a table that merely HAPPENS to be empty (a fresh
   * scratch database, or this suite run in isolation) would pass this
   * assertion with RLS not doing anything at all. Asserting against a
   * SPECIFIC row known to exist -- inserted via the bypass connection right
   * before the scoped read -- is the only way this test can fail when it
   * should.
   */
  test("an unset app.account_id returns no rows, not an error, even when a row exists", async () => {
    const scoped = createDatabase(appUrl!)
    try {
      const [invoice] = await bypass.db
        .insert(electronicInvoices)
        .values({
          projectId: projectB,
          issuerId: issuerB,
          environment: "sandbox",
          documentType: "FE",
          branchCode: "001",
          terminalCode: "00002",
        })
        .returning()
      if (!invoice) {
        throw new Error("fixture insert returned no row")
      }

      const rows = await scoped.db
        .select()
        .from(electronicInvoices)
        .where(eq(electronicInvoices.id, invoice.id))
      expect(rows).toEqual([])
    } finally {
      await scoped.close()
    }
  })

  /**
   * `current_setting('app.account_id', true)` is `NULL` only on a backend
   * that has NEVER run `set_config` for that GUC -- once any transaction on
   * a physical backend has scoped a tenant, the value left behind after
   * COMMIT is `""` (Postgres's placeholder default for a custom-namespace
   * GUC, not `NULL` -- see `tenant-scope.integration.test.ts`), and `""::uuid`
   * raises `invalid input syntax for type uuid`, not "no rows". A pooled
   * connection is reused across requests, so an unscoped query issued right
   * after a scoped one on the same backend would 500 instead of returning
   * empty. `max: 1` forces this test onto exactly one physical connection so
   * the reuse is deterministic rather than assumed.
   */
  test("an unset app.account_id on a backend that has already run withTenant returns no rows, not an error", async () => {
    const scoped = createDatabase(appUrl!, { max: 1 })
    try {
      await withTenant(scoped.db, accountB, async (tx) => {
        await tx.select().from(electronicInvoices).limit(1)
      })

      const rows = await scoped.db.select().from(electronicInvoices).limit(1)
      expect(rows).toEqual([])
    } finally {
      await scoped.close()
    }
  })
})
