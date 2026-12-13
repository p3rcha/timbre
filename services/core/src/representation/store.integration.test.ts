import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { createDatabase } from "../db/client";
import {
  accounts,
  electronicInvoiceArtifacts,
  electronicInvoiceEvents,
  electronicInvoiceLines,
  electronicInvoices,
  issuerProfiles,
  projects,
  representationRenders,
  webhookDeliveries,
  webhookEndpoints,
} from "../db/schema";
import {
  REPRESENTATION_PDF_ARTIFACT,
  SIGNED_XML_ARTIFACT,
} from "../invoices/artifacts";
import {
  createInvoiceProcessorRepository,
  createInvoiceRepository,
} from "../invoices/repository";
import {
  REPRESENTATION_FAILED_EVENT,
  REPRESENTATION_READY_EVENT,
  createRenderRepository,
  createRenderStore,
} from "./store";

/**
 * Real-Postgres integration test for the representation outbox, gated behind
 * RUN_DATABASE_INTEGRATION_TESTS like the other database tests.
 *
 * It proves the claims that a mocked test cannot:
 *
 *  - an `accepted` invoice is owed a render, and the debt is written by the SAME
 *    transaction that accepted it -- a failure to enqueue un-accepts the
 *    invoice, so the two facts can never disagree;
 *  - a `rejected` invoice is owed nothing, because a rejected document has no
 *    legal representation;
 *  - `claimDue` leases with `FOR UPDATE SKIP LOCKED`, so a worker claiming
 *    against rows another live transaction already holds takes a disjoint
 *    batch instead of blocking behind it.
 */

const accountId = "ffffffff-3000-4000-8000-000000000001";
const projectId = "ffffffff-3000-4000-8000-0000000000a1";
const issuerId = "ffffffff-3000-4000-8000-000000000002";
/** Invoice ids are minted from this stem so `clean` can find them by prefix. */
const invoiceStem = "ffffffff-3000-4000-8000-1000";

function invoiceIdFor(index: number): string {
  return `${invoiceStem}${String(index).padStart(8, "0")}`;
}

const runDatabaseTests =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const describeDatabase = runDatabaseTests ? describe : describe.skip;

