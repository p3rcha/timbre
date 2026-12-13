import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import fixtureDocument from "../../test/fixtures/fiscal/fe-complete.json";
import { createDatabase } from "../db/client";
import {
  accounts,
  electronicInvoiceEvents,
  electronicInvoices,
  issuerProfiles,
  projects,
} from "../db/schema";
import {
  calculateInvoice,
  type CalculatedInvoiceSnapshot,
} from "../fiscal/v4.4/calculator";
import {
  electronicInvoiceV44InputSchema,
  type ElectronicInvoiceV44Input,
} from "../fiscal/v4.4/invoice-schema";
import { createStrandedInvoiceRescuer, createStrandedInvoiceStore } from "./rescue";
import type { InvoiceStatus } from "./service";

/**
 * Real-Postgres proof of what counts as stranded.
 *
 * The query is a judgement over the event log and three columns, which a fake
 * store would only restate, so it is checked against real rows. It is also
 * deliberately cross-project (the sweep serves every tenant), so the
 * assertions name this suite's own invoices rather than expecting an exact
 * result: another suite may leave a non-terminal row behind.
 */

const accountId = "abababab-0000-4000-8000-000000000001";
const projectId = "abababab-0000-4000-8000-0000000000a1";
const issuerId = "abababab-0000-4000-8000-000000000002";

const VALID_INPUT: ElectronicInvoiceV44Input =
  electronicInvoiceV44InputSchema.parse(fixtureDocument);
const CALCULATED: CalculatedInvoiceSnapshot = {
  ...calculateInvoice(VALID_INPUT),
  provenance: [],
};

const NOW = new Date("2026-09-30T12:00:00Z");
const IDLE_MS = 30 * 60 * 1000;
const minutesAgo = (minutes: number) =>
  new Date(NOW.getTime() - minutes * 60 * 1000);

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true"
    ? describe
    : describe.skip;

describeDatabase(
  "stranded-invoice sweep integration (requires migrations applied)",
  () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error(
        "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
      );
    }
    const database = createDatabase(databaseUrl);
    const db = database.db;
    const store = createStrandedInvoiceStore(db);
    let consecutive = 0;

    async function cleanInvoices() {
      const rows = await db
        .select({ id: electronicInvoices.id })
        .from(electronicInvoices)
        .where(eq(electronicInvoices.projectId, projectId));
      const ids = rows.map((row) => row.id);
      if (ids.length === 0) return;
      // The events log is append-only by trigger; teardown scopes a replica
      // role to its own transaction, as the other invoice suites do.
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx
          .delete(electronicInvoiceEvents)
          .where(inArray(electronicInvoiceEvents.invoiceId, ids));
        await tx
          .delete(electronicInvoices)
          .where(inArray(electronicInvoices.id, ids));
      });
    }

    /**
     * One invoice in `status`, finalized at `finalizedAt`, with one event at
     * each of `eventsAt`. Each gets its own consecutive, so the unique indexes
     * on the Clave and the NumeroConsecutivo never see a repeat.
     */
    async function seed(params: {
      status: InvoiceStatus;
      finalizedAt: Date;
      eventsAt?: Date[];
      nextAttemptAt?: Date | null;
    }): Promise<string> {
      consecutive += 1;
      const suffix = String(consecutive).padStart(10, "0");
      const numeroConsecutivo = `0010000101${suffix}`;
      const [row] = await db
        .insert(electronicInvoices)
        .values({
          projectId,
          issuerId,
          environment: "sandbox",
          documentType: "FE",
          status: params.status,
          branchCode: "001",
          terminalCode: "00001",
          clave: `50622072600310112345${numeroConsecutivo}190000000`.slice(0, 50),
          numeroConsecutivo,
          consecutive,
          emissionDate: params.finalizedAt,
          totalComprobante: CALCULATED.totalComprobante,
          currency: "CRC",
          inputSnapshot: VALID_INPUT,
          calculatedSnapshot: CALCULATED,
          createdAt: params.finalizedAt,
          finalizedAt: params.finalizedAt,
          nextAttemptAt: params.nextAttemptAt ?? null,
        })
        .returning({ id: electronicInvoices.id });
      if (!row) throw new Error("seed invoice insert returned no row");

      for (const at of params.eventsAt ?? []) {
        await db.insert(electronicInvoiceEvents).values({
          invoiceId: row.id,
          eventType: "seeded",
          toStatus: params.status,
          createdAt: at,
        });
      }
      return row.id;
    }

    beforeAll(async () => {
      await cleanInvoices();
      await db.delete(issuerProfiles).where(eq(issuerProfiles.id, issuerId));
      await db.delete(projects).where(eq(projects.id, projectId));
      await db.delete(accounts).where(eq(accounts.id, accountId));

      await db.insert(accounts).values({ id: accountId, name: "Rescue IT" });
      await db.insert(projects).values({
        id: projectId,
        accountId,
        name: "Rescue IT project",
        webhookUrl: "https://example.test/hook",
        environment: "sandbox",
        rateLimit: 1000,
      });
      await db.insert(issuerProfiles).values({
        id: issuerId,
        accountId,
        identification: "3101123456",
        tradeName: "Rescue IT Issuer",
        certificateP12: new TextEncoder().encode("not-a-real-cert"),
        certificatePassword: "not-a-real-password",
        active: true,
      });
    });

    beforeEach(cleanInvoices);
    afterAll(cleanInvoices);

    test("an invoice idle past the threshold is stranded; a live, waiting, finished or draft one is not", async () => {
      const idleProcessing = await seed({
        status: "processing",
        finalizedAt: minutesAgo(180),
        eventsAt: [minutesAgo(180), minutesAgo(120)],
      });
      const lostHandOff = await seed({
        status: "queued",
        finalizedAt: minutesAgo(90),
      });
      const recentlyPolled = await seed({
        status: "processing",
        finalizedAt: minutesAgo(180),
        eventsAt: [minutesAgo(180), minutesAgo(2)],
      });
      const waitingOutBackoff = await seed({
        status: "retry_pending",
        finalizedAt: minutesAgo(180),
        eventsAt: [minutesAgo(120)],
        nextAttemptAt: new Date(NOW.getTime() + 60_000),
      });
      const accepted = await seed({
        status: "accepted",
        finalizedAt: minutesAgo(180),
        eventsAt: [minutesAgo(170)],
      });

      const cutoff = new Date(NOW.getTime() - IDLE_MS);
      const found = (await store.findStranded(cutoff, 1000)).map(
        (invoice) => invoice.id,
      );

      expect(found).toContain(idleProcessing);
      expect(found).toContain(lostHandOff);
      expect(found).not.toContain(recentlyPolled);
      expect(found).not.toContain(waitingOutBackoff);
      expect(found).not.toContain(accepted);
    });

    test("a sweep schedules one immediate follow-up per stranded invoice", async () => {
      const stranded = await seed({
        status: "processing",
        finalizedAt: minutesAgo(180),
        eventsAt: [minutesAgo(120)],
      });
      const scheduled: { invoiceId: string; delayMs: number; token: string }[] =
        [];
      const rescue = createStrandedInvoiceRescuer({
        store,
        scheduleFollowUp: async (invoiceId, delayMs, token) => {
          scheduled.push({ invoiceId, delayMs, token });
        },
        idleMs: IDLE_MS,
        batchSize: 1000,
        now: () => NOW,
      });

      const result = await rescue();

      expect(result.rescued).toContain(stranded);
      const mine = scheduled.filter((job) => job.invoiceId === stranded);
      expect(mine).toHaveLength(1);
      expect(mine[0]?.delayMs).toBe(0);
    });
  },
);
