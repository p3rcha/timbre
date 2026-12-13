import { createHash } from "node:crypto";

import { and, count, eq, gte, isNotNull, lt } from "drizzle-orm";

import { resolveAccountIdForProject, type CoreDatabase } from "../db/client";
import { withTenant } from "../db/tenant-scope";
import { shadowVerify } from "./shadow-verify";
import {
  accounts,
  electronicInvoiceArtifacts,
  electronicInvoiceEvents,
  electronicInvoiceLines,
  electronicInvoices,
  issuerProfiles,
  projects,
  representationRenders,
  type InvoiceInputSnapshot,
} from "../db/schema";
import { allocateNumbering, type NumberingTransaction } from "../fiscal/numbering";
import {
  startOfCostaRicaMonth,
  toCostaRicaXsdDateTime,
} from "../lib/costa-rica-time";
import type { CalculatedElectronicInvoiceV44 } from "../fiscal/v4.4/calculator";
import type { ElectronicInvoiceV44Input } from "../fiscal/v4.4/invoice-schema";
import type { CalculatedInvoiceSnapshot } from "../fiscal/v4.4/calculator";
import { enqueueRender } from "../representation/store";
import type { WebhookInvoiceSnapshot } from "../webhooks/outbox";
import { appendInvoiceEvent } from "./events";
import type {
  InvoiceProcessorRepository,
  ProcessorInvoiceRow,
} from "./processor";
import { ARTIFACT_DOWNLOAD_EVENT } from "./artifacts";
import type {
  CreateFinalizedParams,
  DownloadArtifactOutcome,
  DraftForFinalization,
  FinalizeDraftOutcome,
  FinalizeDraftParams,
  InsertDraftParams,
  InvoiceContext,
  InvoiceLineInput,
  InvoiceRepository,
  StoredInvoice,
  StoredInvoiceEvent,
} from "./service";

/**
 * Drizzle-backed `InvoiceRepository`. This is where the numbering-and-freeze
 * transaction lives: `createFinalized` / `finalizeDraft` open a single
 * transaction, call `allocateNumbering` (row-locked against the
 * `sequences` table) with the SAME emission instant the service stamped onto
 * `FechaEmision`, persist the frozen snapshot + lines + events, and commit. A
 * failure anywhere in that transaction rolls the consecutive back into the pool.
 */

const invoiceColumns = {
  id: electronicInvoices.id,
  projectId: electronicInvoices.projectId,
  issuerId: electronicInvoices.issuerId,
  environment: electronicInvoices.environment,
  documentType: electronicInvoices.documentType,
  status: electronicInvoices.status,
  branchCode: electronicInvoices.branchCode,
  terminalCode: electronicInvoices.terminalCode,
  idempotencyKey: electronicInvoices.idempotencyKey,
  requestFingerprint: electronicInvoices.requestFingerprint,
  clave: electronicInvoices.clave,
  numeroConsecutivo: electronicInvoices.numeroConsecutivo,
  totalComprobante: electronicInvoices.totalComprobante,
  currency: electronicInvoices.currency,
  receiverValidation: electronicInvoices.receiverValidation,
  cabysCatalogVersionId: electronicInvoices.cabysCatalogVersionId,
  calculated: electronicInvoices.calculatedSnapshot,
  emissionDate: electronicInvoices.emissionDate,
  createdAt: electronicInvoices.createdAt,
  finalizedAt: electronicInvoices.finalizedAt,
};

type InvoiceRow = {
  [K in keyof typeof invoiceColumns]: StoredInvoice[K & keyof StoredInvoice];
};