describeDatabase(
  "representation render outbox integration (requires migrations applied)",
  () => {
    // `describe.skip` still EXECUTES this body in bun:test, so everything below
    // -- the missing-URL guard included -- runs on an ungated
    // `bun test src/representation/` too. Returning here keeps that run clean;
    // throwing unconditionally would abort the whole FILE with an unhandled
    // error rather than skipping it.
    if (!runDatabaseTests) return;
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error(
        "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
      );
    }
    const database = createDatabase(databaseUrl);
    const db = database.db;
    const repository = createInvoiceProcessorRepository(db);
    const store = createRenderStore(db);
    const renderRepository = createRenderRepository(db);

    /**
     * A SECOND pool, so the concurrency test can hold a transaction open on one
     * connection while the store claims on another. Sharing one pool would let
     * the two "workers" be handed the same connection and serialize invisibly,
     * which is exactly the illusion that test exists to rule out.
     */
    const other = createDatabase(databaseUrl);

    let nextInvoiceIndex = 0;

    /** Truncate everything this suite owns, bypassing the append-only trigger. */
    async function clean() {
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        const rows = await tx
          .select({ id: electronicInvoices.id })
          .from(electronicInvoices)
          .where(eq(electronicInvoices.projectId, projectId));
        const ids = rows.map((row) => row.id);
        if (ids.length > 0) {
          await tx
            .delete(webhookDeliveries)
            .where(inArray(webhookDeliveries.invoiceId, ids));
          await tx
            .delete(electronicInvoiceArtifacts)
            .where(inArray(electronicInvoiceArtifacts.invoiceId, ids));
          await tx
            .delete(representationRenders)
            .where(inArray(representationRenders.invoiceId, ids));
          await tx
            .delete(electronicInvoiceEvents)
            .where(inArray(electronicInvoiceEvents.invoiceId, ids));
          await tx
            .delete(electronicInvoiceLines)
            .where(inArray(electronicInvoiceLines.invoiceId, ids));
          await tx
            .delete(electronicInvoices)
            .where(inArray(electronicInvoices.id, ids));
        }
        // Other suites now accept invoices too, and their teardown deletes the
        // invoice under `session_replication_role = replica` -- which disables
        // the foreign key along with every other trigger, orphaning the render
        // row. Those orphans are due forever, so they would silently be what
        // this suite's `claimDue` claims. Sweep them.
        await tx.execute(sql`
          delete from representation_renders r
          where not exists (
            select 1 from electronic_invoices i where i.id = r.invoice_id
          )
        `);
      });
      // The atomicity test below installs this trigger and drops it in a
      // `finally`, but a `bun test` timeout aborts without running that --
      // and this host is known to stall DB tests around 5s. A leaked trigger
      // would block every later insert into this table, in a way that looks
      // like the LATER suite's fault. Sweep it unconditionally on every run.
      await db.execute(
        sql`drop trigger if exists timbre_test_block_render_enqueue on representation_renders`,
      );
    }

    /** A minimal numbered invoice parked in `status`, ready to transition. */
    async function seedInvoiceInStatus(
      status: "processing" | "queued" = "processing",
    ): Promise<{ id: string }> {
      const index = nextInvoiceIndex++;
      const id = invoiceIdFor(index);
      const suffix = String(index).padStart(10, "0");
      await db.insert(electronicInvoices).values({
        id,
        projectId,
        issuerId,
        environment: "sandbox",
        documentType: "FE",
        status,
        branchCode: "001",
        terminalCode: "00001",
        clave: `506010726003101123456001000010100000${suffix}1234`,
        numeroConsecutivo: `0010000101${suffix}`,
        consecutive: index + 1,
        emissionDate: new Date("2026-07-25T12:00:00Z"),
        totalComprobante: "11300.00000",
        currency: "CRC",
      });
      return { id };
    }

    /**
     * `count` invoices each owed a render, all overdue and staggered a second
     * apart so `claimDue`'s `order by next_attempt_at` is deterministic.
     */
    async function seedPendingRenders(count: number): Promise<string[]> {
      const base = Date.now() - 3_600_000;
      const ids: string[] = [];
      for (let index = 0; index < count; index += 1) {
        const invoice = await seedInvoiceInStatus("processing");
        const [row] = await db
          .insert(representationRenders)
          .values({
            invoiceId: invoice.id,
            nextAttemptAt: new Date(base + index * 1_000),
          })
          .returning({ id: representationRenders.id });
        ids.push(row!.id);
      }
      return ids;
    }

    function rendersFor(invoiceId: string) {
      return db
        .select()
        .from(representationRenders)
        .where(eq(representationRenders.invoiceId, invoiceId));
    }

    beforeAll(async () => {
      await clean();
      await db.delete(webhookEndpoints).where(eq(webhookEndpoints.projectId, projectId));
      await db.delete(issuerProfiles).where(eq(issuerProfiles.id, issuerId));
      await db.delete(projects).where(eq(projects.id, projectId));
      await db.delete(accounts).where(eq(accounts.id, accountId));

      await db.insert(accounts).values({ id: accountId, name: "Render IT" });
      await db.insert(projects).values({
        id: projectId,
        accountId,
        name: "Render project",
        webhookUrl: "https://example.test/legacy",
        environment: "sandbox",
        rateLimit: 1000,
      });
      await db.insert(issuerProfiles).values({
        id: issuerId,
        accountId,
        identification: "3101123456",
        tradeName: "Render IT Issuer",
        certificateP12: new TextEncoder().encode("not-a-real-cert"),
        certificatePassword: "not-a-real-password",
        active: true,
      });
      // One subscriber, so every published event becomes a delivery row the
      // tests can read back exactly as a consumer would receive it.
      await db.insert(webhookEndpoints).values({
        projectId,
        url: "https://example.test/hooks/timbre",
      });
    });

    beforeEach(async () => {
      await clean();
      await db
        .update(accounts)
        .set({ representationEnabled: true })
        .where(eq(accounts.id, accountId));
    });

    function deliveriesFor(invoiceId: string) {
      return db
        .select({
          eventType: webhookDeliveries.eventType,
          payload: webhookDeliveries.payload,
        })
        .from(webhookDeliveries)
        .where(eq(webhookDeliveries.invoiceId, invoiceId));
    }

    function eventsOf(invoiceId: string, type: string) {
      return db
        .select({ id: electronicInvoiceEvents.id })
        .from(electronicInvoiceEvents)
        .where(
          and(
            eq(electronicInvoiceEvents.invoiceId, invoiceId),
            eq(electronicInvoiceEvents.eventType, type),
          ),
        );
    }

    test("an accepted invoice is owed a render", async () => {
      const invoice = await seedInvoiceInStatus("processing");

      const updated = await repository.transition({
        invoiceId: invoice.id,
        from: "processing",
        to: "accepted",
        eventType: "accepted",
      });

      expect(updated?.status).toBe("accepted");
      const rows = await rendersFor(invoice.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe("pending");
      expect(rows[0]!.attempts).toBe(0);
    });

    test("an account whose plan excludes PDFs records the decision and is never drawn", async () => {
      await db
        .update(accounts)
        .set({ representationEnabled: false })
        .where(eq(accounts.id, accountId));
      const invoice = await seedInvoiceInStatus("processing");

      const updated = await repository.transition({
        invoiceId: invoice.id,
        from: "processing",
        to: "accepted",
        eventType: "accepted",
      });

      // The fiscal outcome is untouched by the plan: accepted is accepted.
      expect(updated?.status).toBe("accepted");
      const rows = await rendersFor(invoice.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe("not_enabled");

      // ...and it is never claimed, however overdue it looks.
      const claimed = await store.claimDue(
        100,
        new Date(Date.now() + 86_400_000),
        60_000,
      );
      expect(claimed.some((row) => row.invoiceId === invoice.id)).toBe(false);
    });

    test("turning PDFs off later does not reach back to a document already owed one", async () => {
      const invoice = await seedInvoiceInStatus("processing");
      await repository.transition({
        invoiceId: invoice.id,
        from: "processing",
        to: "accepted",
        eventType: "accepted",
      });

      await db
        .update(accounts)
        .set({ representationEnabled: false })
        .where(eq(accounts.id, accountId));

      expect((await rendersFor(invoice.id))[0]!.status).toBe("pending");
    });

    test("a stored PDF is announced once, with links to every artifact", async () => {
      const invoice = await seedInvoiceInStatus("processing");
      await repository.transition({
        invoiceId: invoice.id,
        from: "processing",
        to: "accepted",
        eventType: "accepted",
      });
      await db.insert(electronicInvoiceArtifacts).values({
        invoiceId: invoice.id,
        artifactType: SIGNED_XML_ARTIFACT,
        content: new TextEncoder().encode("<FacturaElectronica/>"),
        sha256: "a".repeat(64),
      });
      const pdf = new TextEncoder().encode("%PDF-1.7 test");

      await renderRepository.saveArtifact(
        invoice.id,
        REPRESENTATION_PDF_ARTIFACT,
        pdf,
      );
      // A replayed render: the unique index refuses the bytes, and the
      // announcement must not repeat either.
      await renderRepository.saveArtifact(
        invoice.id,
        REPRESENTATION_PDF_ARTIFACT,
        new TextEncoder().encode("%PDF-1.7 different"),
      );

      expect(await eventsOf(invoice.id, REPRESENTATION_READY_EVENT)).toHaveLength(1);

      const ready = (await deliveriesFor(invoice.id)).filter(
        (delivery) => delivery.eventType === "invoice.representation_ready",
      );
      expect(ready).toHaveLength(1);
      const payload = JSON.parse(ready[0]!.payload) as {
        type: string;
        data: {
          invoiceId: string;
          clave: string;
          artifacts: {
            type: string;
            url: string;
            sha256: string;
            contentType: string;
          }[];
        };
      };
      expect(payload.type).toBe("invoice.representation_ready");
      expect(payload.data.invoiceId).toBe(invoice.id);

      const [storedPdf] = await db
        .select({ sha256: electronicInvoiceArtifacts.sha256 })
        .from(electronicInvoiceArtifacts)
        .where(
          and(
            eq(electronicInvoiceArtifacts.invoiceId, invoice.id),
            eq(electronicInvoiceArtifacts.artifactType, REPRESENTATION_PDF_ARTIFACT),
          ),
        );
      // The hash announced is the hash of the bytes actually kept -- the
      // first write, not the replay.
      expect(payload.data.artifacts).toEqual([
        {
          type: SIGNED_XML_ARTIFACT,
          url: `/core/v1/invoices/${invoice.id}/artifacts/${SIGNED_XML_ARTIFACT}`,
          sha256: "a".repeat(64),
          contentType: "application/xml; charset=utf-8",
        },
        {
          type: REPRESENTATION_PDF_ARTIFACT,
          url: `/core/v1/invoices/${invoice.id}/artifacts/${REPRESENTATION_PDF_ARTIFACT}`,
          sha256: storedPdf!.sha256,
          contentType: "application/pdf",
        },
      ]);
    });

    test("an invoice read reports the render decision and artifact hashes, never bytes", async () => {
      await db
        .update(accounts)
        .set({ representationEnabled: false })
        .where(eq(accounts.id, accountId));
      const invoice = await seedInvoiceInStatus("processing");
      await repository.transition({
        invoiceId: invoice.id,
        from: "processing",
        to: "accepted",
        eventType: "accepted",
      });
      await db.insert(electronicInvoiceArtifacts).values({
        invoiceId: invoice.id,
        artifactType: SIGNED_XML_ARTIFACT,
        content: new TextEncoder().encode("<FacturaElectronica/>"),
        sha256: "a".repeat(64),
      });
      const invoices = createInvoiceRepository(db);

      expect(await invoices.findDeliverables(projectId, invoice.id)).toEqual({
        renderStatus: "not_enabled",
        artifacts: [{ type: SIGNED_XML_ARTIFACT, sha256: "a".repeat(64) }],
      });
      // Scoped to the project, like every other invoice read.
      expect(
        await invoices.findDeliverables(
          "ffffffff-3000-4000-8000-0000000000ff",
          invoice.id,
        ),
      ).toBeNull();
    });

    test("an exhausted render is published, and moves no fiscal state", async () => {
      const invoice = await seedInvoiceInStatus("processing");
      await repository.transition({
        invoiceId: invoice.id,
        from: "processing",
        to: "accepted",
        eventType: "accepted",
      });

      await renderRepository.recordExhaustion(invoice.id, 5);

      expect(await eventsOf(invoice.id, REPRESENTATION_FAILED_EVENT)).toHaveLength(1);
      const failed = (await deliveriesFor(invoice.id)).filter(
        (delivery) => delivery.eventType === "invoice.representation_failed",
      );
      expect(failed).toHaveLength(1);
      const payload = JSON.parse(failed[0]!.payload) as {
        data: { detail: { attempts: number }; artifacts?: unknown };
      };
      expect(payload.data.detail).toEqual({ attempts: 5 });
      expect(payload.data.artifacts).toBeUndefined();

      const [row] = await db
        .select({ status: electronicInvoices.status })
        .from(electronicInvoices)
        .where(eq(electronicInvoices.id, invoice.id));
      expect(row!.status).toBe("accepted");
    });

    test("a rejected invoice is owed nothing, and nothing about a PDF is published", async () => {
      const invoice = await seedInvoiceInStatus("processing");

      await repository.transition({
        invoiceId: invoice.id,
        from: "processing",
        to: "rejected",
        eventType: "rejected",
      });

      const types = (await deliveriesFor(invoice.id)).map(
        (delivery) => delivery.eventType,
      );
      expect(types).toEqual(["invoice.rejected"]);
    });

    test("a rejected invoice is owed nothing", async () => {
      const invoice = await seedInvoiceInStatus("processing");

      const updated = await repository.transition({
        invoiceId: invoice.id,
        from: "processing",
        to: "rejected",
        eventType: "rejected",
      });

      expect(updated?.status).toBe("rejected");
      expect(await rendersFor(invoice.id)).toHaveLength(0);
    });

    test("a lost compare-and-set owes nothing", async () => {
      const invoice = await seedInvoiceInStatus("processing");

      // The invoice is not in `queued`, so the update matches no row and the
      // transition is a no-op -- it must not leave a render owed for a
      // transition that never happened.
      const updated = await repository.transition({
        invoiceId: invoice.id,
        from: "queued",
        to: "accepted",
        eventType: "accepted",
      });

      expect(updated).toBeNull();
      expect(await rendersFor(invoice.id)).toHaveLength(0);
    });

    /**
     * The atomicity proof. A trigger makes the enqueue -- and only the enqueue
     * -- fail. If the insert rides inside the transition's transaction, the
     * whole transition unwinds: the invoice is still `processing` and no
     * `accepted` event exists. If it were a separate write (a `queue.add`, or a
     * statement issued after the commit), the invoice would sit `accepted` with
     * its event, owing a render that was never recorded.
     */
    test("a failing enqueue un-accepts the invoice", async () => {
      const invoice = await seedInvoiceInStatus("processing");
      await db.execute(sql`
        create or replace function timbre_test_block_render_enqueue()
        returns trigger as $$
        begin
          raise exception 'representation enqueue blocked by test';
        end;
        $$ language plpgsql
      `);
      await db.execute(sql`
        create trigger timbre_test_block_render_enqueue
        before insert on representation_renders
        for each row execute function timbre_test_block_render_enqueue()
      `);

      try {
        let rejection: unknown;
        try {
          await repository.transition({
            invoiceId: invoice.id,
            from: "processing",
            to: "accepted",
            eventType: "accepted",
          });
        } catch (caught) {
          rejection = caught;
        }
        expect(rejection).toBeDefined();
      } finally {
        await db.execute(
          sql`drop trigger if exists timbre_test_block_render_enqueue on representation_renders`,
        );
        await db.execute(
          sql`drop function if exists timbre_test_block_render_enqueue()`,
        );
      }

      const [row] = await db
        .select({ status: electronicInvoices.status })
        .from(electronicInvoices)
        .where(eq(electronicInvoices.id, invoice.id));
      expect(row!.status).toBe("processing");

      const events = await db
        .select({ type: electronicInvoiceEvents.eventType })
        .from(electronicInvoiceEvents)
        .where(eq(electronicInvoiceEvents.invoiceId, invoice.id));
      expect(events).toHaveLength(0);
      expect(await rendersFor(invoice.id)).toHaveLength(0);
    });

    test("claimDue leases each row, and a second claim sees nothing", async () => {
      const seeded = new Set(await seedPendingRenders(3));
      const now = new Date();

      // Scoped to the rows this test seeded: `claimDue` reads the whole outbox,
      // and another suite's accepted invoice is a legitimate row in it.
      const claimed = await store.claimDue(10, now, 60_000);
      expect(claimed.filter((row) => seeded.has(row.id))).toHaveLength(3);

      // The lease pushed `next_attempt_at` out, so the rows are no longer due.
      const second = await store.claimDue(10, now, 60_000);
      expect(second.filter((row) => seeded.has(row.id))).toHaveLength(0);

      const rows = await db
        .select()
        .from(representationRenders)
        .where(inArray(representationRenders.id, [...seeded]));
      for (const row of rows) {
        expect(row.status).toBe("pending");
        expect(row.nextAttemptAt.getTime()).toBeGreaterThan(now.getTime());
      }
    });

    /**
     * The real SKIP LOCKED test. A transaction on a SECOND connection locks the
     * five oldest rows and HOLDS them while the store claims; the store must
     * come back with the other five rather than blocking behind the lock.
     * Without `skipLocked` the claim would wait on the held rows and the race
     * below would time out -- which is what makes this an assertion rather
     * than a coincidence.
     */
    test("a claim skips rows another live transaction holds", async () => {
      const seeded = await seedPendingRenders(10);
      const now = new Date();

      let releaseHold: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
      let heldIds: string[] = [];
      const locksTaken = Promise.withResolvers<void>();

      const holder = other.db.transaction(async (tx) => {
        const rows = await tx
          .select({ id: representationRenders.id })
          .from(representationRenders)
          .where(
            and(
              eq(representationRenders.status, "pending"),
              inArray(representationRenders.id, seeded),
            ),
          )
          .orderBy(asc(representationRenders.nextAttemptAt))
          .limit(5)
          .for("update", { of: representationRenders, skipLocked: true });
        heldIds = rows.map((row) => row.id);
        locksTaken.resolve();
        await held;
      });

      await locksTaken.promise;
      // Everything from here on runs against a holder transaction that is
      // sitting open with row locks and a pool connection. If an assertion
      // throws before `releaseHold()` runs, that transaction would otherwise
      // never be released -- the run hangs rather than failing. The `finally`
      // makes release unconditional on how this block ends.
      try {
        expect(heldIds).toHaveLength(5);

        const claim = store.claimDue(5, now, 60_000);
        const timeout = new Promise<"timeout">((resolve) =>
          setTimeout(() => resolve("timeout"), 5_000),
        );
        const outcome = await Promise.race([claim, timeout]);

        expect(outcome).not.toBe("timeout");
        const claimed = outcome as Awaited<typeof claim>;
        expect(claimed).toHaveLength(5);
        const heldSet = new Set(heldIds);
        expect(claimed.some((row) => heldSet.has(row.id))).toBe(false);
        expect(
          new Set([...heldIds, ...claimed.map((row) => row.id)]).size,
        ).toBe(10);
      } finally {
        releaseHold();
        await holder;
      }
    });

    test("two workers claim disjoint batches", async () => {
      await seedPendingRenders(10);
      const now = new Date();

      const [a, b] = await Promise.all([
        store.claimDue(5, now, 60_000),
        createRenderStore(other.db).claimDue(5, now, 60_000),
      ]);

      const ids = new Set([...a, ...b].map((row) => row.id));
      expect(ids.size).toBe(a.length + b.length);
      expect(ids.size).toBe(10);
    });

    test("markRendered settles the debt; markFailed schedules or gives up", async () => {
      const [rendered, retried, abandoned] = await seedPendingRenders(3);
      const retryAt = new Date(Date.now() + 300_000);

      await store.markRendered(rendered!);
      await store.markFailed(retried!, "chromium exploded", retryAt, 1);
      await store.markFailed(abandoned!, "unrenderable", null, 5);

      const rows = await db
        .select()
        .from(representationRenders)
        .where(
          inArray(representationRenders.id, [
            rendered!,
            retried!,
            abandoned!,
          ]),
        );
      const byId = new Map(rows.map((row) => [row.id, row]));

      expect(byId.get(rendered!)!.status).toBe("rendered");
      expect(byId.get(rendered!)!.lastError).toBeNull();

      // A retry stays `pending` -- that is what makes it claimable again.
      expect(byId.get(retried!)!.status).toBe("pending");
      expect(byId.get(retried!)!.attempts).toBe(1);
      expect(byId.get(retried!)!.lastError).toBe("chromium exploded");
      expect(byId.get(retried!)!.nextAttemptAt.getTime()).toBe(
        retryAt.getTime(),
      );

      expect(byId.get(abandoned!)!.status).toBe("failed");
      expect(byId.get(abandoned!)!.attempts).toBe(5);
    });
  },
);
