import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import fixtureDocument from "../../test/fixtures/fiscal/fe-complete.json";
import { createCabysStore } from "../cabys/store";
import { createDatabase } from "../db/client";
import { createIssuersStore } from "../db/issuers-store";
import { resetCabysCoupledTables } from "../testing/cabys-reset";
import { rejectionOf } from "../testing/expect-rejection";
import {
  accounts,
  cabysCatalogVersions,
  cabysCodes,
  electronicInvoiceEvents,
  electronicInvoiceLines,
  electronicInvoices,
  issuerProfiles,
  projects,
  sequences,
} from "../db/schema";
import type { ElectronicInvoiceV44Input } from "../fiscal/v4.4/invoice-schema";
import type { ReceiverValidationResult } from "../fiscal/v4.4/receiver";
import type { TimbreDocumentType } from "../fiscal/numbering";
import {
  createInvoiceProcessorRepository,
  createInvoiceRepository,
} from "./repository";
import { saleInvoiceSchema, type SaleInvoiceInput } from "./sale-schema";
import {
  createInvoiceService,
  InvoiceServiceError,
  type CreateInvoiceCommand,
} from "./service";

/**
 * Real-Postgres integration test for the invoice repository + service. Gated
 * behind RUN_DATABASE_INTEGRATION_TESTS like the other DB integration tests. It
 * proves the things a mocked test cannot: the numbering-and-freeze transaction
 * actually advances the `sequences` row, the immutability trigger
 * rejects any post-finalization snapshot rewrite, the events table is
 * append-only, project-scoped idempotency is enforced by the real partial
 * unique index, and a concurrent same-key finalize race consumes exactly one
 * consecutive.
 */

const accountId = "cccccccc-0000-4000-8000-000000000001";
const projectA = "cccccccc-0000-4000-8000-0000000000a1";
const projectB = "cccccccc-0000-4000-8000-0000000000b1";
const issuerId = "cccccccc-0000-4000-8000-000000000002";
const IDENTIFICATION = "3101123456";
const CATALOG_VERSION_ID = "cccccccc-0000-4000-8000-000000000003";
/** A 13% goods code. 2 x 5000 = 10000, +13% = 11300. */
const HARINA_CABYS = "2312000000300";
const SALE_TOTAL = "11300.00000";

/**
 * A sale-shaped document: identity blocks lifted from the repository's
 * complete FE fixture, and one line whose tax is checkable by hand.
 */
const VALID_INPUT: SaleInvoiceInput = saleInvoiceSchema.parse({
  proveedorSistemas: fixtureDocument.proveedorSistemas,
  codigoActividadEmisor: fixtureDocument.codigoActividadEmisor,
  emisor: fixtureDocument.emisor,
  receptor: fixtureDocument.receptor,
  condicionVenta: "01",
  lines: [
    {
      lineNumber: 1,
      cabys: HARINA_CABYS,
      detail: "Harina de arroz",
      quantity: "2",
      unitOfMeasure: "Unid",
      unitPrice: "5000",
    },
  ],
});

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true"
    ? describe
    : describe.skip;

function validReceiver(): ReceiverValidationResult {
  return { status: "valid", source: "registry", checkedAt: new Date().toISOString() };
}

/** Walk an error's `cause` chain (drizzle wraps the Postgres error) into one string. */
function messageChain(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(" | ");
}

async function expectRejectsMatching(
  operation: Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  let error: unknown;
  try {
    await operation;
  } catch (caught) {
    error = caught;
  }
  if (error === undefined) {
    throw new Error("expected the operation to be rejected");
  }
  expect(messageChain(error)).toMatch(pattern);
}

/**
 * The consecutive group of a `numeroConsecutivo`: its last 10 digits (the
 * first ten are branch, terminal and document type -- see `fiscal/numbering.ts`).
 * Asserts the whole 20-digit shape first, so a malformed number fails as a
 * malformed number rather than as an off-by-one in whatever compared it.
 */