function toStored(row: InvoiceRow): StoredInvoice {
  return {
    id: row.id,
    projectId: row.projectId,
    issuerId: row.issuerId,
    environment: row.environment,
    documentType: row.documentType,
    status: row.status,
    branchCode: row.branchCode,
    terminalCode: row.terminalCode,
    idempotencyKey: row.idempotencyKey,
    requestFingerprint: row.requestFingerprint,
    clave: row.clave,
    numeroConsecutivo: row.numeroConsecutivo,
    totalComprobante: row.totalComprobante,
    currency: row.currency,
    receiverValidation: row.receiverValidation,
    cabysCatalogVersionId: row.cabysCatalogVersionId,
    calculated: (row.calculated as CalculatedInvoiceSnapshot | null | undefined) ?? null,
    emissionDate: row.emissionDate,
    createdAt: row.createdAt,
    finalizedAt: row.finalizedAt,
  };
}

/** The invoice facts a webhook payload reports, taken from the row we just wrote. */
function webhookSnapshot(row: InvoiceRow): WebhookInvoiceSnapshot {
  return {
    id: row.id,
    projectId: row.projectId,
    environment: row.environment,
    documentType: row.documentType,
    clave: row.clave,
    numeroConsecutivo: row.numeroConsecutivo,
    totalComprobante: row.totalComprobante,
    currency: row.currency,
  };
}

function lineValues(invoiceId: string, lines: InvoiceLineInput[]) {
  return lines.map((line) => ({
    invoiceId,
    numeroLinea: line.numeroLinea,
    codigoCabys: line.codigoCabys,
    detalle: line.detalle,
    kind: line.kind,
    status: line.status,
    montoTotalLinea: line.montoTotalLinea,
    lineSnapshot: line.lineSnapshot,
  }));
}

/**
 * Resolves the owning account for a call site that only has an invoice id in
 * scope (`markQueued`, `transition`) — `resolveAccountIdForProject` cannot be
 * used directly since neither passes a `projectId`. `null` means the invoice
 * id does not exist at all; every caller already has its own not-found
 * response for that case, so none of them enter `withTenant` on a fabricated
 * account.
 */
async function resolveAccountIdForInvoice(
  db: CoreDatabase,
  invoiceId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ accountId: projects.accountId })
    .from(electronicInvoices)
    .innerJoin(projects, eq(projects.id, electronicInvoices.projectId))
    .where(eq(electronicInvoices.id, invoiceId))
    .limit(1);

  return row?.accountId ?? null;
}

/**
 * `appDb` is the restricted `timbre_app`-role connection. Optional
 * and undefined by default: every environment without `APP_DATABASE_URL`
 * configured (every test in this suite, any environment before the
 * manual role setup) runs with shadow verification entirely skipped, not
 * degraded -- `shadowVerify` is only ever invoked when this is present.
 */
