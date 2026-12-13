import { createHash } from "node:crypto";

import { and, asc, eq, inArray, lte } from "drizzle-orm";

import type { CoreDatabase } from "../db/client";
import {
  electronicInvoiceArtifacts,
  electronicInvoices,
  issuerBranding,
  representationRenders,
  type IssuerBrandingRow,
} from "../db/schema";
import type { NumberingTransaction } from "../fiscal/numbering";
import type { CalculatedInvoiceSnapshot } from "../fiscal/v4.4/calculator";
import type { ElectronicInvoiceV44Input } from "../fiscal/v4.4/invoice-schema";
import type { RenderableDocumentType } from "../fiscal/v4.4/xml-generator";
import { artifactLinks } from "../invoices/artifacts";
import { appendInvoiceEvent, loadWebhookInvoice } from "../invoices/events";
import type { WebhookArtifactLink } from "../webhooks/outbox";

/**
 * Drizzle-backed persistence for the representation outbox: the
 * transaction-bound enqueue and the render worker's claim/record store.
 *
 * `representation_renders` is the queue, not a pointer to one. A `queue.add`
 * writes to Redis and cannot join the Postgres transaction that accepts an
 * invoice, so an accepted invoice could end up owing a render nobody recorded.
 * This is the same call `webhooks/delivery.ts` made for the same reason:
 * `claimDue`'s `FOR UPDATE SKIP LOCKED` is the concurrency control, which keeps
 * the durable outbox and the work list one transactional object.
 */

/** One render owed, as handed to a worker that has just claimed it. */
export interface DueRender {
  id: string;
  invoiceId: string;
  /** Attempts consumed BEFORE this one, so the worker records `attempts + 1`. */
  attempts: number;
}

export interface RenderStore {
  claimDue(limit: number, now: Date, leaseMs: number): Promise<DueRender[]>;
  markRendered(id: string): Promise<void>;
  markFailed(
    id: string,
    error: string,
    nextAttemptAt: Date | null,
    attempts: number,
  ): Promise<void>;
}

/**
 * Everything the renderer needs about one accepted document, read back from the
 * row. The three snapshot-shaped fields are nullable because the columns are:
 * only a finalized invoice has a clave, a frozen input and a frozen
 * calculation. The runner treats a missing one as a render failure rather than
 * asserting it away, because unlike the fiscal worker this code can be handed
 * any row the outbox names.
 */
export interface RenderableInvoice {
  id: string;
  documentType: RenderableDocumentType;
  clave: string | null;
  numeroConsecutivo: string | null;
  document: ElectronicInvoiceV44Input | null;
  snapshot: CalculatedInvoiceSnapshot | null;
  branding: IssuerBrandingRow | null;
}

/**
 * The event appended to an invoice whose render budget ran out.
 *
 * `electronic_invoice_events.event_type` is plain `text`, so this needed no
 * migration -- and `webhookTypeForEvent` does not know it, so it fans nothing
 * out to subscribers. It exists because the aggregate count in the ops summary
 * answers "how many documents will never get a PDF" and an integrator needs to
 * know *which*.
 */
export const REPRESENTATION_FAILED_EVENT = "representation_failed";

/**
 * The event appended when the representation is stored. Published as the
 * `invoice.representation_ready` webhook, because `invoice.accepted` is sent
 * before the PDF exists: an integrator waiting to forward the PDF to its
 * buyer needs a signal that fires when there is something to forward.
 */
export const REPRESENTATION_READY_EVENT = "representation_ready";

/**
 * `representation_renders.status` for a document whose account did not
 * include PDFs when it was accepted. Terminal, and never claimed.
 */
export const RENDER_NOT_ENABLED_STATUS = "not_enabled";

/**
 * Every write the render runner is allowed to make, and — as in
 * `webhooks/delivery.ts`'s `WebhookDeliveryRepository` — the interesting part
 * is what is absent. There is no status write and no `transition`. A renderer
 * that fails forever can accumulate attempts on its own outbox row, and append
 * one exhaustion event to the invoice's log, and nothing else: a document
 * Hacienda accepted stays `accepted` whatever happens in here, and that is
 * structural rather than a convention the runner is trusted to honour.
 *
 * `recordExhaustion` is the one addition, and it is deliberately an APPEND to
 * an append-only log rather than a write to `electronic_invoices` -- it moves
 * no fiscal state and cannot, because nothing here can reach a status column.
 */
