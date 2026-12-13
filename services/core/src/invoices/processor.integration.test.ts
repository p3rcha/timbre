import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import fixtureDocument from "../../test/fixtures/fiscal/fe-complete.json";
import { createDatabase } from "../db/client";
import { createIssuersStore } from "../db/issuers-store";
import {
  accounts,
  electronicInvoiceArtifacts,
  electronicInvoiceEvents,
  electronicInvoiceLines,
  electronicInvoices,
  issuerEnvironmentCredentials,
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
import { encryptCertificate } from "../lib/crypto";
import {
  GENERATED_XML_ARTIFACT,
  HACIENDA_RESPONSE_ARTIFACT,
  SIGNED_XML_ARTIFACT,
} from "./processor";
import { createInvoiceProcessorRepository } from "./repository";

/**
 * Real-Postgres proof for the additions, gated behind
 * RUN_DATABASE_INTEGRATION_TESTS like every other DB integration test here.
 *
 * The state machine's logic is covered exhaustively against fakes in
 * `processor.test.ts`; what only real Postgres can prove is that the migration
 * landed and behaves: the eight new `invoice_status` enum values are storable,
 * the new bookkeeping columns round-trip and are NOT frozen by migration 0002's
 * snapshot-immutability trigger, the compare-and-set transition really is
 * atomic against a stale expectation, the artifact table's
 * `(invoice_id, artifact_type)` unique index makes a re-write a no-op with the
 * SHA-256 preserved, and the events written for the new statuses are accepted
 * by the enum-typed `from_status`/`to_status` columns.
 */

const accountId = "dddddddd-0000-4000-8000-000000000001";
const projectId = "dddddddd-0000-4000-8000-0000000000a1";
const issuerId = "dddddddd-0000-4000-8000-000000000002";
const IDENTIFICATION = "3101123456";
const MASTER_KEY = new Uint8Array(32).fill(9);

const VALID_INPUT: ElectronicInvoiceV44Input =
  electronicInvoiceV44InputSchema.parse(fixtureDocument);
/**
 * `provenance` is empty on purpose: it is written by the invoice service at
 * finalization and read by nothing downstream of it -- this suite seeds rows
 * that are already numbered and frozen, to exercise the worker's transitions.
 */
const CALCULATED: CalculatedInvoiceSnapshot = {
  ...calculateInvoice(VALID_INPUT),
  provenance: [],
};

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true"
    ? describe
    : describe.skip;

describeDatabase(
  "electronic invoice processor persistence integration (requires migrations applied)",
  () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error(
        "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
      );
    }
    const database = createDatabase(databaseUrl);
    const db = database.db;
    const repository = createInvoiceProcessorRepository(db);
    const issuers = createIssuersStore(db);

    let invoiceId = "";

    async function cleanInvoices() {
      const rows = await db
        .select({ id: electronicInvoices.id })
        .from(electronicInvoices)
        .where(eq(electronicInvoices.projectId, projectId));
      const ids = rows.map((row) => row.id);
      if (ids.length === 0) {
        return;
      }
      // The append-only-events trigger correctly forbids ordinary deletes, so
      // teardown scopes a `session_replication_role = replica` to its own
      // transaction, exactly as `repository.integration.test.ts` does.
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx
          .delete(electronicInvoiceEvents)
          .where(inArray(electronicInvoiceEvents.invoiceId, ids));
        await tx
          .delete(electronicInvoiceArtifacts)
          .where(inArray(electronicInvoiceArtifacts.invoiceId, ids));
        await tx
          .delete(electronicInvoiceLines)
          .where(inArray(electronicInvoiceLines.invoiceId, ids));
        await tx
          .delete(electronicInvoices)
          .where(inArray(electronicInvoices.id, ids));
      });
    }

    /** A finalized, numbered invoice sitting at `queued`, ready for the worker. */
    async function seedQueuedInvoice(): Promise<string> {
      const [row] = await db
        .insert(electronicInvoices)
        .values({
          projectId,
          issuerId,
          environment: "sandbox",
          documentType: "FE",
          status: "queued",
          branchCode: "001",
          terminalCode: "00001",
          clave: VALID_INPUT.clave,
          numeroConsecutivo: VALID_INPUT.numeroConsecutivo,
          consecutive: 1,
          emissionDate: new Date("2026-07-22T20:30:00Z"),
          totalComprobante: CALCULATED.totalComprobante,
          currency: "CRC",
          inputSnapshot: VALID_INPUT,
          calculatedSnapshot: CALCULATED,
          finalizedAt: new Date(),
        })
        .returning({ id: electronicInvoices.id });

      if (!row) {
        throw new Error("seed invoice insert returned no row");
      }
      return row.id;
    }

    beforeAll(async () => {
      await cleanInvoices();
      await db
        .delete(issuerEnvironmentCredentials)
        .where(eq(issuerEnvironmentCredentials.issuerId, issuerId));
      await db.delete(issuerProfiles).where(eq(issuerProfiles.id, issuerId));
      await db.delete(projects).where(eq(projects.id, projectId));
      await db.delete(accounts).where(eq(accounts.id, accountId));

      await db.insert(accounts).values({ id: accountId, name: "Processor IT" });
      await db.insert(projects).values({
        id: projectId,
        accountId,
        name: "Processor IT project",
        webhookUrl: "https://example.test/hook",
        environment: "sandbox",
        rateLimit: 1000,
      });
      await db.insert(issuerProfiles).values({
        id: issuerId,
        accountId,
        identification: IDENTIFICATION,
        tradeName: "Processor IT Issuer",
        certificateP12: await encryptCertificate(
          new TextEncoder().encode("not-a-real-cert"),
          MASTER_KEY,
        ),
        certificatePassword: Buffer.from(
          await encryptCertificate(
            new TextEncoder().encode("cert-password"),
            MASTER_KEY,
          ),
        ).toString("base64"),
        active: true,
      });
    });

    beforeEach(async () => {
      await cleanInvoices();
      invoiceId = await seedQueuedInvoice();
    });

    test("the worker-facing load reads the frozen snapshot and the new bookkeeping columns", async () => {
      const row = await repository.loadForProcessing(invoiceId);

      expect(row).not.toBeNull();
      expect(row?.status).toBe("queued");
      expect(row?.issuerId).toBe(issuerId);
      expect(row?.environment).toBe("sandbox");
      expect(row?.clave).toBe(VALID_INPUT.clave);
      expect(row?.input?.emisor.identificacion.numero).toBe(IDENTIFICATION);
      expect(row?.calculated?.totalComprobante).toBe(
        CALCULATED.totalComprobante,
      );
      expect(row?.attempts).toBe(0);
      expect(row?.pollAttempts).toBe(0);
      expect(row?.nextAttemptAt).toBeNull();
      expect(row?.retryFromStatus).toBeNull();
    });

    test("every new enum value is storable and the whole walk to accepted persists", async () => {
      const walk = [
        ["queued", "generated"],
        ["generated", "signed"],
        ["signed", "submitted"],
        ["submitted", "processing"],
        ["processing", "accepted"],
      ] as const;

      for (const [from, to] of walk) {
        const updated = await repository.transition({
          invoiceId,
          from,
          to,
          eventType: to,
          detail: { step: to },
        });
        expect(updated?.status).toBe(to);
      }

      const [row] = await db
        .select({ status: electronicInvoices.status })
        .from(electronicInvoices)
        .where(eq(electronicInvoices.id, invoiceId));
      expect(row?.status).toBe("accepted");

      const events = await db
        .select({
          eventType: electronicInvoiceEvents.eventType,
          fromStatus: electronicInvoiceEvents.fromStatus,
          toStatus: electronicInvoiceEvents.toStatus,
        })
        .from(electronicInvoiceEvents)
        .where(eq(electronicInvoiceEvents.invoiceId, invoiceId))
        .orderBy(electronicInvoiceEvents.seq);

      expect(events.map((event) => event.toStatus)).toEqual([
        "generated",
        "signed",
        "submitted",
        "processing",
        "accepted",
      ]);
      expect(events[0]?.fromStatus).toBe("queued");
    });

    test("a stale compare-and-set changes nothing and writes no event", async () => {
      await repository.transition({
        invoiceId,
        from: "queued",
        to: "generated",
        eventType: "generated",
      });

      const stale = await repository.transition({
        invoiceId,
        from: "queued",
        to: "generated",
        eventType: "generated",
      });

      expect(stale).toBeNull();
      const events = await db
        .select({ id: electronicInvoiceEvents.id })
        .from(electronicInvoiceEvents)
        .where(eq(electronicInvoiceEvents.invoiceId, invoiceId));
      expect(events).toHaveLength(1);
    });

    test("retry bookkeeping round-trips and is not frozen by the snapshot-immutability trigger", async () => {
      const nextAttemptAt = new Date("2026-07-24T18:00:00.000Z");
      const updated = await repository.transition({
        invoiceId,
        from: "queued",
        to: "retry_pending",
        eventType: "retry_scheduled",
        detail: { stage: "submit", attempts: 2 },
        bookkeeping: {
          attempts: 2,
          pollAttempts: 4,
          nextAttemptAt,
          retryFromStatus: "submitted",
          lastError: "HaciendaTransportError: socket hang up",
        },
      });

      expect(updated?.attempts).toBe(2);
      expect(updated?.pollAttempts).toBe(4);
      expect(updated?.retryFromStatus).toBe("submitted");
      expect(updated?.nextAttemptAt?.toISOString()).toBe(
        nextAttemptAt.toISOString(),
      );

      const [row] = await db
        .select({
          lastError: electronicInvoices.lastError,
          inputSnapshot: electronicInvoices.inputSnapshot,
        })
        .from(electronicInvoices)
        .where(eq(electronicInvoices.id, invoiceId));
      expect(row?.lastError).toBe("HaciendaTransportError: socket hang up");
      // The frozen fiscal snapshot is untouched by worker bookkeeping.
      // Past `draft` the snapshot is always the assembled FE 4.4 input; see
      // `InvoiceInputSnapshot`.
      expect((row?.inputSnapshot as ElectronicInvoiceV44Input).clave).toBe(
        VALID_INPUT.clave,
      );

      // Clearing the retry marker on resume also works on a finalized row.
      const resumed = await repository.transition({
        invoiceId,
        from: "retry_pending",
        to: "submitted",
        eventType: "retry_resumed",
        bookkeeping: { nextAttemptAt: null },
      });
      expect(resumed?.nextAttemptAt).toBeNull();
    });

    test("artifacts are hash-addressed and written at most once per type", async () => {
      const generated = new TextEncoder().encode("<FacturaElectronica/>");
      const signed = new TextEncoder().encode("<signed/>");
      const response = new TextEncoder().encode("<MensajeHacienda/>");

      await repository.saveArtifact(invoiceId, GENERATED_XML_ARTIFACT, generated);
      await repository.saveArtifact(invoiceId, SIGNED_XML_ARTIFACT, signed);
      await repository.saveArtifact(
        invoiceId,
        HACIENDA_RESPONSE_ARTIFACT,
        response,
      );

      // A resumed attempt re-writing the same artifact type is a silent no-op:
      // the ORIGINAL bytes must survive, never be replaced.
      await repository.saveArtifact(
        invoiceId,
        SIGNED_XML_ARTIFACT,
        new TextEncoder().encode("<signed>DIFFERENT</signed>"),
      );

      const stored = await repository.findArtifact(
        invoiceId,
        SIGNED_XML_ARTIFACT,
      );
      expect(new TextDecoder().decode(stored ?? new Uint8Array())).toBe(
        "<signed/>",
      );

      const rows = await db
        .select({
          artifactType: electronicInvoiceArtifacts.artifactType,
          sha256: electronicInvoiceArtifacts.sha256,
        })
        .from(electronicInvoiceArtifacts)
        .where(eq(electronicInvoiceArtifacts.invoiceId, invoiceId));

      expect(rows).toHaveLength(3);
      const signedRow = rows.find(
        (row) => row.artifactType === SIGNED_XML_ARTIFACT,
      );
      expect(signedRow?.sha256).toBe(
        new Bun.CryptoHasher("sha256").update(signed).digest("hex"),
      );
      expect(
        await repository.findArtifact(invoiceId, "not_an_artifact"),
      ).toBeNull();
    });

    test("the worker's issuer lookups read the certificate and credential envelopes", async () => {
      await issuers.upsertEnvironmentCredential(issuerId, {
        environment: "sandbox",
        haciendaUsername: "cpj-3-101-123456@stag.comprobanteselectronicos.go.cr",
        haciendaPassword: await encryptCertificate(
          new TextEncoder().encode("hacienda-password"),
          MASTER_KEY,
        ),
      });

      const profile = await issuers.findIssuerProfileById(issuerId);
      expect(profile?.identification).toBe(IDENTIFICATION);
      expect(profile?.certificateP12.length).toBeGreaterThan(0);
      expect(profile?.certificatePassword.length).toBeGreaterThan(0);

      const credential = await issuers.findEnvironmentCredential(
        issuerId,
        "sandbox",
      );
      expect(credential?.haciendaUsername).toBe(
        "cpj-3-101-123456@stag.comprobanteselectronicos.go.cr",
      );
      expect(credential?.haciendaPassword.length).toBeGreaterThan(0);

      // Isolation: nothing is returned for the other environment.
      expect(
        await issuers.findEnvironmentCredential(issuerId, "production"),
      ).toBeNull();

      await db
        .delete(issuerEnvironmentCredentials)
        .where(
          and(
            eq(issuerEnvironmentCredentials.issuerId, issuerId),
            eq(issuerEnvironmentCredentials.environment, "sandbox"),
          ),
        );
    });
  },
);
