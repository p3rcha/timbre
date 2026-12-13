import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { createDatabase } from "../db/client";
import {
  accounts,
  electronicInvoices,
  issuerProfiles,
  projects,
  representationRenders,
} from "../db/schema";
import { createOpsStore } from "./store";

/**
 * The render-backlog half of the ops summary, against a real Postgres. The
 * unit tests in `../routes/ops.test.ts` and `./metrics.test.ts` cover the
 * route and the Prometheus renderer with a mocked summary; this suite is the
 * only one that proves the SQL itself -- the join from
 * `representation_renders` (which carries no `project_id` of its own) through
 * `electronic_invoices` to scope by project, and that an absent pending
 * render reports `null`, not `0`.
 *
 * Gated behind RUN_DATABASE_INTEGRATION_TESTS like the other database suites.
 */

const runDatabaseTests =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const describeDatabase = runDatabaseTests ? describe : describe.skip;

const accountId = "ffffffff-3200-4000-8000-000000000001";
const projectId = "ffffffff-3200-4000-8000-0000000000a1";
// A second project, seeded with its own renders, so scoping is proved by a
// row that would fail the count if it leaked rather than merely by its
// absence.
const otherProjectId = "ffffffff-3200-4000-8000-0000000000a2";
const issuerId = "ffffffff-3200-4000-8000-000000000002";
const invoiceStem = "ffffffff-3200-4000-8000-1000";

describeDatabase(
  "ops store: representation render backlog (requires migrations applied)",
  () => {
    // `describe.skip` still EXECUTES this body in bun:test, so everything
    // below -- the missing-URL guard included -- runs on an ungated
    // `bun test src/ops/` too. Returning here keeps that run clean; throwing
    // unconditionally would abort the whole FILE rather than skipping it.
    if (!runDatabaseTests) return;
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error(
        "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
      );
    }
    const database = createDatabase(databaseUrl);
    const db = database.db;
    const store = createOpsStore(db);

    let nextInvoiceIndex = 0;

    async function clean() {
      for (const project of [projectId, otherProjectId]) {
        const rows = await db
          .select({ id: electronicInvoices.id })
          .from(electronicInvoices)
          .where(eq(electronicInvoices.projectId, project));
        const ids = rows.map((row) => row.id);
        if (ids.length === 0) continue;
        await db
          .delete(representationRenders)
          .where(inArray(representationRenders.invoiceId, ids));
        await db
          .delete(electronicInvoices)
          .where(inArray(electronicInvoices.id, ids));
      }
      // Other suites' invoices sometimes get deleted under
      // `session_replication_role = replica`, which disables the trigger
      // that implements the render row's ON DELETE CASCADE and strands
      // orphans. Left alone they would inflate an unrelated project's count
      // if this suite ever queried without scoping -- sweep them so a bug in
      // the scoping WHERE clause can't hide behind "no orphans exist".
      await db.execute(sql`
        delete from representation_renders r
        where not exists (
          select 1 from electronic_invoices i where i.id = r.invoice_id
        )
      `);
    }

    /** A bare invoice: nothing here cares about fiscal state, only about having a row to hang a render off. */
    async function seedInvoice(project: string): Promise<string> {
      const index = nextInvoiceIndex++;
      const id = `${invoiceStem}${String(index).padStart(8, "0")}`;
      await db.insert(electronicInvoices).values({
        id,
        projectId: project,
        issuerId,
        environment: "sandbox",
        documentType: "FE",
        branchCode: "001",
        terminalCode: "00001",
      });
      return id;
    }

    async function seedRender(
      project: string,
      status: "pending" | "failed",
      createdAt?: Date,
    ): Promise<void> {
      const invoiceId = await seedInvoice(project);
      await db.insert(representationRenders).values({
        invoiceId,
        status,
        createdAt,
        updatedAt: createdAt,
      });
    }

    async function seedPendingRenders(
      project: string,
      n: number,
    ): Promise<void> {
      for (let i = 0; i < n; i++) {
        await seedRender(project, "pending");
      }
    }

    async function seedFailedRenders(
      project: string,
      n: number,
    ): Promise<void> {
      for (let i = 0; i < n; i++) {
        await seedRender(project, "failed");
      }
    }

    beforeAll(async () => {
      await clean();
      await db.delete(issuerProfiles).where(eq(issuerProfiles.id, issuerId));
      await db
        .delete(projects)
        .where(inArray(projects.id, [projectId, otherProjectId]));
      await db.delete(accounts).where(eq(accounts.id, accountId));

      await db.insert(accounts).values({ id: accountId, name: "Ops store IT" });
      await db.insert(projects).values([
        {
          id: projectId,
          accountId,
          name: "Ops store project",
          webhookUrl: "https://example.test/legacy",
          environment: "sandbox",
          rateLimit: 1000,
        },
        {
          id: otherProjectId,
          accountId,
          name: "Ops store other project",
          webhookUrl: "https://example.test/legacy",
          environment: "sandbox",
          rateLimit: 1000,
        },
      ]);
      await db.insert(issuerProfiles).values({
        id: issuerId,
        accountId,
        identification: "3101123457",
        tradeName: "Ops store issuer",
        certificateP12: new TextEncoder().encode("not-a-real-cert"),
        certificatePassword: "not-a-real-password",
        active: true,
      });
    });

    beforeEach(async () => {
      await clean();
    });

    async function summary(project: string) {
      return store.summary({
        projectId: project,
        stuckThresholdMs: 1_800_000,
        stuckSampleLimit: 20,
      });
    }

    test("counts renders owed and renders given up on, scoped to the project", async () => {
      await seedPendingRenders(projectId, 3);
      await seedFailedRenders(projectId, 1);
      // A row belonging to another project's invoice: if the query ever
      // scoped by something other than the invoice's own project_id, this
      // row would inflate the count below rather than merely being ignored.
      await seedPendingRenders(otherProjectId, 5);

      const result = await summary(projectId);

      expect(result.representations.pending).toBe(3);
      expect(result.representations.failed).toBe(1);
    });

    test("no pending render reports no age, not an age of zero", async () => {
      await seedFailedRenders(projectId, 1);

      const result = await summary(projectId);

      expect(result.representations.pending).toBe(0);
      expect(result.representations.oldestPendingAgeSeconds).toBeNull();
    });

    test("the oldest pending render's age is reported in seconds, not milliseconds", async () => {
      const ninetySecondsAgo = new Date(Date.now() - 90_000);
      await seedRender(projectId, "pending", ninetySecondsAgo);
      // A newer pending row too, so the value asserted below is provably the
      // OLDEST rather than the only one.
      await seedRender(projectId, "pending", new Date());

      const result = await summary(projectId);

      const age = result.representations.oldestPendingAgeSeconds;
      expect(age).not.toBeNull();
      // Generous bounds against clock/query latency, but tight enough that a
      // stray factor-of-1000 (seconds reported as milliseconds) fails hard:
      // such a bug would land near 90_000, far outside this window.
      expect(age!).toBeGreaterThanOrEqual(89);
      expect(age!).toBeLessThan(120);
    });
  },
);
