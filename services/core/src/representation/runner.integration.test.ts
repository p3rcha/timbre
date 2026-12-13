import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import fixture from "../../test/fixtures/fiscal/fe-complete.json";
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
} from "../db/schema";
import { calculateInvoice } from "../fiscal/v4.4/calculator";
import type { CalculatedInvoiceSnapshot } from "../fiscal/v4.4/calculator";
import { electronicInvoiceV44InputSchema } from "../fiscal/v4.4/invoice-schema";
import {
  GENERATED_XML_ARTIFACT,
  HACIENDA_RESPONSE_ARTIFACT,
  REPRESENTATION_PDF_ARTIFACT,
  SIGNED_XML_ARTIFACT,
} from "../invoices/artifacts";
import { createRenderRunner, type RenderPolicy } from "./runner";
import {
  REPRESENTATION_FAILED_EVENT,
  REPRESENTATION_READY_EVENT,
  createRenderRepository,
  createRenderStore,
} from "./store";

/**
 * The guarantee this whole task exists for, against a real Postgres: a render
 * failure can never move fiscal state. A document Hacienda accepted stays
 * `accepted` with its three fiscal artifacts however badly the renderer
 * behaves; the worst available outcome is a failed OUTBOX ROW that says so.
 *
 * Gated behind RUN_DATABASE_INTEGRATION_TESTS like the other database suites.
 */
const DOCUMENT = electronicInvoiceV44InputSchema.parse(fixture);
const SNAPSHOT: CalculatedInvoiceSnapshot = {
  ...calculateInvoice(DOCUMENT),
  provenance: [],
};

/** Zero jitter, so every backoff assertion is a value and not a window. */
const policy: RenderPolicy = {
  maxAttempts: 5,
  backoffMs: 1,
  maxBackoffMs: 10,
  jitterRatio: 0,
  timeoutMs: 1_000,
  batchSize: 10,
  leaseMs: 60_000,
};

// ---------------------------------------------------------------------------
// Against the real database: what a failure may and may not touch
// ---------------------------------------------------------------------------

const accountId = "ffffffff-3100-4000-8000-000000000001";
const projectId = "ffffffff-3100-4000-8000-0000000000a1";
const issuerId = "ffffffff-3100-4000-8000-000000000002";
const invoiceStem = "ffffffff-3100-4000-8000-1000";

const runDatabaseTests =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const describeDatabase = runDatabaseTests ? describe : describe.skip;