export function createInvoiceRepository(
  db: CoreDatabase,
  appDb?: CoreDatabase
): InvoiceRepository {
  async function allocateForInvoice(
    tx: NumberingTransaction,
    params: {
      issuerId: string;
      environment: StoredInvoice["environment"];
      branchCode: string;
      terminalCode: string;
      documentType: StoredInvoice["documentType"];
      identification: string;
      emissionDate: Date;
      securityCode: () => string;
    },
  ) {
    return allocateNumbering(tx, {
      key: {
        issuerId: params.issuerId,
        environment: params.environment,
        branchCode: params.branchCode,
        terminalCode: params.terminalCode,
        documentType: params.documentType,
      },
      identification: params.identification,
      emissionDate: params.emissionDate,
      randomSecurityCode: params.securityCode,
    });
  }

  return {
    async resolveInvoiceContext(
      projectId,
      issuerId,
    ): Promise<InvoiceContext | null> {
      const [row] = await db
        .select({
          environment: projects.environment,
          identification: issuerProfiles.identification,
        })
        .from(projects)
        .innerJoin(
          issuerProfiles,
          eq(issuerProfiles.accountId, projects.accountId),
        )
        .where(
          and(
            eq(projects.id, projectId),
            eq(issuerProfiles.id, issuerId),
            eq(issuerProfiles.active, true),
          ),
        )
        .limit(1);

      return row ?? null;
    },

    async readDocumentAllowance(projectId) {
      const [account] = await db
        .select({
          id: accounts.id,
          environment: projects.environment,
          monthlyDocumentLimit: accounts.monthlyDocumentLimit,
        })
        .from(projects)
        .innerJoin(accounts, eq(accounts.id, projects.accountId))
        .where(eq(projects.id, projectId))
        .limit(1);

      // A project with no account cannot authenticate in the first place --
      // `projects.account_id` is a NOT NULL foreign key -- so this is a
      // data-integrity fault, not a customer who has run out. Answering
      // "unlimited" here would silently disable the ceiling for a database
      // that is already broken.
      if (!account) {
        throw new Error(`Project ${projectId} has no account`);
      }

      /*
       * The count is over the ACCOUNT's projects, not just the one filing.
       * An account may hold more than one project in an environment, and an
       * allowance a customer could double by asking for a second project
       * would not be an allowance.
       */
      const periodStart = startOfCostaRicaMonth(new Date());
      const [used] = await db
        .select({ value: count() })
        .from(electronicInvoices)
        .innerJoin(projects, eq(projects.id, electronicInvoices.projectId))
        .where(
          and(
            eq(projects.accountId, account.id),
            eq(electronicInvoices.environment, account.environment),
            // Finalized, not created: a draft has no consecutive, no
            // signature and never reached Hacienda. `finalized_at` is also
            // the honest clock for the month a document belongs to -- a
            // draft prepared in July and filed in August is August's.
            isNotNull(electronicInvoices.finalizedAt),
            gte(electronicInvoices.finalizedAt, periodStart),
          ),
        );

      return {
        environment: account.environment,
        // Sandbox is never bounded (see `assertWithinDocumentAllowance`'s own
        // `environment !== "production"` exemption) -- the account's real
        // limit is a PRODUCTION ceiling, and reporting it here too would show
        // a sandbox project as though it shared that ceiling when nothing
        // ever enforces it there. Only a production project's limit is real.
        limit: account.environment === "production"
          ? account.monthlyDocumentLimit
          : null,
        usedThisMonth: used?.value ?? 0,
        periodStart: toCostaRicaXsdDateTime(periodStart),
      };
    },

    async findByIdempotencyKey(projectId, key): Promise<StoredInvoice | null> {
      const [row] = await db
        .select(invoiceColumns)
        .from(electronicInvoices)
        .where(
          and(
            eq(electronicInvoices.projectId, projectId),
            eq(electronicInvoices.idempotencyKey, key),
          ),
        )
        .limit(1);

      return row ? toStored(row) : null;
    },

    async findForProject(projectId, invoiceId): Promise<StoredInvoice | null> {
      const [row] = await db
        .select(invoiceColumns)
        .from(electronicInvoices)
        .where(
          and(
            eq(electronicInvoices.id, invoiceId),
            eq(electronicInvoices.projectId, projectId),
          ),
        )
        .limit(1);

      return row ? toStored(row) : null;
    },

    async findDeliverables(projectId, invoiceId) {
      const [invoice] = await db
        .select({
          id: electronicInvoices.id,
          renderStatus: representationRenders.status,
        })
        .from(electronicInvoices)
        .leftJoin(
          representationRenders,
          eq(representationRenders.invoiceId, electronicInvoices.id),
        )
        .where(
          and(
            eq(electronicInvoices.id, invoiceId),
            eq(electronicInvoices.projectId, projectId),
          ),
        )
        .limit(1);

      if (!invoice) return null;

      // Hashes only. The bytes stay where they are until somebody downloads
      // them, which is the read that writes the audit event.
      const artifacts = await db
        .select({
          type: electronicInvoiceArtifacts.artifactType,
          sha256: electronicInvoiceArtifacts.sha256,
        })
        .from(electronicInvoiceArtifacts)
        .where(eq(electronicInvoiceArtifacts.invoiceId, invoiceId));

      return { renderStatus: invoice.renderStatus, artifacts };
    },

    async loadDraftForFinalization(
      projectId,
      invoiceId,
    ): Promise<DraftForFinalization | null> {
      const [row] = await db
        .select({
          status: electronicInvoices.status,
          issuerId: electronicInvoices.issuerId,
          environment: electronicInvoices.environment,
          documentType: electronicInvoices.documentType,
          branchCode: electronicInvoices.branchCode,
          terminalCode: electronicInvoices.terminalCode,
          identification: issuerProfiles.identification,
          input: electronicInvoices.inputSnapshot,
        })
        .from(electronicInvoices)
        .innerJoin(
          issuerProfiles,
          eq(issuerProfiles.id, electronicInvoices.issuerId),
        )
        .where(
          and(
            eq(electronicInvoices.id, invoiceId),
            eq(electronicInvoices.projectId, projectId),
          ),
        )
        .limit(1);

      if (!row || !row.input) {
        return null;
      }
      return {
        status: row.status,
        issuerId: row.issuerId,
        environment: row.environment,
        documentType: row.documentType,
        branchCode: row.branchCode,
        terminalCode: row.terminalCode,
        identification: row.identification,
        // Deliberately handed over unnarrowed: whether these stored bytes are
        // the sale-shaped contract or a draft written before the derivation
        // cutover is the service's question to settle, not a cast's.
        input: row.input,
      };
    },

    async insertDraft(params: InsertDraftParams): Promise<StoredInvoice> {
      const accountId = await resolveAccountIdForProject(db, params.projectId);
      if (!accountId) {
        throw new Error(`Project ${params.projectId} has no account`);
      }
      const stored = await withTenant(db, accountId, async (tx) => {
        const [row] = await tx
          .insert(electronicInvoices)
          .values({
            projectId: params.projectId,
            issuerId: params.issuerId,
            environment: params.environment,
            documentType: params.documentType,
            status: "draft",
            branchCode: params.branchCode,
            terminalCode: params.terminalCode,
            idempotencyKey: params.idempotencyKey,
            requestFingerprint: params.requestFingerprint,
            inputSnapshot: params.input,
          })
          .returning(invoiceColumns);

        if (!row) {
          throw new Error("Draft invoice insert returned no row");
        }
        await appendInvoiceEvent(tx, row.id, {
          type: "created",
          fromStatus: null,
          toStatus: "draft",
        });
        return toStored(row);
      });
      /*
       * `insertDraft` is a write, not a read -- re-running the same INSERT
       * under the shadow connection (the obvious choice for this
       * hook) would double-write a second draft row. Instead this verifies
       * the thing that actually matters before enforcement: that the row
       * `insertDraft` just committed is visible to the SAME account, scoped
       * through the timbre_app role, exactly as the bypass role sees it.
       */
      if (appDb) {
        shadowVerify(accountId, stored, () =>
          withTenant(appDb, accountId, async (tx) => {
            const [row] = await tx
              .select(invoiceColumns)
              .from(electronicInvoices)
              .where(eq(electronicInvoices.id, stored.id))
              .limit(1);
            return row ? toStored(row) : null;
          })
        );
      }
      return stored;
    },

    async createFinalized(
      params: CreateFinalizedParams,
    ): Promise<StoredInvoice> {
      const accountId = await resolveAccountIdForProject(db, params.projectId);
      if (!accountId) {
        throw new Error(`Project ${params.projectId} has no account`);
      }
      return withTenant(db, accountId, async (tx) => {
        const numbering = await allocateForInvoice(tx, params);
        const authoritativeInput: ElectronicInvoiceV44Input = {
          ...params.input,
          clave: numbering.clave,
          numeroConsecutivo: numbering.numeroConsecutivo,
        };

        const [row] = await tx
          .insert(electronicInvoices)
          .values({
            projectId: params.projectId,
            issuerId: params.issuerId,
            environment: params.environment,
            documentType: params.documentType,
            status: "finalized",
            branchCode: params.branchCode,
            terminalCode: params.terminalCode,
            idempotencyKey: params.idempotencyKey,
            requestFingerprint: params.requestFingerprint,
            clave: numbering.clave,
            numeroConsecutivo: numbering.numeroConsecutivo,
            consecutive: numbering.consecutive,
            emissionDate: params.emissionDate,
            totalComprobante: params.totalComprobante,
            currency: params.currency,
            inputSnapshot: authoritativeInput,
            calculatedSnapshot: params.calculated,
            receiverValidation: params.receiverValidation,
            cabysCatalogVersionId: params.cabysCatalogVersionId,
            finalizedAt: new Date(),
          })
          .returning(invoiceColumns);

        if (!row) {
          throw new Error("Finalized invoice insert returned no row");
        }
        if (params.lines.length > 0) {
          await tx
            .insert(electronicInvoiceLines)
            .values(lineValues(row.id, params.lines));
        }
        await appendInvoiceEvent(tx, row.id, {
          type: "created",
          fromStatus: null,
          toStatus: "draft",
        });
        await appendInvoiceEvent(
          tx,
          row.id,
          {
            type: "finalized",
            fromStatus: "draft",
            toStatus: "finalized",
            detail: { clave: numbering.clave },
          },
          webhookSnapshot(row),
        );
        return toStored(row);
      });
    },

    async finalizeDraft(
      params: FinalizeDraftParams,
    ): Promise<FinalizeDraftOutcome> {
      const accountId = await resolveAccountIdForProject(db, params.projectId);
      if (!accountId) {
        throw new Error(`Project ${params.projectId} has no account`);
      }
      return withTenant(db, accountId, async (tx) => {
        const [draft] = await tx
          .select({
            id: electronicInvoices.id,
            status: electronicInvoices.status,
            issuerId: electronicInvoices.issuerId,
          })
          .from(electronicInvoices)
          .where(
            and(
              eq(electronicInvoices.id, params.invoiceId),
              eq(electronicInvoices.projectId, params.projectId),
            ),
          )
          .for("update")
          .limit(1);

        if (!draft || draft.status !== "draft") {
          return { kind: "not_draft" } as const;
        }

        const numbering = await allocateForInvoice(tx, {
          ...params,
          issuerId: draft.issuerId,
        });
        const authoritativeInput: ElectronicInvoiceV44Input = {
          ...params.input,
          clave: numbering.clave,
          numeroConsecutivo: numbering.numeroConsecutivo,
        };

        const [row] = await tx
          .update(electronicInvoices)
          .set({
            status: "finalized",
            clave: numbering.clave,
            numeroConsecutivo: numbering.numeroConsecutivo,
            consecutive: numbering.consecutive,
            emissionDate: params.emissionDate,
            totalComprobante: params.totalComprobante,
            currency: params.currency,
            inputSnapshot: authoritativeInput,
            calculatedSnapshot: params.calculated,
            receiverValidation: params.receiverValidation,
            cabysCatalogVersionId: params.cabysCatalogVersionId,
            finalizedAt: new Date(),
          })
          .where(eq(electronicInvoices.id, params.invoiceId))
          .returning(invoiceColumns);

        if (!row) {
          throw new Error("Finalize update returned no row");
        }
        if (params.lines.length > 0) {
          await tx
            .insert(electronicInvoiceLines)
            .values(lineValues(row.id, params.lines));
        }
        await appendInvoiceEvent(
          tx,
          row.id,
          {
            type: "finalized",
            fromStatus: "draft",
            toStatus: "finalized",
            detail: { clave: numbering.clave },
          },
          webhookSnapshot(row),
        );
        return { kind: "finalized", invoice: toStored(row) } as const;
      });
    },

    async markQueued(invoiceId): Promise<StoredInvoice> {
      const accountId = await resolveAccountIdForInvoice(db, invoiceId);
      if (!accountId) {
        throw new Error("markQueued: invoice not found");
      }
      return withTenant(db, accountId, async (tx) => {
        const [updated] = await tx
          .update(electronicInvoices)
          .set({ status: "queued" })
          .where(
            and(
              eq(electronicInvoices.id, invoiceId),
              eq(electronicInvoices.status, "finalized"),
            ),
          )
          .returning(invoiceColumns);

        if (updated) {
          await appendInvoiceEvent(tx, invoiceId, {
            type: "queued",
            fromStatus: "finalized",
            toStatus: "queued",
          });
          return toStored(updated);
        }

        const [current] = await tx
          .select(invoiceColumns)
          .from(electronicInvoices)
          .where(eq(electronicInvoices.id, invoiceId))
          .limit(1);

        if (!current) {
          throw new Error("markQueued: invoice not found");
        }
        return toStored(current);
      });
    },

    async listArchivableArtifacts(olderThan, limit) {
      return db
        .select({
          invoiceId: electronicInvoiceArtifacts.invoiceId,
          artifactType: electronicInvoiceArtifacts.artifactType,
          content: electronicInvoiceArtifacts.content,
          sha256: electronicInvoiceArtifacts.sha256,
        })
        .from(electronicInvoiceArtifacts)
        .where(lt(electronicInvoiceArtifacts.createdAt, olderThan))
        .orderBy(electronicInvoiceArtifacts.createdAt)
        .limit(limit);
    },

    async deleteArtifactByHash(invoiceId, artifactType, sha256) {
      const deleted = await db
        .delete(electronicInvoiceArtifacts)
        .where(
          and(
            eq(electronicInvoiceArtifacts.invoiceId, invoiceId),
            eq(electronicInvoiceArtifacts.artifactType, artifactType),
            eq(electronicInvoiceArtifacts.sha256, sha256),
          ),
        )
        .returning({ id: electronicInvoiceArtifacts.id });
      return deleted.length > 0;
    },

    async downloadArtifact(
      projectId,
      invoiceId,
      artifactType,
    ): Promise<DownloadArtifactOutcome> {
      const accountId = await resolveAccountIdForProject(db, projectId);
      if (!accountId) {
        throw new Error(`Project ${projectId} has no account`);
      }
      return withTenant(db, accountId, async (tx) => {
        const [invoice] = await tx
          .select({
            id: electronicInvoices.id,
            clave: electronicInvoices.clave,
          })
          .from(electronicInvoices)
          .where(
            and(
              eq(electronicInvoices.id, invoiceId),
              eq(electronicInvoices.projectId, projectId),
            ),
          )
          .limit(1);

        if (!invoice) {
          return { kind: "invoice_not_found" } as const;
        }

        const [artifact] = await tx
          .select({
            content: electronicInvoiceArtifacts.content,
            sha256: electronicInvoiceArtifacts.sha256,
            createdAt: electronicInvoiceArtifacts.createdAt,
          })
          .from(electronicInvoiceArtifacts)
          .where(
            and(
              eq(electronicInvoiceArtifacts.invoiceId, invoiceId),
              eq(electronicInvoiceArtifacts.artifactType, artifactType),
            ),
          )
          .limit(1);

        if (!artifact) {
          // No audit event: nothing left Timbre.
          return { kind: "artifact_not_found" } as const;
        }

        // Same transaction as the read, so the audit trail cannot disagree with
        // what was served. Never a webhook: this is not a fiscal transition, so
        // no status is passed and `appendInvoiceEvent` fans nothing out.
        await appendInvoiceEvent(tx, invoiceId, {
          type: ARTIFACT_DOWNLOAD_EVENT,
          fromStatus: null,
          toStatus: null,
          detail: { artifact: artifactType, sha256: artifact.sha256 },
        });

        return {
          kind: "artifact",
          artifact: {
            invoiceId,
            artifactType,
            content: artifact.content,
            sha256: artifact.sha256,
            createdAt: artifact.createdAt,
            clave: invoice.clave,
          },
        } as const;
      });
    },

    async listEvents(
      projectId,
      invoiceId,
    ): Promise<StoredInvoiceEvent[] | null> {
      const [invoice] = await db
        .select({ id: electronicInvoices.id })
        .from(electronicInvoices)
        .where(
          and(
            eq(electronicInvoices.id, invoiceId),
            eq(electronicInvoices.projectId, projectId),
          ),
        )
        .limit(1);

      if (!invoice) {
        return null;
      }

      const events = await db
        .select({
          id: electronicInvoiceEvents.id,
          type: electronicInvoiceEvents.eventType,
          fromStatus: electronicInvoiceEvents.fromStatus,
          toStatus: electronicInvoiceEvents.toStatus,
          detail: electronicInvoiceEvents.detail,
          createdAt: electronicInvoiceEvents.createdAt,
        })
        .from(electronicInvoiceEvents)
        .where(eq(electronicInvoiceEvents.invoiceId, invoiceId))
        .orderBy(electronicInvoiceEvents.seq);

      return events;
    },
  };
}