function consecutiveOf(numeroConsecutivo: string | null): number {
  expect(numeroConsecutivo).toMatch(/^\d{20}$/);
  return Number(String(numeroConsecutivo).slice(-10));
}

describeDatabase(
  "electronic invoice repository integration (requires migrations applied)",
  () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error(
        "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
      );
    }
    const database = createDatabase(databaseUrl);
    const db = database.db;
    const repository = createInvoiceRepository(db);
    // The REAL catalog store over a real, seeded version: the catalog pin this
    // suite asserts is a foreign key, so a fabricated version id would fail
    // for the wrong reason and prove nothing about the pin.
    const cabysStore = createCabysStore(db);

    const enqueued: string[] = [];
    function makeService(
      overrides: {
        policy?: "required" | "best_effort" | "disabled";
        validateReceiver?: () => Promise<ReceiverValidationResult>;
        securityCode?: () => string;
      } = {},
    ) {
      return createInvoiceService({
        repository,
        receiverValidationPolicy: overrides.policy ?? "best_effort",
        validateReceiver:
          overrides.validateReceiver ?? (async () => validReceiver()),
        enqueueInvoice: async (invoiceId: string) => {
          enqueued.push(invoiceId);
        },
        cabysStore,
        loadIssuerTaxProfile: async () => ({ regime: "normal" }),
        // No document in this suite claims an exoneration, so any call here is
        // a defect in the code under test rather than a case to model.
        exonerationClient: {
          lookup: async () => {
            throw new Error(
              "no document in this suite carries an exoneration authorization",
            );
          },
        },
        now: () => new Date("2026-07-22T20:30:00Z"),
        securityCode: overrides.securityCode ?? (() => "00000000"),
      });
    }

    function command(
      overrides: Partial<CreateInvoiceCommand> = {},
    ): CreateInvoiceCommand {
      return {
        issuerId,
        branchCode: "001",
        terminalCode: "00001",
        documentType: "FE" as TimbreDocumentType,
        finalize: false,
        invoice: VALID_INPUT,
        ...overrides,
      };
    }

    async function cleanInvoices() {
      const rows = await db
        .select({ id: electronicInvoices.id })
        .from(electronicInvoices)
        .where(inArray(electronicInvoices.projectId, [projectA, projectB]));
      const ids = rows.map((row) => row.id);
      if (ids.length === 0) {
        return;
      }
      // The append-only-events trigger correctly forbids ordinary deletes, so
      // test teardown temporarily bypasses row-level triggers for its own
      // connection via `session_replication_role = replica` (SET LOCAL keeps it
      // scoped to this transaction).
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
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
    }

    async function resetSequence(terminalCode: string) {
      await db
        .delete(sequences)
        .where(
          and(
            eq(sequences.issuerId, issuerId),
            eq(sequences.terminalCode, terminalCode),
          ),
        );
      await db.insert(sequences).values({
        issuerId,
        environment: "sandbox",
        branchCode: "001",
        terminalCode,
        documentType: "FE",
        nextConsecutiveNumber: 1,
      });
    }

    /**
     * One active catalog version covering the emission date, holding the
     * single code this suite sells.
     *
     * The catalog is replaced wholesale rather than added to, following the
     * `cabys/*.integration.test.ts` convention: `resolveVersion` answers with
     * the LATEST active version on or before the date, so a version another
     * suite left behind would silently win the lookup and this suite would
     * fail with `cabys_unknown` for reasons that have nothing to do with the
     * repository. Deleting requires the invoices to go first -- an invoice
     * pins its version by foreign key, which is the point of the pin.
     */
    async function seedCatalog() {
      // Total reset via the shared helper: gate runs and
      // other suites leave invoices pinning versions; a catalog-only wipe
      // dies on the FK instead of reporting the real cause.
      await resetCabysCoupledTables(db);
      await db.insert(cabysCatalogVersions).values({
        id: CATALOG_VERSION_ID,
        sourceUri: "test://invoice-repository-integration",
        sourceSha256: "invoice-repository-integration",
        effectiveFrom: "2026-01-01",
        codeCount: 1,
        active: true,
      });
      await db.insert(cabysCodes).values({
        versionId: CATALOG_VERSION_ID,
        code: HARINA_CABYS,
        description: "Harina de arroz",
        rate: "13.00",
        isService: false,
        status: "",
        categories: [],
      });
    }

    beforeAll(async () => {
      await cleanInvoices();
      await seedCatalog();
      await db.delete(sequences).where(eq(sequences.issuerId, issuerId));
      await db.delete(issuerProfiles).where(eq(issuerProfiles.id, issuerId));
      await db
        .delete(projects)
        .where(inArray(projects.id, [projectA, projectB]));
      await db.delete(accounts).where(inArray(accounts.id, [accountId]));

      await db.insert(accounts).values({ id: accountId, name: "Invoice IT" });
      await db.insert(projects).values([
        {
          id: projectA,
          accountId,
          name: "Project A",
          webhookUrl: "https://example.test/hook",
          environment: "sandbox",
          rateLimit: 1000,
        },
        {
          id: projectB,
          accountId,
          name: "Project B",
          webhookUrl: "https://example.test/hook",
          environment: "sandbox",
          rateLimit: 1000,
        },
      ]);
      await db.insert(issuerProfiles).values({
        id: issuerId,
        accountId,
        identification: IDENTIFICATION,
        tradeName: "Invoice IT Issuer",
        certificateP12: new TextEncoder().encode("not-a-real-cert"),
        certificatePassword: "not-a-real-password",
        active: true,
      });
      await resetSequence("00001");
      await resetSequence("00002");
      await resetSequence("00003");
      await resetSequence("00004");
      await resetSequence("00005");
    });

    beforeEach(async () => {
      enqueued.length = 0;
      await cleanInvoices();
    });

    // Without this, every invoice this suite wrote keeps a foreign key on the
    // catalog version above, and the next suite that replaces the catalog
    // fails on a constraint it did nothing to earn.
    afterAll(cleanInvoices);

    test("direct create+finalize persists a numbered, frozen snapshot with lines and events", async () => {
      await resetSequence("00001");
      const service = makeService();
      const result = await service.createInvoice(
        projectA,
        command({ finalize: true, terminalCode: "00001" }),
        null,
      );

      expect(result.invoice.status).toBe("queued");
      expect(result.invoice.clave).toMatch(/^\d{50}$/);
      expect(result.invoice.numeroConsecutivo).toMatch(/^\d{20}$/);
      expect(enqueued).toEqual([result.invoice.id]);

      const [row] = await db
        .select()
        .from(electronicInvoices)
        .where(eq(electronicInvoices.id, result.invoice.id));
      expect(row?.calculatedSnapshot).not.toBeNull();
      expect(row?.currency).toBe("CRC");
      // The authoritative Clave was merged into the stored input snapshot,
      // which past `draft` is always the assembled FE 4.4 input.
      expect(
        (row?.inputSnapshot as ElectronicInvoiceV44Input).clave,
      ).toBe(result.invoice.clave ?? "");
      expect(row?.numeroConsecutivo).toBe(result.invoice.numeroConsecutivo);
      // The catalog version that produced the tax is pinned on the row, by a
      // real foreign key to a real version.
      expect(row?.cabysCatalogVersionId).toBe(CATALOG_VERSION_ID);
      expect(row?.totalComprobante).toBe(SALE_TOTAL);
      // The provenance rides inside the frozen snapshot, so the existing
      // immutability trigger covers it with no column of its own.
      expect(row?.calculatedSnapshot?.provenance).toHaveLength(1);
      expect(row?.calculatedSnapshot?.provenance[0]?.rule).toBe("R-RATE-13");

      const lines = await db
        .select()
        .from(electronicInvoiceLines)
        .where(eq(electronicInvoiceLines.invoiceId, result.invoice.id));
      expect(lines.length).toBe(VALID_INPUT.lines.length);
      expect(lines[0]?.codigoCabys).toBe(HARINA_CABYS);

      const events = await db
        .select({ type: electronicInvoiceEvents.eventType })
        .from(electronicInvoiceEvents)
        .where(eq(electronicInvoiceEvents.invoiceId, result.invoice.id))
        .orderBy(electronicInvoiceEvents.seq);
      expect(events.map((event) => event.type)).toEqual([
        "created",
        "finalized",
        "queued",
      ]);

      // The sequence advanced by exactly one.
      const [seq] = await db
        .select({ next: sequences.nextConsecutiveNumber })
        .from(sequences)
        .where(
          and(
            eq(sequences.issuerId, issuerId),
            eq(sequences.terminalCode, "00001"),
          ),
        );
      expect(seq?.next).toBe(2);
    });

    test("the frozen fiscal snapshot is immutable at the database level", async () => {
      await resetSequence("00002");
      const service = makeService();
      const { invoice } = await service.createInvoice(
        projectA,
        command({ finalize: true, terminalCode: "00002" }),
        null,
      );

      // Any attempt to rewrite the frozen snapshot columns is rejected by the
      // trigger, even the total.
      await expectRejectsMatching(
        Promise.resolve(
          db
            .update(electronicInvoices)
            .set({ totalComprobante: "1.00000" })
            .where(eq(electronicInvoices.id, invoice.id)),
        ),
        /immutable/i,
      );

      await expectRejectsMatching(
        Promise.resolve(
          db
            .update(electronicInvoices)
            .set({ clave: "0".repeat(50) })
            .where(eq(electronicInvoices.id, invoice.id)),
        ),
        /immutable/i,
      );

      // The total is unchanged: the rejected update never took effect.
      const [row] = await db
        .select({ total: electronicInvoices.totalComprobante })
        .from(electronicInvoices)
        .where(eq(electronicInvoices.id, invoice.id));
      expect(row?.total).toBe(invoice.totalComprobante);
    });

    test("a sequence moved backwards cannot file a second document under the same NumeroConsecutivo", async () => {
      // The row lock in `allocateNumbering` is the first line of defence and
      // holds under contention. This pins the second one:
      // anything that hands the same consecutive out twice -- a lost lock, a
      // sequence restored from an older backup -- is refused by the database
      // before a second document can be filed under a number Hacienda already
      // holds, because a fiscal collision cannot be un-filed.
      await resetSequence("00006");
      const service = makeService();
      const first = await service.createInvoice(
        projectA,
        command({ finalize: true, terminalCode: "00006" }),
        null,
      );
      expect(consecutiveOf(first.invoice.numeroConsecutivo)).toBe(1);

      // A different security code, as in production where it is random: the
      // second Clave is a new string, so `electronic_invoices_clave_unique`
      // cannot see the collision. Only the consecutive repeats.
      await resetSequence("00006");
      await expectRejectsMatching(
        makeService({ securityCode: () => "11111111" }).createInvoice(
          projectA,
          command({ finalize: true, terminalCode: "00006" }),
          null,
        ),
        /electronic_invoices_issuer_env_numero_consecutivo_unique/,
      );

      // The refusal rolled the whole finalize back: one document holds the
      // number, and the sequence did not advance past the rejected attempt.
      const holders = await db
        .select({ id: electronicInvoices.id })
        .from(electronicInvoices)
        .where(
          eq(
            electronicInvoices.numeroConsecutivo,
            String(first.invoice.numeroConsecutivo),
          ),
        );
      expect(holders.map((row) => row.id)).toEqual([first.invoice.id]);
    });

    test("the lifecycle event log is append-only", async () => {
      await resetSequence("00003");
      const service = makeService();
      const { invoice } = await service.createInvoice(
        projectA,
        command({ finalize: true, terminalCode: "00003" }),
        null,
      );

      await expectRejectsMatching(
        Promise.resolve(
          db
            .delete(electronicInvoiceEvents)
            .where(eq(electronicInvoiceEvents.invoiceId, invoice.id)),
        ),
        /append-only/i,
      );

      await expectRejectsMatching(
        Promise.resolve(
          db
            .update(electronicInvoiceEvents)
            .set({ eventType: "tampered" })
            .where(eq(electronicInvoiceEvents.invoiceId, invoice.id)),
        ),
        /append-only/i,
      );
    });

    test("idempotency is project-scoped and enforced by the real unique index", async () => {
      const service = makeService();
      const key = "aaaa1111-b6f5-4e7d-8a1a-126263f079fb";

      const first = await service.createInvoice(projectA, command(), key);
      const replay = await service.createInvoice(projectA, command(), key);
      expect(replay.replay).toBe(true);
      expect(replay.invoice.id).toBe(first.invoice.id);

      // A different body under the same key is rejected -- by the service,
      // before the unique index is ever reached: `createInvoice` finds the
      // winning row through `findByIdempotencyKey` and
      // `assertFingerprintMatches` refuses it as an `idempotency_conflict`,
      // so no second insert is attempted. What this pins is that a changed
      // body is never served back as a replay of the first one.
      // (`rejectionOf` rather than `.rejects.toThrow()` throughout this file --
      // see `testing/expect-rejection.ts`.)
      expect(
        await rejectionOf(
          service.createInvoice(projectA, command({ branchCode: "002" }), key),
        ),
      ).toBeInstanceOf(Error);

      // The same key in another project is independent.
      const other = await service.createInvoice(projectB, command(), key);
      expect(other.replay).toBe(false);
      expect(other.invoice.id).not.toBe(first.invoice.id);
    });

    test("environment isolation reads the project's fixed environment", async () => {
      const service = makeService();
      await expect(
        service.createInvoice(
          projectA,
          command({ environment: "production" }),
          null,
        ),
      ).rejects.toThrow(/environment/i);
    });

    test("readDocumentAllowance never bounds sandbox, even when the account has a real limit", async () => {
      await db
        .update(accounts)
        .set({ monthlyDocumentLimit: 5 })
        .where(eq(accounts.id, accountId));
      try {
        const allowance = await repository.readDocumentAllowance(projectA);
        expect(allowance.environment).toBe("sandbox");
        expect(allowance.limit).toBeNull();
      } finally {
        await db
          .update(accounts)
          .set({ monthlyDocumentLimit: null })
          .where(eq(accounts.id, accountId));
      }
    });

    test("readDocumentAllowance reports the account's real limit for a production project", async () => {
      const projectC = "cccccccc-0000-4000-8000-0000000000c1";
      await db.insert(projects).values({
        id: projectC,
        accountId,
        name: "Project C",
        webhookUrl: "https://example.test/hook",
        environment: "production",
        rateLimit: 1000,
      });
      await db
        .update(accounts)
        .set({ monthlyDocumentLimit: 5 })
        .where(eq(accounts.id, accountId));
      try {
        const allowance = await repository.readDocumentAllowance(projectC);
        expect(allowance.environment).toBe("production");
        expect(allowance.limit).toBe(5);
      } finally {
        await db
          .update(accounts)
          .set({ monthlyDocumentLimit: null })
          .where(eq(accounts.id, accountId));
        await db.delete(projects).where(eq(projects.id, projectC));
      }
    });

    test("finalizing a draft advances the sequence and freezes the snapshot", async () => {
      await resetSequence("00004");
      const service = makeService();
      const draft = await service.createInvoice(
        projectA,
        command({ terminalCode: "00004" }),
        null,
      );
      expect(draft.invoice.status).toBe("draft");

      const finalized = await service.finalizeInvoice(
        projectA,
        draft.invoice.id,
      );
      expect(finalized.invoice.status).toBe("queued");
      expect(finalized.invoice.clave).toMatch(/^\d{50}$/);

      const [seq] = await db
        .select({ next: sequences.nextConsecutiveNumber })
        .from(sequences)
        .where(
          and(
            eq(sequences.issuerId, issuerId),
            eq(sequences.terminalCode, "00004"),
          ),
        );
      expect(seq?.next).toBe(2);
    });

    test("a concurrent same-key create+finalize race consumes exactly one consecutive", async () => {
      await resetSequence("00001");
      const service = makeService();
      const key = "bbbb2222-b6f5-4e7d-8a1a-126263f079fb";

      const [a, b] = await Promise.allSettled([
        service.createInvoice(
          projectA,
          command({ finalize: true, terminalCode: "00001" }),
          key,
        ),
        service.createInvoice(
          projectA,
          command({ finalize: true, terminalCode: "00001" }),
          key,
        ),
      ]);

      expect(a.status).toBe("fulfilled");
      expect(b.status).toBe("fulfilled");
      if (a.status !== "fulfilled" || b.status !== "fulfilled") {
        throw new Error("both concurrent creates should resolve");
      }
      // Both observers see the same single invoice.
      expect(a.value.invoice.id).toBe(b.value.invoice.id);
      const replays = [a.value.replay, b.value.replay].filter(Boolean);
      expect(replays.length).toBe(1);

      // Exactly one row exists for the key, and the sequence advanced by one.
      const rows = await db
        .select({ id: electronicInvoices.id })
        .from(electronicInvoices)
        .where(
          and(
            eq(electronicInvoices.projectId, projectA),
            eq(electronicInvoices.idempotencyKey, key),
          ),
        );
      expect(rows.length).toBe(1);

      const [seq] = await db
        .select({ next: sequences.nextConsecutiveNumber })
        .from(sequences)
        .where(
          and(
            eq(sequences.issuerId, issuerId),
            eq(sequences.terminalCode, "00001"),
          ),
        );
      expect(seq?.next).toBe(2);
    });
    /**
     * The assertion that separates an inconvenience from a fiscal defect.
     *
     * Consecutive numbering is legally gapless. `sequences` is keyed on
     * (issuer, environment, branch, terminal, docType), so as long as
     * deactivating a taxpayer deletes NOTHING, a deactivate-then-reactivate
     * cycle keeps counting where it left off. If any part of this feature ever
     * grows a cascade -- dropping the profile, its branches, its terminals or
     * the sequence row itself -- the taxpayer restarts at 1 over numbers it has
     * already filed, and this test is what fails.
     *
     * It also pins the refusal in between: `resolveInvoiceContext` requires
     * `active = true`, so an inactive taxpayer cannot file. That was already
     * true before deactivation had a route; it is asserted here so a later
     * change to the listing or the resolver cannot quietly undo it.
     */
    test("a taxpayer deactivated and brought back resumes its consecutives instead of restarting them", async () => {
      await resetSequence("00005");
      const issuers = createIssuersStore(db);
      const service = makeService();

      try {
        const first = await service.createInvoice(
          projectA,
          command({ finalize: true, terminalCode: "00005" }),
          null,
        );
        const firstConsecutive = consecutiveOf(first.invoice.numeroConsecutivo);
        expect(firstConsecutive).toBe(1);

        const deactivated = await issuers.deactivateIssuerProfile(
          accountId,
          issuerId,
        );
        expect(deactivated?.active).toBe(false);

        // Refused cleanly and by name -- not a crash, and not an empty result
        // that a caller could read as "no such project".
        let refusal: unknown;
        try {
          await service.createInvoice(
            projectA,
            command({ finalize: true, terminalCode: "00005" }),
            null,
          );
        } catch (caught) {
          refusal = caught;
        }
        expect(refusal).toBeInstanceOf(InvoiceServiceError);
        expect((refusal as InvoiceServiceError).code).toBe("issuer_not_found");

        // Nothing was consumed by the refusal either: a rejected filing must
        // not burn a consecutive, or the gap it leaves is the same defect from
        // the other direction.
        const [duringDeactivation] = await db
          .select({ next: sequences.nextConsecutiveNumber })
          .from(sequences)
          .where(
            and(
              eq(sequences.issuerId, issuerId),
              eq(sequences.terminalCode, "00005"),
            ),
          );
        expect(duringDeactivation?.next).toBe(2);

        const reactivated = await issuers.activateIssuerProfileWithinAllowance(
          accountId,
          issuerId,
        );
        expect(reactivated?.active).toBe(true);

        const second = await service.createInvoice(
          projectA,
          command({ finalize: true, terminalCode: "00005" }),
          null,
        );
        const secondConsecutive = consecutiveOf(
          second.invoice.numeroConsecutivo,
        );

        // No reset and no gap: exactly the next number.
        expect(secondConsecutive).toBe(firstConsecutive + 1);

        // And there is still exactly ONE sequence row for this key, carrying
        // the counter that produced both documents. A row recreated by a
        // cascade would be back at its default and would have numbered the
        // second document 1.
        const rows = await db
          .select({ next: sequences.nextConsecutiveNumber })
          .from(sequences)
          .where(
            and(
              eq(sequences.issuerId, issuerId),
              eq(sequences.terminalCode, "00005"),
            ),
          );
        expect(rows).toHaveLength(1);
        expect(rows[0]?.next).toBe(3);
      } finally {
        // Leave the fixture issuer usable for every other test in the suite,
        // whatever happened above.
        await db
          .update(issuerProfiles)
          .set({ active: true })
          .where(eq(issuerProfiles.id, issuerId));
      }
    });

    /**
     * RLS phase 2: every `db.transaction` call site in `repository.ts` must
     * route through `withTenant`, which sets `app.account_id` before running
     * its body. There is no cross-session way to observe a transaction-local
     * GUC from outside the transaction that set it (Postgres does not expose
     * custom-namespace settings via `pg_stat_activity`), so each test below
     * opens its OWN fresh connection (its own `createDatabase`, never the
     * shared module-level `db`) and checks `current_setting('app.account_id',
     * true)` on that same connection before and after the call. Postgres
     * creates a session-level placeholder for a custom-namespace GUC the
     * first time anything sets it (see `tenant-scope.integration.test.ts`) --
     * before that, `current_setting(..., true)` returns `null`; after, it
     * returns `""` (the placeholder's default, once the transaction that set
     * it commits). A fresh connection that never went through `withTenant`
     * stays `null` forever. This distinguishes "this call site scoped a
     * transaction" from "this call site touched Postgres at all" without
     * needing the `timbre_app` role that RLS requires.
     */
    describe("each repository call site scopes its transaction via withTenant", () => {
      async function accountIdPlaceholderExists(
        freshDb: ReturnType<typeof createDatabase>["db"],
      ): Promise<boolean> {
        const [row] = await freshDb.execute(
          sql`select current_setting('app.account_id', true) as value`,
        );
        return (row as { value: string | null }).value !== null;
      }

      /**
       * Building `FinalizeInvoicePersistence` (the authoritative,
       * post-derivation shape `createFinalized`/`finalizeDraft` require) by
       * hand would duplicate `prepareFinalization`'s own derivation logic.
       * Driving these through `createInvoiceService` instead -- the only real
       * caller of those two repository methods -- exercises the exact
       * production call graph: `createInvoice({finalize:true})` calls
       * `createFinalized` then (via `enqueueBestEffort`) `markQueued` in the
       * same request, and `finalizeInvoice` calls `finalizeDraft` then
       * `markQueued` the same way. `transition` and `downloadArtifact` have
       * no such derivation dependency, so those two are still exercised
       * directly at the repository/processor-repository layer.
       */
      function makeServiceFor(repo: ReturnType<typeof createInvoiceRepository>) {
        return createInvoiceService({
          repository: repo,
          receiverValidationPolicy: "best_effort",
          validateReceiver: async () => validReceiver(),
          enqueueInvoice: async () => {},
          cabysStore,
          loadIssuerTaxProfile: async () => ({ regime: "normal" }),
          exonerationClient: {
            lookup: async () => {
              throw new Error(
                "no document in this suite carries an exoneration authorization",
              );
            },
          },
          now: () => new Date("2026-07-22T20:30:00Z"),
          securityCode: () => "00000000",
        });
      }

      test("insertDraft", async () => {
        const fresh = createDatabase(process.env.DATABASE_URL!);
        try {
          expect(await accountIdPlaceholderExists(fresh.db)).toBe(false);
          const freshService = makeServiceFor(createInvoiceRepository(fresh.db));
          await freshService.createInvoice(
            projectA,
            command({ finalize: false, terminalCode: "00002" }),
            null,
          );
          expect(await accountIdPlaceholderExists(fresh.db)).toBe(true);
        } finally {
          await fresh.close();
        }
      });

      test("createFinalized (direct create-and-finalize path, plus the markQueued it triggers)", async () => {
        await resetSequence("00002");
        const fresh = createDatabase(process.env.DATABASE_URL!);
        try {
          expect(await accountIdPlaceholderExists(fresh.db)).toBe(false);
          const freshService = makeServiceFor(createInvoiceRepository(fresh.db));
          await freshService.createInvoice(
            projectA,
            command({ finalize: true, terminalCode: "00002" }),
            null,
          );
          expect(await accountIdPlaceholderExists(fresh.db)).toBe(true);
        } finally {
          await fresh.close();
        }
      });

      test("finalizeDraft (finalizing an existing draft, plus the markQueued it triggers)", async () => {
        await resetSequence("00003");
        const draft = await repository.insertDraft({
          projectId: projectA,
          issuerId,
          environment: "sandbox",
          documentType: "FE",
          branchCode: "001",
          terminalCode: "00003",
          idempotencyKey: null,
          requestFingerprint: "tenant-scope-finalizeDraft-setup",
          input: VALID_INPUT,
        });

        const fresh = createDatabase(process.env.DATABASE_URL!);
        try {
          expect(await accountIdPlaceholderExists(fresh.db)).toBe(false);
          const freshService = makeServiceFor(createInvoiceRepository(fresh.db));
          await freshService.finalizeInvoice(projectA, draft.id);
          expect(await accountIdPlaceholderExists(fresh.db)).toBe(true);
        } finally {
          await fresh.close();
        }
      });

      test("downloadArtifact", async () => {
        await resetSequence("00005");
        const service = makeService();
        const created = await service.createInvoice(
          projectA,
          command({ finalize: true, terminalCode: "00005" }),
          null,
        );
        const processorRepo = createInvoiceProcessorRepository(db);
        await processorRepo.saveArtifact(
          created.invoice.id,
          "representation_pdf",
          new TextEncoder().encode("not-a-real-pdf"),
        );

        const fresh = createDatabase(process.env.DATABASE_URL!);
        try {
          expect(await accountIdPlaceholderExists(fresh.db)).toBe(false);
          const freshRepo = createInvoiceRepository(fresh.db);
          await freshRepo.downloadArtifact(
            projectA,
            created.invoice.id,
            "representation_pdf",
          );
          expect(await accountIdPlaceholderExists(fresh.db)).toBe(true);
        } finally {
          await fresh.close();
        }
      });

      test("transition", async () => {
        await resetSequence("00001");
        const service = makeService();
        const created = await service.createInvoice(
          projectA,
          command({ finalize: true, terminalCode: "00001" }),
          null,
        );

        const fresh = createDatabase(process.env.DATABASE_URL!);
        try {
          expect(await accountIdPlaceholderExists(fresh.db)).toBe(false);
          const freshProcessorRepo = createInvoiceProcessorRepository(fresh.db);
          await freshProcessorRepo.transition({
            invoiceId: created.invoice.id,
            from: "queued",
            to: "accepted",
            eventType: "accepted",
          });
          expect(await accountIdPlaceholderExists(fresh.db)).toBe(true);
        } finally {
          await fresh.close();
        }
      });
    });
  },
);