export interface RenderRepository {
  loadForRender(invoiceId: string): Promise<RenderableInvoice | null>;
  /**
   * Persist the representation. A conflict on the `(invoice_id,
   * artifact_type)` unique index means another worker already wrote this PDF —
   * a successful no-op, never an error.
   */
  saveArtifact(
    invoiceId: string,
    artifactType: string,
    content: Uint8Array,
  ): Promise<void>;
  /**
   * Record on the invoice itself that its render budget is spent and no PDF is
   * coming. Called once, on the attempt that exhausts `RENDER_MAX_ATTEMPTS`.
   */
  recordExhaustion(invoiceId: string, attempts: number): Promise<void>;
}

/** Hex SHA-256 of an artifact's bytes, stored beside them for integrity checks. */
function sha256Hex(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export function createRenderRepository(db: CoreDatabase): RenderRepository {
  return {
    async loadForRender(invoiceId): Promise<RenderableInvoice | null> {
      // Branding is joined rather than fetched separately because the renderer
      // needs the logo BYTES, which `issuers-store.ts`'s `getBranding`
      // deliberately never selects (nothing above that store may read a logo
      // back). One statement also means the page cannot be built from a row
      // and a brand read at two different instants.
      const [row] = await db
        .select({
          id: electronicInvoices.id,
          documentType: electronicInvoices.documentType,
          clave: electronicInvoices.clave,
          numeroConsecutivo: electronicInvoices.numeroConsecutivo,
          document: electronicInvoices.inputSnapshot,
          snapshot: electronicInvoices.calculatedSnapshot,
          branding: issuerBranding,
        })
        .from(electronicInvoices)
        .leftJoin(
          issuerBranding,
          eq(issuerBranding.issuerProfileId, electronicInvoices.issuerId),
        )
        .where(eq(electronicInvoices.id, invoiceId))
        .limit(1);

      if (!row) return null;
      return {
        id: row.id,
        documentType: row.documentType,
        clave: row.clave,
        numeroConsecutivo: row.numeroConsecutivo,
        document: (row.document as ElectronicInvoiceV44Input | null) ?? null,
        snapshot: (row.snapshot as CalculatedInvoiceSnapshot | null) ?? null,
        branding: row.branding,
      };
    },

    async saveArtifact(invoiceId, artifactType, content): Promise<void> {
      await db.transaction(async (tx) => {
        const inserted = await tx
          .insert(electronicInvoiceArtifacts)
          .values({
            invoiceId,
            artifactType,
            content,
            sha256: sha256Hex(content),
          })
          .onConflictDoNothing({
            target: [
              electronicInvoiceArtifacts.invoiceId,
              electronicInvoiceArtifacts.artifactType,
            ],
          })
          .returning({ id: electronicInvoiceArtifacts.id });

        // Announced only by the write that actually stored the bytes. A
        // re-claimed render that loses to the unique index wrote nothing, so
        // it announces nothing: one `representation_ready` per document, ever,
        // however many times the outbox row is replayed.
        if (inserted.length === 0) return;

        const invoice = await loadWebhookInvoice(tx, invoiceId);
        if (!invoice) return;
        await appendInvoiceEvent(
          tx,
          invoiceId,
          {
            type: REPRESENTATION_READY_EVENT,
            // Null on both sides: no fiscal status moved. The document has
            // been `accepted` since before this render was owed.
            fromStatus: null,
            toStatus: null,
            detail: { artifact: artifactType },
          },
          invoice,
          await listArtifactLinks(tx, invoiceId),
        );
      });
    },

    async recordExhaustion(invoiceId, attempts): Promise<void> {
      await db.transaction(async (tx) => {
        const invoice = await loadWebhookInvoice(tx, invoiceId);
        await appendInvoiceEvent(
          tx,
          invoiceId,
          {
            type: REPRESENTATION_FAILED_EVENT,
            // Null on both sides because no status moved -- the same spelling
            // `artifact_downloaded` uses for the same reason. The detail
            // carries the attempt count and nothing else: `last_error` holds
            // the stack, and this log is served to the account that owns the
            // invoice.
            fromStatus: null,
            toStatus: null,
            detail: { attempts },
          },
          invoice ?? undefined,
        );
      });
    },
  };
}

/**
 * Every artifact the document holds, as links. Read inside the transaction
 * that stored the PDF, so the announcement lists exactly what a caller can
 * fetch the moment it arrives -- including the two XML files a buyer is owed
 * alongside the PDF.
 */
async function listArtifactLinks(
  tx: NumberingTransaction,
  invoiceId: string,
): Promise<WebhookArtifactLink[]> {
  const rows = await tx
    .select({
      type: electronicInvoiceArtifacts.artifactType,
      sha256: electronicInvoiceArtifacts.sha256,
    })
    .from(electronicInvoiceArtifacts)
    .where(eq(electronicInvoiceArtifacts.invoiceId, invoiceId));

  return artifactLinks(invoiceId, rows);
}

/**
 * Record that `invoiceId` is owed a representation, on the CALLER's transaction.
 * Bound to `tx` rather than a pool so the debt commits with the acceptance that
 * incurred it: neither fact can exist without the other.
 *
 * The unique index on `invoice_id` makes this at-most-once per invoice, so a
 * replayed or duplicated transition is a no-op rather than a second render.
 */
export async function enqueueRender(
  tx: NumberingTransaction,
  invoiceId: string,
  options: { enabled: boolean } = { enabled: true },
): Promise<void> {
  // A disabled account's row is written as `not_enabled`, which `claimDue`
  // never selects: the decision is recorded, and nothing is drawn.
  await tx
    .insert(representationRenders)
    .values(
      options.enabled
        ? { invoiceId }
        : { invoiceId, status: RENDER_NOT_ENABLED_STATUS },
    )
    .onConflictDoNothing({ target: representationRenders.invoiceId });
}

export function createRenderStore(db: CoreDatabase): RenderStore {
  return {
    async claimDue(limit, now, leaseMs): Promise<DueRender[]> {
      return db.transaction(async (tx) => {
        const rows = await tx
          .select({
            id: representationRenders.id,
            invoiceId: representationRenders.invoiceId,
            attempts: representationRenders.attempts,
          })
          .from(representationRenders)
          .where(
            and(
              eq(representationRenders.status, "pending"),
              lte(representationRenders.nextAttemptAt, now),
            ),
          )
          .orderBy(asc(representationRenders.nextAttemptAt))
          .limit(limit)
          // SKIP LOCKED is the concurrency control: several workers can claim
          // disjoint batches from the same outbox without coordination.
          .for("update", { of: representationRenders, skipLocked: true });

        if (rows.length > 0) {
          // The lease rides on `next_attempt_at` (as `webhook_deliveries` does):
          // pushing it out inside this transaction means a worker that dies
          // mid-render releases its rows by the clock, with no reaper.
          await tx
            .update(representationRenders)
            .set({
              nextAttemptAt: new Date(now.getTime() + leaseMs),
              updatedAt: new Date(),
            })
            .where(
              inArray(
                representationRenders.id,
                rows.map((row) => row.id),
              ),
            );
        }
        return rows;
      });
    },

    async markRendered(id): Promise<void> {
      await db
        .update(representationRenders)
        .set({ status: "rendered", lastError: null, updatedAt: new Date() })
        .where(eq(representationRenders.id, id));
    },

    async markFailed(id, error, nextAttemptAt, attempts): Promise<void> {
      await db
        .update(representationRenders)
        .set({
          // A retry stays `pending` — that is what makes it claimable again.
          // `failed` is reserved for giving up, which the caller signals by
          // having no next attempt to schedule.
          status: nextAttemptAt ? "pending" : "failed",
          ...(nextAttemptAt ? { nextAttemptAt } : {}),
          attempts,
          lastError: error,
          updatedAt: new Date(),
        })
        .where(eq(representationRenders.id, id));
    },
  };
}