// ---------------------------------------------------------------------------
// The worker-facing repository
// ---------------------------------------------------------------------------

/**
 * Columns the fiscal worker reads. Deliberately keyed by `invoiceId` alone: a
 * BullMQ job carries no project context (unlike every HTTP route above), so
 * there is nothing to scope the lookup by.
 */
const processorColumns = {
  id: electronicInvoices.id,
  status: electronicInvoices.status,
  issuerId: electronicInvoices.issuerId,
  environment: electronicInvoices.environment,
  documentType: electronicInvoices.documentType,
  clave: electronicInvoices.clave,
  numeroConsecutivo: electronicInvoices.numeroConsecutivo,
  input: electronicInvoices.inputSnapshot,
  calculated: electronicInvoices.calculatedSnapshot,
  attempts: electronicInvoices.attempts,
  pollAttempts: electronicInvoices.pollAttempts,
  nextAttemptAt: electronicInvoices.nextAttemptAt,
  retryFromStatus: electronicInvoices.retryFromStatus,
};

/**
 * The three columns a webhook payload needs that the worker itself does not
 * read. Selected alongside `processorColumns` in the transition's RETURNING
 * clause so the outbox never needs a second query — and so the payload describes
 * the row exactly as this transaction left it.
 */
const webhookProjectionColumns = {
  projectId: electronicInvoices.projectId,
  totalComprobante: electronicInvoices.totalComprobante,
  currency: electronicInvoices.currency,
};