describeDatabase(
  "render runner integration (requires migrations applied)",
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
    const store = createRenderStore(db);
    const repository = createRenderRepository(db);

    let nextInvoiceIndex = 0;

    async function clean() {
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        const rows = await tx
          .select({ id: electronicInvoices.id })
          .from(electronicInvoices)
          .where(eq(electronicInvoices.projectId, projectId));
        const ids = rows.map((row) => row.id);
        if (ids.length === 0) return;
        await tx
          .delete(representationRenders)
          .where(inArray(representationRenders.invoiceId, ids));
        await tx
          .delete(electronicInvoiceArtifacts)
          .where(inArray(electronicInvoiceArtifacts.invoiceId, ids));
        await tx
          .delete(electronicInvoiceEvents)
          .where(inArray(electronicInvoiceEvents.invoiceId, ids));
        await tx
          .delete(electronicInvoiceLines)
          .where(inArray(electronicInvoiceLines.invoiceId, ids));
        await tx
          .delete(electronicInvoices)
          .where(inArray(electronicInvoices.id, ids));
      });
      // `claimDue` reads the whole outbox, and other suites delete invoices
      // under `session_replication_role = replica` -- which disables the
      // referential-integrity triggers that implement ON DELETE CASCADE, so
      // their render rows survive as orphans that are due forever. Left alone
      // they would fill this suite's batches. Sweep them.
      await db.execute(sql`
        delete from representation_renders r
        where not exists (
          select 1 from electronic_invoices i where i.id = r.invoice_id
        )
      `);
    }

    /**
     * An `accepted` invoice with its three fiscal artifacts and one `pending`
     * render row -- the state the acceptance transaction leaves behind.
     *
     * The artifacts carry explicit, staggered `created_at` values so
     * `artifactTypesOf`'s ordering is a fact rather than a coincidence of
     * statement timing.
     */
    async function seedAcceptedInvoice(): Promise<{ id: string }> {
      const index = nextInvoiceIndex++;
      const id = `${invoiceStem}${String(index).padStart(8, "0")}`;
      const suffix = String(index).padStart(10, "0");
      await db.insert(electronicInvoices).values({
        id,
        projectId,
        issuerId,
        environment: "sandbox",
        documentType: "FE",
        status: "accepted",
        branchCode: "001",
        terminalCode: "00001",
        // A clave of this suite's own, not the fixture's: `clave` is globally
        // unique across `electronic_invoices`, and another suite already parks
        // a row carrying the fixture's.
        clave: `506010726003101123456001000010100000${suffix}1234`,
        numeroConsecutivo: `0010000101${suffix}`,
        consecutive: index + 1,
        emissionDate: new Date("2026-07-25T12:00:00Z"),
        totalComprobante: SNAPSHOT.totalComprobante,
        currency: "CRC",
        inputSnapshot: DOCUMENT,
        calculatedSnapshot: SNAPSHOT,
      });

      const base = Date.parse("2026-07-25T12:00:00Z");
      const types = [
        GENERATED_XML_ARTIFACT,
        SIGNED_XML_ARTIFACT,
        HACIENDA_RESPONSE_ARTIFACT,
      ];
      await db.insert(electronicInvoiceArtifacts).values(
        types.map((artifactType, position) => ({
          invoiceId: id,
          artifactType,
          content: new TextEncoder().encode(`<${artifactType}/>`),
          sha256: `sha-${artifactType}`,
          createdAt: new Date(base + position * 1_000),
        })),
      );

      await db
        .insert(representationRenders)
        .values({ invoiceId: id, nextAttemptAt: new Date(base) });
      return { id };
    }

    function readInvoice(id: string) {
      return db
        .select()
        .from(electronicInvoices)
        .where(eq(electronicInvoices.id, id))
        .then((rows) => rows[0]!);
    }

    function readRenders(invoiceId: string) {
      return db
        .select()
        .from(representationRenders)
        .where(eq(representationRenders.invoiceId, invoiceId));
    }

    async function eventsOf(invoiceId: string): Promise<
      { type: string; detail: unknown; toStatus: string | null }[]
    > {
      const rows = await db
        .select({
          type: electronicInvoiceEvents.eventType,
          detail: electronicInvoiceEvents.detail,
          toStatus: electronicInvoiceEvents.toStatus,
        })
        .from(electronicInvoiceEvents)
        .where(eq(electronicInvoiceEvents.invoiceId, invoiceId))
        .orderBy(asc(electronicInvoiceEvents.seq));
      return rows;
    }

    async function artifactTypesOf(invoiceId: string): Promise<string[]> {
      const rows = await db
        .select({ artifactType: electronicInvoiceArtifacts.artifactType })
        .from(electronicInvoiceArtifacts)
        .where(eq(electronicInvoiceArtifacts.invoiceId, invoiceId))
        .orderBy(asc(electronicInvoiceArtifacts.createdAt));
      return rows.map((row) => row.artifactType);
    }

    beforeAll(async () => {
      await clean();
      await db.delete(issuerProfiles).where(eq(issuerProfiles.id, issuerId));
      await db.delete(projects).where(eq(projects.id, projectId));
      await db.delete(accounts).where(eq(accounts.id, accountId));

      await db.insert(accounts).values({ id: accountId, name: "Render runner IT" });
      await db.insert(projects).values({
        id: projectId,
        accountId,
        name: "Render runner project",
        webhookUrl: "https://example.test/legacy",
        environment: "sandbox",
        rateLimit: 1000,
      });
      await db.insert(issuerProfiles).values({
        id: issuerId,
        accountId,
        identification: "3101123456",
        tradeName: "Render runner issuer",
        certificateP12: new TextEncoder().encode("not-a-real-cert"),
        certificatePassword: "not-a-real-password",
        active: true,
      });
    });

    beforeEach(async () => {
      await clean();
    });

    /**
     * `claimDue` reads the WHOLE outbox, and another suite's accepted invoice is
     * a legitimate row in it. Every assertion below is therefore scoped to the
     * invoice this test seeded.
     */
    test("a render failure never touches fiscal state", async () => {
      const invoice = await seedAcceptedInvoice();
      const runner = createRenderRunner({
        store,
        repository,
        render: async () => {
          throw new Error("boom");
        },
        policy,
      });

      await runner();

      const row = await readInvoice(invoice.id);
      expect(row.status).toBe("accepted");
      expect(await artifactTypesOf(invoice.id)).toEqual([
        GENERATED_XML_ARTIFACT,
        SIGNED_XML_ARTIFACT,
        HACIENDA_RESPONSE_ARTIFACT,
      ]);
      const [render] = await readRenders(invoice.id);
      expect(render!.attempts).toBe(1);
      expect(render!.status).toBe("pending");
      expect(render!.lastError).toContain("boom");
      // The STACK, not a flattened `name: message`: this column is the only
      // record of why a document never got its PDF.
      expect(render!.lastError!.split("\n").length).toBeGreaterThan(
        1,
      );
    });

    test("the budget running out marks the row failed, not the invoice", async () => {
      const invoice = await seedAcceptedInvoice();
      const abandoned: Record<string, unknown>[] = [];
      const runner = createRenderRunner({
        store,
        repository,
        render: async () => {
          throw new Error("boom");
        },
        policy: { ...policy, maxAttempts: 1 },
        onError: (_message, context) => abandoned.push(context),
      });

      await runner();

      expect((await readInvoice(invoice.id)).status).toBe("accepted");
      const [render] = await readRenders(invoice.id);
      expect(render!.status).toBe("failed");
      expect(render!.lastError).toContain("boom");
      // Exhaustion is not silent: the invoice that will never get its PDF is
      // named on the way out. Scoped to this invoice, because `claimDue` reads
      // the whole outbox and another suite's row is a legitimate member of it.
      expect(
        abandoned.filter((context) => context.invoiceId === invoice.id),
      ).toHaveLength(1);
      // Still three artifacts. The document is intact; only the view is missing.
      expect(await artifactTypesOf(invoice.id)).toHaveLength(3);

      // And the OWNER can find out, not just the operator: the event log the
      // account already reads gains one entry naming this document as one that
      // will never have a PDF.
      const events = await eventsOf(invoice.id);
      const failure = events.filter(
        (event) => event.type === REPRESENTATION_FAILED_EVENT,
      );
      expect(failure).toHaveLength(1);
      expect(failure[0]!.detail).toEqual({ attempts: 1 });
      // It is not a transition, and must never read as one.
      expect(failure[0]!.toStatus).toBeNull();
    });

    /**
     * The other half of the same guarantee: an event append is not a status
     * write, and nothing in this module may make it one. A stored PDF is
     * announced with exactly one `representation_ready` -- the signal an
     * integrator forwarding the PDF to its buyer waits for -- and that event
     * moves no status.
     */
    test("a successful render appends one representation_ready, which is not a transition", async () => {
      const invoice = await seedAcceptedInvoice();
      const before = await eventsOf(invoice.id);
      const runner = createRenderRunner({
        store,
        repository,
        render: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]),
        policy,
      });

      await runner();

      const added = (await eventsOf(invoice.id)).slice(before.length);
      expect(added).toEqual([
        {
          type: REPRESENTATION_READY_EVENT,
          detail: { artifact: REPRESENTATION_PDF_ARTIFACT },
          toStatus: null,
        },
      ]);
      expect((await readInvoice(invoice.id)).status).toBe("accepted");
    });

    test("a rendered document gains its fourth artifact, once", async () => {
      const invoice = await seedAcceptedInvoice();
      // The DEFAULT render path: a real child process running the real
      // renderer, so this covers the wiring the worker loop actually uses. The
      // deadline is generous because it now includes process startup.
      const runner = createRenderRunner({
        store,
        repository,
        policy: { ...policy, timeoutMs: 20_000 },
      });

      const first = await runner();
      const afterFirst = (await readRenders(invoice.id))[0]!;
      // The row is `rendered`, so a second run cannot claim it; the artifact's
      // uniqueness is what would catch a second write if it ever could.
      await runner();
      const afterSecond = (await readRenders(invoice.id))[0]!;

      expect(first.rendered).toBeGreaterThanOrEqual(1);
      const types = await artifactTypesOf(invoice.id);
      expect(types).toContain(REPRESENTATION_PDF_ARTIFACT);
      expect(
        types.filter((type) => type === REPRESENTATION_PDF_ARTIFACT),
      ).toHaveLength(1);
      expect(afterSecond.status).toBe("rendered");
      // Scoped to THIS row rather than the run's total: `claimDue` reads the
      // whole outbox, so another suite's due rows make the second run's counts
      // say nothing about this invoice. `markRendered` moves `updated_at`, so
      // an unmoved one is proof the row was never claimed or written again.
      expect(afterSecond.updatedAt.getTime()).toBe(afterFirst.updatedAt.getTime());
      expect(afterSecond.attempts).toBe(afterFirst.attempts);

      const [stored] = await db
        .select({ content: electronicInvoiceArtifacts.content })
        .from(electronicInvoiceArtifacts)
        .where(
          and(
            eq(electronicInvoiceArtifacts.invoiceId, invoice.id),
            eq(
              electronicInvoiceArtifacts.artifactType,
              REPRESENTATION_PDF_ARTIFACT,
            ),
          ),
        );
      expect(new TextDecoder().decode(stored!.content.slice(0, 5))).toBe(
        "%PDF-",
      );
    }, 60_000);

    /**
     * The cascade added alongside this runner, asserted rather than assumed: an
     * ordinary delete takes the render debt with it, so no orphan is left
     * `pending` and due forever.
     *
     * Note what this does NOT cover, because it measurably does not: a delete
     * under `SET LOCAL session_replication_role = replica` disables the
     * referential-integrity triggers, and `ON DELETE CASCADE` is implemented BY
     * those triggers -- so a replica-mode teardown still strands render rows.
     * Verified directly against this database. Teardown helpers that bypass
     * triggers therefore still have to delete `representation_renders`
     * themselves (this suite's `clean` does), and every assertion in here is
     * scoped to the invoice it seeded for the same reason.
     */
    test("deleting an invoice takes its render debt with it", async () => {
      const invoice = await seedAcceptedInvoice();
      expect(await readRenders(invoice.id)).toHaveLength(1);

      // The invoice's own children still have to go first: only the render row
      // cascades.
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx
          .delete(electronicInvoiceArtifacts)
          .where(eq(electronicInvoiceArtifacts.invoiceId, invoice.id));
      });
      await db
        .delete(electronicInvoices)
        .where(eq(electronicInvoices.id, invoice.id));

      expect(await readRenders(invoice.id)).toHaveLength(0);
    });
  },
);