type ProcessorRow = {
  [K in keyof typeof processorColumns]: K extends "input"
    ? InvoiceInputSnapshot | null
    : K extends "calculated"
      ? CalculatedElectronicInvoiceV44 | null
      : ProcessorInvoiceRow[K & keyof ProcessorInvoiceRow];
};

function toProcessorRow(row: ProcessorRow): ProcessorInvoiceRow {
  return {
    id: row.id,
    status: row.status,
    issuerId: row.issuerId,
    environment: row.environment,
    documentType: row.documentType,
    clave: row.clave,
    numeroConsecutivo: row.numeroConsecutivo,
    // The worker only ever loads rows past `draft`, and only a finalized row's
    // snapshot is the assembled FE 4.4 input (see `InvoiceInputSnapshot`). The
    // narrowing is asserted rather than checked because the alternative — a
    // runtime shape probe on every job — would guard a state the status column
    // already rules out.
    input: row.input as ElectronicInvoiceV44Input | null,
    calculated: row.calculated,
    attempts: row.attempts,
    pollAttempts: row.pollAttempts,
    nextAttemptAt: row.nextAttemptAt,
    retryFromStatus: row.retryFromStatus,
  };
}

/** Hex SHA-256 of an artifact's bytes, stored alongside it for integrity checks. */
function sha256Hex(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * Drizzle-backed `InvoiceProcessorRepository`.
 *
 * Every status change follows `markQueued`'s established compare-and-set shape
 * — `UPDATE ... WHERE id = ? AND status = '<expected>' RETURNING ...`, with the
 * matching append-only `electronic_invoice_events` row written inside the SAME
 * transaction. An update that affects zero rows is reported as `null` rather
 * than as an error: it means a concurrent or duplicate worker already advanced
 * this invoice, and the caller resumes from the persisted status instead.
 */
export function createInvoiceProcessorRepository(
  db: CoreDatabase,
): InvoiceProcessorRepository {
  return {
    async loadForProcessing(invoiceId): Promise<ProcessorInvoiceRow | null> {
      const [row] = await db
        .select(processorColumns)
        .from(electronicInvoices)
        .where(eq(electronicInvoices.id, invoiceId))
        .limit(1);

      return row ? toProcessorRow(row) : null;
    },

    async findArtifact(invoiceId, artifactType): Promise<Uint8Array | null> {
      const [row] = await db
        .select({ content: electronicInvoiceArtifacts.content })
        .from(electronicInvoiceArtifacts)
        .where(
          and(
            eq(electronicInvoiceArtifacts.invoiceId, invoiceId),
            eq(electronicInvoiceArtifacts.artifactType, artifactType),
          ),
        )
        .limit(1);

      return row ? row.content : null;
    },

    async saveArtifact(invoiceId, artifactType, content): Promise<void> {
      // The (invoice_id, artifact_type) unique index makes this write
      // at-most-once per invoice. A conflict means a previous, crashed or
      // concurrent attempt already persisted exactly this artifact, which is a
      // successful no-op — never an error to surface.
      await db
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
        });
    },

    async transition(request): Promise<ProcessorInvoiceRow | null> {
      const bookkeeping = request.bookkeeping ?? {};
      const values: Partial<typeof electronicInvoices.$inferInsert> = {
        status: request.to,
      };
      if (bookkeeping.attempts !== undefined) {
        values.attempts = bookkeeping.attempts;
      }
      if (bookkeeping.pollAttempts !== undefined) {
        values.pollAttempts = bookkeeping.pollAttempts;
      }
      if ("nextAttemptAt" in bookkeeping) {
        values.nextAttemptAt = bookkeeping.nextAttemptAt ?? null;
      }
      if ("retryFromStatus" in bookkeeping) {
        values.retryFromStatus = bookkeeping.retryFromStatus ?? null;
      }
      if ("lastError" in bookkeeping) {
        values.lastError = bookkeeping.lastError ?? null;
      }

      const accountId = await resolveAccountIdForInvoice(db, request.invoiceId);
      if (!accountId) {
        return null;
      }
      return withTenant(db, accountId, async (tx) => {
        const [updated] = await tx
          .update(electronicInvoices)
          .set(values)
          .where(
            and(
              eq(electronicInvoices.id, request.invoiceId),
              eq(electronicInvoices.status, request.from),
            ),
          )
          .returning({ ...processorColumns, ...webhookProjectionColumns });

        if (!updated) {
          return null;
        }

        // The event and (for a published event) its webhook deliveries are
        // written by the same transaction that just won the compare-and-set, so
        // `accepted` is never visible without its notification being owed.
        await appendInvoiceEvent(
          tx,
          request.invoiceId,
          {
            type: request.eventType,
            fromStatus: request.from,
            toStatus: request.to,
            detail: request.detail,
          },
          {
            id: updated.id,
            projectId: updated.projectId,
            environment: updated.environment,
            documentType: updated.documentType,
            clave: updated.clave,
            numeroConsecutivo: updated.numeroConsecutivo,
            totalComprobante: updated.totalComprobante,
            currency: updated.currency,
          },
        );

        // A document cannot become `accepted` without a render being owed.
        // Same transaction as the event, for the same reason the webhook
        // deliveries are: the two facts must not be able to disagree.
        //
        // Whether that render is actually drawn is the account's capability,
        // read inside this same transaction so the decision and the
        // acceptance commit together. A disabled account still gets a row --
        // `not_enabled` -- so "no PDF because the plan excludes it" is a
        // recorded fact rather than an absence an integrator has to interpret.
        if (request.to === "accepted") {
          const [account] = await tx
            .select({ representationEnabled: accounts.representationEnabled })
            .from(accounts)
            .where(eq(accounts.id, accountId))
            .limit(1);
          await enqueueRender(tx, request.invoiceId, {
            enabled: account?.representationEnabled ?? true,
          });
        }

        return toProcessorRow(updated);
      });
    },
  };
}
