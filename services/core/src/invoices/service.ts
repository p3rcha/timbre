import { createHash } from "node:crypto";

import type { CabysStore } from "../cabys/store";
import type { TaxProvenance } from "../fiscal/v4.4/tax/types";
import {
  calculateInvoice as defaultCalculateInvoice,
  ExpectedTotalMismatchError,
  type CalculatedElectronicInvoiceV44,
  type CalculatedInvoiceSnapshot,
  type CalculationWarning,
} from "../fiscal/v4.4/calculator";
import type {
  ElectronicInvoiceV44Input,
  LineaDetalle,
  ResumenFactura,
} from "../fiscal/v4.4/invoice-schema";
import type {
  ReceiverValidationPolicy,
  ReceiverValidationResult,
} from "../fiscal/v4.4/receiver";
import type { IssuerTaxProfile } from "../fiscal/v4.4/tax/types";
import {
  ConsecutiveOverflowError,
  InvalidIdentificationError,
  SequenceNotFoundError,
  defaultSecurityCodeGenerator,
  type TimbreDocumentType,
} from "../fiscal/numbering";
import {
  ExonerationAuthorizationFormatError,
  type ExonerationClient,
} from "../hacienda/exoneration-client";
import type { Environment } from "../issuers/schemas";
import { canonicalJson } from "../lib/canonical-json";
import {
  toCostaRicaDateString,
  toCostaRicaXsdDateTime,
} from "../lib/costa-rica-time";
import { isUniqueViolation } from "../lib/postgres-errors";
import {
  REPRESENTATION_PDF_ARTIFACT,
  artifactLinks,
  type ArtifactLink,
  type InvoiceArtifactType,
} from "./artifacts";
import { deriveSaleLines, resolveExoneration } from "./quote-service";
import {
  DraftPredatesDerivationError,
  preDerivationDraftKey,
  saleInvoiceSchema,
  type SaleInvoiceInput,
} from "./sale-schema";

/**
 * The full electronic-invoice lifecycle. This service owns only the first three
 * states (`draft` -> `finalized` -> `queued`); everything from `generated`
 * onwards is driven by the worker state machine (`invoices/processor.ts`)
 * and is represented here purely so a status read back out of the database is
 * typed correctly.
 */
export type InvoiceStatus =
  | "draft"
  | "finalized"
  | "queued"
  | "generated"
  | "signed"
  | "submitted"
  | "processing"
  | "accepted"
  | "rejected"
  | "retry_pending"
  | "permanent_error";

// ---------------------------------------------------------------------------
// Persistence boundary (implemented for real in `invoices/repository.ts`; the
// service test injects an in-memory fake so it never touches Postgres).
// ---------------------------------------------------------------------------

/** Row shape returned to the service — relational columns only, no bulk JSONB. */
export interface StoredInvoice {
  id: string;
  projectId: string;
  issuerId: string;
  environment: Environment;
  documentType: TimbreDocumentType;
  status: InvoiceStatus;
  branchCode: string;
  terminalCode: string;
  idempotencyKey: string | null;
  requestFingerprint: string | null;
  clave: string | null;
  numeroConsecutivo: string | null;
  totalComprobante: string | null;
  currency: string | null;
  receiverValidation: ReceiverValidationResult | null;
  /**
   * The CAByS catalog version whose rates produced this invoice's tax; null
   * until finalization, and on invoices issued before derivation existed.
   */
  cabysCatalogVersionId: string | null;
  /**
   * The frozen fiscal snapshot: per-line tax provenance (rule, confidence,
   * catalog version) exactly as derivation produced it. Null on a draft and
   * on invoices issued before server-side derivation existed. Immutable by
   * database trigger.
   */
  calculated?: CalculatedInvoiceSnapshot | null;
  /**
   * The document's FechaEmision -- the date Hacienda files it under. Set at
   * finalization; null on a draft. Optional only so fakes that predate it
   * still type-check.
   */
  emissionDate?: Date | null | undefined;
  createdAt: Date;
  finalizedAt: Date | null;
}

/**
 * One stored fiscal artifact, as returned to an authorized downloader.
 * `sha256` is the hash recorded when the artifact was written, so a caller can
 * verify the bytes it received are the bytes Timbre signed and submitted.
 */
export interface StoredInvoiceArtifact {
  invoiceId: string;
  artifactType: InvoiceArtifactType;
  content: Uint8Array;
  sha256: string;
  createdAt: Date;
  /** Used to name the downloaded file; null on the (unreachable) unnumbered case. */
  clave: string | null;
}

export type DownloadArtifactOutcome =
  | { kind: "artifact"; artifact: StoredInvoiceArtifact }
  /** No such invoice in this project — deliberately indistinguishable from another project's. */
  | { kind: "invoice_not_found" }
  /** The invoice exists but has not reached the stage that produces this artifact. */
  | { kind: "artifact_not_found" };

/**
 * What a caller can expect of a document's printable representation.
 *
 * - `awaiting_acceptance` -- not accepted yet; a PDF is only ever drawn for an
 *   accepted document.
 * - `pending` -- accepted, render owed and not yet stored.
 * - `ready` -- stored; its link is in `artifacts`.
 * - `failed` -- the render budget ran out; the XML artifacts are unaffected.
 * - `not_enabled` -- the account did not include PDFs when the document was
 *   accepted. Carries `representation_not_enabled`.
 * - `not_applicable` -- rejected or permanently failed, so there is no valid
 *   document to represent; or accepted before representations existed.
 */
export type RepresentationStatus =
  | "awaiting_acceptance"
  | "pending"
  | "ready"
  | "failed"
  | "not_enabled"
  | "not_applicable";

export interface InvoiceRepresentation {
  status: RepresentationStatus;
  /** Stable code for a state a caller should explain to a person. */
  code?: "representation_not_enabled";
  /** English, for a developer. Never shown to a person. */
  message?: string;
}

export type InvoiceArtifactLink = ArtifactLink;

/**
 * The raw facts `describeRepresentation` decides from: the render row's
 * status (null when none was ever written) and which artifacts are stored.
 */
export interface InvoiceDeliverables {
  renderStatus: string | null;
  artifacts: { type: string; sha256: string }[];
}

export const REPRESENTATION_NOT_ENABLED_MESSAGE =
  "PDF representation is not enabled for this account";

/**
 * Decide the representation state from the invoice status and its render row.
 *
 * A stored PDF wins over everything else: if the bytes exist, they are
 * downloadable whatever the row says. Pure, so every branch is unit-tested
 * without a database.
 */
export function describeRepresentation(
  invoiceStatus: InvoiceStatus,
  deliverables: InvoiceDeliverables,
): InvoiceRepresentation {
  if (
    deliverables.artifacts.some(
      (artifact) => artifact.type === REPRESENTATION_PDF_ARTIFACT,
    )
  ) {
    return { status: "ready" };
  }
  if (invoiceStatus === "rejected" || invoiceStatus === "permanent_error") {
    return { status: "not_applicable" };
  }
  if (invoiceStatus !== "accepted") {
    return { status: "awaiting_acceptance" };
  }
  switch (deliverables.renderStatus) {
    case "not_enabled":
      return {
        status: "not_enabled",
        code: "representation_not_enabled",
        message: REPRESENTATION_NOT_ENABLED_MESSAGE,
      };
    case "failed":
      return { status: "failed" };
    case "pending":
    case "rendered":
      // `rendered` with no artifact cannot happen through the runner, which
      // stores before it marks; reported as pending rather than invented.
      return { status: "pending" };
    default:
      return { status: "not_applicable" };
  }
}

export interface StoredInvoiceEvent {
  id: string;
  type: string;
  fromStatus: InvoiceStatus | null;
  toStatus: InvoiceStatus | null;
  detail: unknown;
  createdAt: Date;
}

/** A relational projection of one calculated line, ready to persist. */
export interface InvoiceLineInput {
  numeroLinea: number;
  codigoCabys: string;
  detalle: string;
  kind: string;
  status: string;
  montoTotalLinea: string;
  lineSnapshot: unknown;
}

/** Resolved project/issuer context for a create request. */
export interface InvoiceContext {
  environment: Environment;
  identification: string;
}

/** What an account may file this month, and what it already has. */
export interface DocumentAllowance {
  /**
   * The project's own environment, resolved here rather than passed in.
   *
   * The caller always knows it, so passing it would be harmless for the
   * enforcement path -- but the published usage endpoint has only a project
   * id, and giving it a second way to learn the environment is giving the
   * two paths a way to disagree about which environment a number describes.
   */
  environment: Environment;
  /** Null is unlimited -- every account holds that until a deployment sets one. */
  limit: number | null;
  usedThisMonth: number;
  /** Midnight on the first of the month in Costa Rica, as an ISO instant. */
  periodStart: string;
}

/** Everything the repository needs to freeze an invoice (numbering runs inside its tx). */
export interface FinalizeInvoicePersistence {
  identification: string;
  emissionDate: Date;
  securityCode: () => string;
  input: ElectronicInvoiceV44Input;
  calculated: CalculatedInvoiceSnapshot;
  receiverValidation: ReceiverValidationResult;
  currency: string;
  totalComprobante: string;
  /**
   * The single CAByS catalog version every line resolved against. Pinned on
   * the row so the tax stays reproducible even after the catalog moves on.
   */
  cabysCatalogVersionId: string;
  lines: InvoiceLineInput[];
}

export interface CreateFinalizedParams extends FinalizeInvoicePersistence {
  projectId: string;
  issuerId: string;
  environment: Environment;
  documentType: TimbreDocumentType;
  branchCode: string;
  terminalCode: string;
  idempotencyKey: string | null;
  requestFingerprint: string;
}

export interface InsertDraftParams {
  projectId: string;
  issuerId: string;
  environment: Environment;
  documentType: TimbreDocumentType;
  branchCode: string;
  terminalCode: string;
  idempotencyKey: string | null;
  requestFingerprint: string;
  /** A draft stores the caller's sale, unpriced: derivation waits for emission. */
  input: SaleInvoiceInput;
}

export interface DraftForFinalization {
  status: InvoiceStatus;
  issuerId: string;
  environment: Environment;
  documentType: TimbreDocumentType;
  branchCode: string;
  terminalCode: string;
  identification: string;
  /**
   * The stored payload, **unnarrowed on purpose**. A draft written by this
   * version of Timbre is a `SaleInvoiceInput`, but a row written before the
   * derivation cutover holds the old XSD-shaped contract, and typing this as
   * the new shape would assert something about stored bytes that nothing has
   * checked. `finalizeInvoice` establishes which it is.
   */
  input: unknown;
}

export interface FinalizeDraftParams extends FinalizeInvoicePersistence {
  projectId: string;
  invoiceId: string;
  environment: Environment;
  documentType: TimbreDocumentType;
  branchCode: string;
  terminalCode: string;
}

export type FinalizeDraftOutcome =
  | { kind: "finalized"; invoice: StoredInvoice }
  /** The row was no longer a draft when the finalize transaction locked it. */
  | { kind: "not_draft" };

export interface InvoiceRepository {
  resolveInvoiceContext(
    projectId: string,
    issuerId: string,
  ): Promise<InvoiceContext | null>;
  /**
   * The account's monthly document ceiling and what it has used this month.
   *
   * ONE method for both numbers rather than two, because they are only ever
   * meaningful together: read separately they can be taken from either side
   * of a filing, and a screen would eventually show 101/100. The usage
   * endpoint answers from this same call, so what a customer is shown and
   * what they are held to cannot drift.
   *
   * `limit: null` is unlimited. The month is the calendar month in Costa
   * Rica, and `usedThisMonth` counts FINALIZED documents -- a draft is not a
   * filed document, and a document Hacienda later rejects still consumed a
   * signature, a consecutive and a place in the queue.
   */
  readDocumentAllowance(projectId: string): Promise<DocumentAllowance>;
  findByIdempotencyKey(
    projectId: string,
    key: string,
  ): Promise<StoredInvoice | null>;
  findForProject(
    projectId: string,
    invoiceId: string,
  ): Promise<StoredInvoice | null>;
  /**
   * The render row's status and the stored artifacts' hashes -- never their
   * bytes. Null when the invoice does not exist for this project.
   */
  findDeliverables(
    projectId: string,
    invoiceId: string,
  ): Promise<InvoiceDeliverables | null>;
  /** Artifacts older than the cutoff, oldest first -- the archival candidates. */
  listArchivableArtifacts(
    olderThan: Date,
    limit: number,
  ): Promise<
    {
      invoiceId: string;
      artifactType: string;
      content: Uint8Array;
      sha256: string;
    }[]
  >;
  /**
   * Delete an artifact row ONLY while it still carries this exact hash. True
   * when a row was removed; false when it was absent or its hash moved.
   */
  deleteArtifactByHash(
    invoiceId: string,
    artifactType: string,
    sha256: string,
  ): Promise<boolean>;
  loadDraftForFinalization(
    projectId: string,
    invoiceId: string,
  ): Promise<DraftForFinalization | null>;
  insertDraft(params: InsertDraftParams): Promise<StoredInvoice>;
  createFinalized(params: CreateFinalizedParams): Promise<StoredInvoice>;
  finalizeDraft(params: FinalizeDraftParams): Promise<FinalizeDraftOutcome>;
  markQueued(invoiceId: string): Promise<StoredInvoice>;
  listEvents(
    projectId: string,
    invoiceId: string,
  ): Promise<StoredInvoiceEvent[] | null>;
  /**
   * Read one artifact, scoped to the project, and append the
   * `artifact_downloaded` audit event in the SAME transaction — so the log can
   * never disagree with what was actually served.
   */
  downloadArtifact(
    projectId: string,
    invoiceId: string,
    artifactType: InvoiceArtifactType,
  ): Promise<DownloadArtifactOutcome>;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type InvoiceServiceErrorCode =
  | "issuer_not_found"
  | "unsupported_document_type"
  | "informacion_referencia_required"
  | "unsupported_field_for_document_type"
  | "receptor_required"
  | "invoice_not_found"
  | "artifact_not_found"
  /** The PDF was asked for, and the account did not include PDFs at acceptance. */
  | "representation_not_enabled"
  | "environment_mismatch"
  | "receiver_invalid"
  | "receiver_unconfirmed"
  | "expected_total_mismatch"
  | "sequence_not_found"
  | "consecutive_overflow"
  | "invalid_identification"
  | "idempotency_conflict"
  | "invalid_transition"
  | "queue_unavailable"
  /*
   * The account has filed its whole monthly allowance of real documents.
   *
   * A ceiling, not a fault: nothing is wrong with the request, and the same
   * request succeeds next month or once the deployment raises the number.
   * The engine holds one nullable integer per account and enforces it -- it
   * learns nothing about plans, prices or tiers, exactly as it learns nothing
   * from `accounts.max_issuers`.
   */
  | "document_limit_reached"
  // --- tax derivation --------
  // Every one of these is a REFUSAL, and every one fires strictly before a
  // consecutive is consumed: see `prepareFinalization`, which runs to
  // completion before the repository opens its numbering-and-freeze
  // transaction. An authoritative engine declines to issue rather than
  // issuing a document whose tax it had to guess.
  | "cabys_unknown"
  | "tariff_ambiguous"
  | "tax_supplied_by_caller"
  | "regime_unsupported"
  | "exoneration_not_found"
  | "exoneration_expired"
  | "exoneration_cabys_not_covered"
  | "exoneration_unavailable"
  | "exoneration_authorization_malformed"
  | "catalog_unavailable"
  | "draft_predates_derivation";

export class InvoiceServiceError extends Error {
  constructor(
    public readonly code: InvoiceServiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "InvoiceServiceError";
  }
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

export interface InvoiceServiceDependencies {
  repository: InvoiceRepository;
  /** Operator-configured compliance gate (see `config.receiverValidationPolicy`). */
  receiverValidationPolicy: ReceiverValidationPolicy;
  validateReceiver(
    identificacion: unknown,
    policy: ReceiverValidationPolicy,
  ): Promise<ReceiverValidationResult>;
  /** Enqueue the finalized invoice for downstream fiscal processing (the worker). */
  enqueueInvoice(invoiceId: string): Promise<void>;
  /**
   * Read-only slice of the CAByS catalog: issuance only ever looks codes up.
   * The SAME store the quote endpoint reads, which is what makes a quote and
   * the invoice that follows it agree.
   */
  cabysStore: Pick<CabysStore, "lookup">;
  /**
   * The issuer's tax regime, scoped to the project. `null` when the issuer
   * does not belong to the project or is inactive — the same verdict
   * `resolveInvoiceContext` reaches, asked of a different table.
   */
  loadIssuerTaxProfile(
    projectId: string,
    issuerId: string,
  ): Promise<IssuerTaxProfile | null>;
  /**
   * Hacienda's exoneration-authorization lookup. Required, not optional: a
   * service wired without one would answer a request that claims an
   * authorization by charging the full rate to a legally exempt buyer, which
   * is the single failure this path exists to prevent. It is consulted only
   * when a document actually carries an authorization number.
   */
  exonerationClient: ExonerationClient;
  /** Injectable for deterministic tests; defaults to the real calculator. */
  calculateInvoice?: (
    input: ElectronicInvoiceV44Input,
  ) => CalculatedElectronicInvoiceV44;
  /** Injectable clock; defaults to `() => new Date()`. */
  now?: () => Date;
  /** Injectable 8-digit security-code source (numbering); defaults to the CSPRNG one. */
  securityCode?: () => string;
}

export interface CreateInvoiceCommand {
  issuerId: string;
  environment?: Environment | undefined;
  branchCode: string;
  terminalCode: string;
  documentType: TimbreDocumentType;
  finalize: boolean;
  /** A description of a sale. Every tax and monetary field is derived from it. */
  invoice: SaleInvoiceInput;
}

export interface InvoiceOperationResult {
  invoice: StoredInvoice;
  /** Calculator warnings, present only when this call just computed a snapshot. */
  warnings?: CalculationWarning[] | undefined;
  /** True when an idempotent replay returned a previously-created invoice. */
  replay: boolean;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Stable JSON with recursively sorted object keys, re-exported from
 * `lib/canonical-json.ts` (the webhook outbox needs the identical
 * function to build the bytes an HMAC covers).
 */
export { canonicalJson };

/**
 * Re-exported so a reader of the persistence boundary can see what actually
 * lands in `calculated_snapshot` without chasing it into `calculator.ts`.
 */
export type { CalculatedInvoiceSnapshot };

/**
 * Fingerprint of the create request BODY (the idempotency key is deliberately
 * excluded — the key maps TO this fingerprint). A repeated key arriving with a
 * different body produces a different fingerprint and is rejected.
 */
export function computeRequestFingerprint(command: CreateInvoiceCommand): string {
  const fingerprintInput = {
    issuerId: command.issuerId,
    environment: command.environment ?? null,
    branchCode: command.branchCode,
    terminalCode: command.terminalCode,
    documentType: command.documentType,
    finalize: command.finalize,
    invoice: command.invoice,
  };
  return createHash("sha256").update(canonicalJson(fingerprintInput)).digest("hex");
}

/** Zip the calculated lines with their input lines into persistable line rows. */
export function buildLineRows(
  input: ElectronicInvoiceV44Input,
  calculated: CalculatedElectronicInvoiceV44,
): InvoiceLineInput[] {
  const inputLines = input.detalleServicio?.lineaDetalle ?? [];
  const byNumber = new Map(inputLines.map((line) => [line.numeroLinea, line]));
  return calculated.lines.map((line) => {
    const source = byNumber.get(line.numeroLinea);
    return {
      numeroLinea: line.numeroLinea,
      codigoCabys: source?.codigoCABYS ?? "",
      detalle: source?.detalle ?? "",
      kind: line.kind,
      status: line.status,
      montoTotalLinea: line.montoTotalLinea,
      lineSnapshot: line,
    };
  });
}

/**
 * Refusals raised by the derivation stack, which already spell their own
 * `.code` exactly as the design spec's error-contract table does. Listed
 * rather than pattern-matched so a code cannot reach a caller by accident: an
 * error class that grows a `.code` this table does not name keeps travelling
 * and is reported as an outage, which is the safe direction for something
 * nobody has decided the contract for.
 *
 * `catalog_version_split` is deliberately ABSENT. Two lines of one document
 * resolving against different catalog versions is an internal invariant
 * failure (a version activated mid-request), not a caller mistake, so it is
 * left to travel out as an outage the caller retries — exactly as the quote
 * endpoint treats it.
 */
const DERIVATION_REFUSALS = new Set<InvoiceServiceErrorCode>([
  "cabys_unknown",
  "tariff_ambiguous",
  "tax_supplied_by_caller",
  "regime_unsupported",
  "exoneration_not_found",
  "exoneration_expired",
  "exoneration_cabys_not_covered",
  "exoneration_unavailable",
  "catalog_unavailable",
  "draft_predates_derivation",
]);

/** Map a derivation/numbering/calculator error thrown inside finalization to a service error. */
function mapFinalizationError(error: unknown): never {
  if (error instanceof ExpectedTotalMismatchError) {
    throw new InvoiceServiceError("expected_total_mismatch", error.message);
  }
  if (error instanceof SequenceNotFoundError) {
    throw new InvoiceServiceError("sequence_not_found", error.message);
  }
  if (error instanceof ConsecutiveOverflowError) {
    throw new InvoiceServiceError("consecutive_overflow", error.message);
  }
  if (error instanceof InvalidIdentificationError) {
    throw new InvoiceServiceError("invalid_identification", error.message);
  }
  // Shared with the Hacienda layer, so it spells its code that layer's way,
  // and it is the one refusal here that is NOT a 422: a value that could not
  // be an authorization number at all is a malformed body field like any
  // other, and no request to Hacienda was made.
  if (error instanceof ExonerationAuthorizationFormatError) {
    throw new InvoiceServiceError(
      "exoneration_authorization_malformed",
      error.message,
    );
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (
    typeof code === "string" &&
    DERIVATION_REFUSALS.has(code as InvoiceServiceErrorCode)
  ) {
    throw new InvoiceServiceError(
      code as InvoiceServiceErrorCode,
      (error as Error).message,
    );
  }
  throw error;
}

// ---------------------------------------------------------------------------
// Assembling the document the calculator and the XML generator consume
// ---------------------------------------------------------------------------

/**
 * Identity the server owns, written as a placeholder until numbering runs.
 *
 * The caller's contract no longer carries `clave` or `numeroConsecutivo`
 * (see `sale-schema.ts`), and the repository overwrites both inside the same
 * transaction that allocates them, so neither of these values can reach a
 * persisted row, let alone a signed document. They exist only because the
 * FE 4.4 input type requires the fields to be present and well-formed while
 * the totals are computed — and the totals do not depend on them.
 */
const PLACEHOLDER_CLAVE = "0".repeat(50);
const PLACEHOLDER_CONSECUTIVO = "0".repeat(20);

/** CRC at par, used when the caller states no currency. */
const DEFAULT_CURRENCY: ResumenFactura["codigoTipoMoneda"] = {
  codigoMoneda: "CRC",
  tipoCambio: "1.00000",
};

/**
 * Turn the caller's sale plus the derived lines into the FE 4.4 input the rest
 * of the pipeline already consumes.
 *
 * Only three of the ResumenFactura's fields survive from the caller here
 * (`codigoTipoMoneda`, `medioPago`, `totalIVADevuelto`) because those are the
 * only three `calculateInvoice` reads; every other total below is a required
 * placeholder that the calculator recomputes and the XML generator takes from
 * the calculated resumen, never from this object.
 */
export function assembleSaleDocument(
  sale: SaleInvoiceInput,
  lines: LineaDetalle[],
  emissionDate: Date,
): ElectronicInvoiceV44Input {
  return {
    clave: PLACEHOLDER_CLAVE,
    numeroConsecutivo: PLACEHOLDER_CONSECUTIVO,
    fechaEmision: toCostaRicaXsdDateTime(emissionDate),
    proveedorSistemas: sale.proveedorSistemas,
    codigoActividadEmisor: sale.codigoActividadEmisor,
    ...(sale.codigoActividadReceptor !== undefined
      ? { codigoActividadReceptor: sale.codigoActividadReceptor }
      : {}),
    emisor: sale.emisor,
    ...(sale.receptor !== undefined ? { receptor: sale.receptor } : {}),
    condicionVenta: sale.condicionVenta,
    ...(sale.condicionVentaOtros !== undefined
      ? { condicionVentaOtros: sale.condicionVentaOtros }
      : {}),
    ...(sale.plazoCredito !== undefined
      ? { plazoCredito: sale.plazoCredito }
      : {}),
    detalleServicio: { lineaDetalle: lines },
    ...(sale.otherCharges ? { otrosCargos: sale.otherCharges } : {}),
    resumenFactura: {
      codigoTipoMoneda: sale.currency
        ? {
            codigoMoneda: sale.currency.code,
            tipoCambio: sale.currency.exchangeRate,
          }
        : DEFAULT_CURRENCY,
      ...(sale.paymentMethods ? { medioPago: sale.paymentMethods } : {}),
      ...(sale.ivaReturned !== undefined
        ? { totalIVADevuelto: sale.ivaReturned }
        : {}),
      totalVenta: "0",
      totalVentaNeta: "0",
      totalComprobante: "0",
    },
    ...(sale.informacionReferencia
      ? { informacionReferencia: sale.informacionReferencia }
      : {}),
    ...(sale.otros ? { otros: sale.otros } : {}),
    ...(sale.expectedTotal !== undefined
      ? { expectedTotal: sale.expectedTotal }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export function createInvoiceService(dependencies: InvoiceServiceDependencies) {
  const {
    repository,
    receiverValidationPolicy,
    validateReceiver,
    enqueueInvoice,
    cabysStore,
    loadIssuerTaxProfile,
    exonerationClient,
  } = dependencies;
  const calculate = dependencies.calculateInvoice ?? defaultCalculateInvoice;
  const now = dependencies.now ?? (() => new Date());
  const securityCode = dependencies.securityCode ?? defaultSecurityCodeGenerator;

  /**
   * The compliance gate this service owns:
   *  - always reject a confirmed-invalid receiver, regardless of policy;
   *  - under `required`, also reject when the registry could not confirm it
   *    ("unknown"); under `best_effort`, tolerate "unknown" and record the
   *    warning; `disabled` never reaches a blocking decision.
   */
  async function gateReceiver(
    identificacion: unknown,
  ): Promise<ReceiverValidationResult> {
    if (identificacion === undefined) {
      // No receiver on the document -- lawful on TE/NC/ND, and refused
      // earlier by `assertReceptorPresence` on FE. There is nothing to look
      // up, so the honest record is "not confirmed, and here is why";
      // `required` does not refuse it, because the policy governs whether an
      // identification we were GIVEN checks out, not whether one exists.
      return {
        status: "unknown",
        source: "local",
        checkedAt: new Date().toISOString(),
        warning:
          "The document carries no receptor, which its type permits; no registry lookup was made",
      };
    }
    const result = await validateReceiver(identificacion, receiverValidationPolicy);
    if (result.status === "invalid") {
      throw new InvoiceServiceError(
        "receiver_invalid",
        result.warning ??
          "The receiver identification is invalid according to the taxpayer registry",
      );
    }
    if (result.status === "unknown" && receiverValidationPolicy === "required") {
      throw new InvoiceServiceError(
        "receiver_unconfirmed",
        result.warning ??
          "The receiver could not be confirmed and the required policy forbids proceeding",
      );
    }
    return result;
  }

  /**
   * Refuse when the account has filed its whole monthly allowance.
   *
   * Called only on the paths that FINALIZE, and only after an idempotency
   * replay has been answered. Both of those matter:
   *
   * - a draft consumes nothing, so refusing one would stop a customer
   *   preparing next month's work at the exact moment they most need to;
   * - a client that filed its last permitted document, lost the response and
   *   retried is asking what happened to a document it already has, not for
   *   one more. Refusing the retry would leave it unable to ever learn that
   *   document's clave.
   *
   * Sandbox is never bounded. It costs a deployment nothing real and is where
   * an integrator does the work that makes them worth having.
   *
   * Like every other refusal on this path it fires strictly BEFORE a
   * consecutive is consumed, so a rejected filing leaves no gap in a fiscal
   * sequence.
   */
  async function assertWithinDocumentAllowance(
    projectId: string,
    environment: Environment,
  ): Promise<void> {
    if (environment !== "production") return;

    const allowance = await repository.readDocumentAllowance(projectId);
    if (allowance.limit === null) return;
    if (allowance.usedThisMonth < allowance.limit) return;

    throw new InvoiceServiceError(
      "document_limit_reached",
      `This account has filed ${allowance.usedThisMonth} of its ${allowance.limit} documents for the month`,
    );
  }

  interface PreparedFinalization {
    finalizedInput: ElectronicInvoiceV44Input;
    calculated: CalculatedInvoiceSnapshot;
    emissionDate: Date;
    cabysCatalogVersionId: string;
  }

  /**
   * Everything that must succeed before a fiscal number may be consumed:
   * derive the tax, assemble the document, and compute its totals.
   *
   * **Emission-date semantics, because they surprise people.**
   * `emissionDate` is `now()` at FINALIZATION, not when the draft was created,
   * and `asOf` comes from it. So a draft created today and finalized next
   * month derives against next month's catalog. That is correct — a
   * document's tax is the tax in force when it is emitted, and the emission
   * date is what Hacienda reads — but it means `asOf` must never be taken
   * from the draft's creation time, and that a draft is deliberately stored
   * unpriced.
   *
   * **Nothing here numbers anything.** Every refusal below therefore precedes
   * the consecutive: numbering runs inside the repository's freeze
   * transaction (`allocateNumbering` in `createFinalized` / `finalizeDraft`),
   * which the callers only open once this function has returned. A consecutive
   * consumed and then discarded is a permanent gap in a fiscal sequence,
   * visible to Hacienda forever, so this ordering is a property to preserve,
   * not an accident of where the code happens to sit.
   */
  async function prepareFinalization(
    projectId: string,
    issuerId: string,
    sale: SaleInvoiceInput,
  ): Promise<PreparedFinalization> {
    const emissionDate = now();
    // Costa Rica is UTC-6 with no DST, so a UTC date is wrong for six hours of
    // every day -- exactly long enough to derive against the wrong catalog
    // version on the day one takes effect.
    const asOf = toCostaRicaDateString(emissionDate);

    const issuer = await loadIssuerTaxProfile(projectId, issuerId);
    if (!issuer) {
      throw new InvoiceServiceError(
        "issuer_not_found",
        "Issuer does not belong to this project or is inactive",
      );
    }

    try {
      // Once per document, before any line is derived: an authorization is a
      // property of the buyer and the date, so a per-line lookup would be the
      // same question asked N times -- and could answer differently mid-loop
      // if the cache expired between lines.
      const exoneration = sale.exoneration
        ? await resolveExoneration({
            authorizationNumber: sale.exoneration.authorizationNumber,
            asOf,
            client: exonerationClient,
          })
        : undefined;

      // The SAME assembly the quote endpoint runs, imported rather than
      // reimplemented. Two copies of this is precisely how a quote and the
      // invoice that follows it would start to disagree.
      const derived = await deriveSaleLines({
        lines: sale.lines,
        issuer,
        asOf,
        cabysStore,
        exoneration,
      });

      const finalizedInput = assembleSaleDocument(
        sale,
        derived.lines,
        emissionDate,
      );
      const calculated = calculate(finalizedInput);

      return {
        finalizedInput,
        calculated: { ...calculated, provenance: derived.provenance },
        emissionDate,
        cabysCatalogVersionId: derived.catalogVersion,
      };
    } catch (error) {
      mapFinalizationError(error);
    }
  }

  function persistenceFrom(
    identification: string,
    prepared: PreparedFinalization,
    receiverValidation: ReceiverValidationResult,
  ): FinalizeInvoicePersistence {
    const { finalizedInput, calculated } = prepared;
    return {
      identification,
      emissionDate: prepared.emissionDate,
      securityCode,
      input: finalizedInput,
      calculated,
      receiverValidation,
      currency: finalizedInput.resumenFactura.codigoTipoMoneda.codigoMoneda,
      totalComprobante: calculated.totalComprobante,
      cabysCatalogVersionId: prepared.cabysCatalogVersionId,
      lines: buildLineRows(finalizedInput, calculated),
    };
  }

  /**
   * Re-validate the caller's sale in the service rather than trust the HTTP
   * boundary that already parsed it: refusing caller-supplied tax is a fiscal
   * guarantee, not a transport concern, and this service is also called
   * directly (the sandbox acceptance harness, the integration tests).
   */
  function parseSale(sale: unknown): SaleInvoiceInput {
    try {
      return saleInvoiceSchema.parse(sale);
    } catch (error) {
      // `saleLineSchema` throws `CallerSuppliedTaxError` out of its
      // `z.preprocess`, so a migrating caller gets `tax_supplied_by_caller`
      // rather than zod's "unrecognized key". Anything else is an ordinary
      // validation failure and travels out unchanged.
      mapFinalizationError(error);
    }
  }

  /** Enqueue then flip finalized -> queued. Enqueue failure is soft: the row stays finalized. */
  async function enqueueBestEffort(invoice: StoredInvoice): Promise<StoredInvoice> {
    try {
      await enqueueInvoice(invoice.id);
    } catch {
      return invoice;
    }
    return repository.markQueued(invoice.id);
  }

  /**
   * Only `FacturaElectronica` has a generator today. Numbering happily allocates
   * a clave for any type, and the worker would then render an FE document into
   * it — so this guard runs BEFORE a consecutive is consumed, not after.
   */
  const ISSUABLE: readonly TimbreDocumentType[] = ["FE", "TE", "NC", "ND"];

  function assertIssuable(documentType: TimbreDocumentType): void {
    if (!ISSUABLE.includes(documentType)) {
      throw new InvoiceServiceError(
        "unsupported_document_type",
        `'${documentType}' has no XML generator yet; issuable types are ${ISSUABLE.join(", ")}`,
      );
    }
  }

  /**
   * A credit or debit note exists ONLY as a correction of a document Hacienda
   * knows. Both XSDs make InformacionReferencia mandatory (`minOccurs` 1), and
   * the referenced numero must be the document's 50-character clave --
   * Hacienda verifies it against its own database and rejects unknown ones
   * (-29, seen live). Enforcing this before numbering keeps a refused note
   * from consuming a consecutive.
   */
  const NOTE_TYPES: readonly TimbreDocumentType[] = ["NC", "ND"];

  function assertNoteHasReference(
    documentType: TimbreDocumentType,
    sale: SaleInvoiceInput,
  ): void {
    if (!NOTE_TYPES.includes(documentType)) return;
    const label =
      documentType === "NC" ? "Nota de Credito" : "Nota de Debito";
    const refs = sale.informacionReferencia ?? [];
    if (refs.length === 0) {
      throw new InvoiceServiceError(
        "informacion_referencia_required",
        `A ${label} requires at least one informacionReferencia entry identifying the document being corrected`,
      );
    }
    for (const ref of refs) {
      if (!/^[0-9A-Za-z]{50}$/.test(ref.numero ?? "")) {
        throw new InvoiceServiceError(
          "informacion_referencia_required",
          `Every informacionReferencia entry on a ${label} must carry numero: the 50-character clave of the referenced document`,
        );
      }
    }
  }

  /**
   * `TiqueteElectronico_V4.4.xsd` declares no `CodigoActividadReceptor` and no
   * `TipoTransaccion` -- not optional, absent. A caller who sends either meant
   * something by it, so the document is refused rather than issued with the
   * field quietly dropped. Both checks run before numbering, so a refusal
   * never leaves a gap in a fiscal sequence.
   */
  function assertTiqueteIsIssuable(
    documentType: TimbreDocumentType,
    sale: SaleInvoiceInput,
  ): void {
    if (documentType !== "TE") return;
    if (sale.codigoActividadReceptor !== undefined) {
      throw new InvoiceServiceError(
        "unsupported_field_for_document_type",
        "A Tiquete Electronico cannot carry codigoActividadReceptor: its schema declares no such element. Issue an FE if the buyer's activity code has to appear on the document",
      );
    }
    const withTransactionType = sale.lines.find(
      (line) => line.transactionType !== undefined,
    );
    if (withTransactionType !== undefined) {
      throw new InvoiceServiceError(
        "unsupported_field_for_document_type",
        `A Tiquete Electronico cannot carry transactionType (line ${withTransactionType.lineNumber}): its schema declares no such element`,
      );
    }
  }

  /**
   * Only `FacturaElectronica_V4.4.xsd` declares `Receptor` with `minOccurs` 1;
   * TE, NC and ND all make it optional. Timbre enforces exactly that -- being
   * stricter would make a tiquete to a walk-in customer unissuable, and being
   * laxer would produce an FE that xmllint refuses after a consecutive is
   * already spent.
   */
  function assertReceptorPresence(
    documentType: TimbreDocumentType,
    sale: SaleInvoiceInput,
  ): void {
    if (documentType !== "FE") return;
    if (sale.receptor === undefined) {
      throw new InvoiceServiceError(
        "receptor_required",
        "A Factura Electronica requires a receptor; issue a Tiquete Electronico for a sale to an unidentified buyer",
      );
    }
  }

  /**
   * Every rule that depends on the document type AND the payload together.
   * Run at creation and again at finalization: creation catches the caller's
   * mistake immediately, finalization catches a stored draft written before
   * the rule existed. Both run ahead of any numbering.
   */
  function assertPerTypeRules(
    documentType: TimbreDocumentType,
    sale: SaleInvoiceInput,
  ): void {
    assertReceptorPresence(documentType, sale);
    assertNoteHasReference(documentType, sale);
    assertTiqueteIsIssuable(documentType, sale);
  }

  async function createInvoice(
    projectId: string,
    command: CreateInvoiceCommand,
    idempotencyKey: string | null,
  ): Promise<InvoiceOperationResult> {
    assertIssuable(command.documentType);
    // Before anything is written or looked up: a payload still speaking the
    // pre-derivation contract is refused here, whether it is destined for a
    // draft or for immediate issuance. Storing one would only defer the same
    // refusal to finalization, against a row nobody can fix.
    const sale = parseSale(command.invoice);
    assertPerTypeRules(command.documentType, sale);
    const fingerprint = computeRequestFingerprint(command);

    const context = await repository.resolveInvoiceContext(
      projectId,
      command.issuerId,
    );
    if (!context) {
      throw new InvoiceServiceError(
        "issuer_not_found",
        "Issuer does not belong to this project or is inactive",
      );
    }
    if (command.environment && command.environment !== context.environment) {
      throw new InvoiceServiceError(
        "environment_mismatch",
        `Requested environment '${command.environment}' does not match the project environment '${context.environment}'`,
      );
    }
    const environment = context.environment;

    if (idempotencyKey) {
      const existing = await repository.findByIdempotencyKey(
        projectId,
        idempotencyKey,
      );
      if (existing) {
        assertFingerprintMatches(existing, fingerprint);
        return { invoice: existing, replay: true };
      }
    }

    if (!command.finalize) {
      const invoice = await insertDraftHandlingRace(
        projectId,
        command,
        sale,
        fingerprint,
        idempotencyKey,
        environment,
      );
      return invoice;
    }

    await assertWithinDocumentAllowance(projectId, environment);

    const prepared = await prepareFinalization(
      projectId,
      command.issuerId,
      sale,
    );
    const receiverValidation = await gateReceiver(
      prepared.finalizedInput.receptor?.identificacion,
    );
    const persistence = persistenceFrom(
      context.identification,
      prepared,
      receiverValidation,
    );

    let finalized: StoredInvoice;
    try {
      finalized = await repository.createFinalized({
        projectId,
        issuerId: command.issuerId,
        environment,
        documentType: command.documentType,
        branchCode: command.branchCode,
        terminalCode: command.terminalCode,
        idempotencyKey,
        requestFingerprint: fingerprint,
        ...persistence,
      });
    } catch (error) {
      if (isUniqueViolation(error) && idempotencyKey) {
        const winner = await repository.findByIdempotencyKey(
          projectId,
          idempotencyKey,
        );
        if (winner) {
          assertFingerprintMatches(winner, fingerprint);
          return { invoice: winner, replay: true };
        }
      }
      mapFinalizationError(error);
    }

    const queued = await enqueueBestEffort(finalized);
    return {
      invoice: queued,
      warnings: prepared.calculated.warnings,
      replay: false,
    };
  }

  function assertFingerprintMatches(
    existing: StoredInvoice,
    fingerprint: string,
  ): void {
    if (existing.requestFingerprint !== fingerprint) {
      throw new InvoiceServiceError(
        "idempotency_conflict",
        "The idempotency key was already used with a different request body",
      );
    }
  }

  async function insertDraftHandlingRace(
    projectId: string,
    command: CreateInvoiceCommand,
    sale: SaleInvoiceInput,
    fingerprint: string,
    idempotencyKey: string | null,
    environment: Environment,
  ): Promise<InvoiceOperationResult> {
    try {
      const invoice = await repository.insertDraft({
        projectId,
        issuerId: command.issuerId,
        environment,
        documentType: command.documentType,
        branchCode: command.branchCode,
        terminalCode: command.terminalCode,
        idempotencyKey,
        requestFingerprint: fingerprint,
        input: sale,
      });
      return { invoice, replay: false };
    } catch (error) {
      if (isUniqueViolation(error) && idempotencyKey) {
        const winner = await repository.findByIdempotencyKey(
          projectId,
          idempotencyKey,
        );
        if (winner) {
          assertFingerprintMatches(winner, fingerprint);
          return { invoice: winner, replay: true };
        }
      }
      throw error;
    }
  }

  async function finalizeInvoice(
    projectId: string,
    invoiceId: string,
  ): Promise<InvoiceOperationResult> {
    const draft = await repository.loadDraftForFinalization(projectId, invoiceId);
    if (!draft) {
      throw new InvoiceServiceError(
        "invoice_not_found",
        "Invoice does not exist for this project",
      );
    }
    if (draft.status !== "draft") {
      throw new InvoiceServiceError(
        "invalid_transition",
        `Only a draft invoice can be finalized; this invoice is '${draft.status}'`,
      );
    }
    // A draft stored before this guard existed must not slip through finalize.
    assertIssuable(draft.documentType);

    // A draft written before the derivation cutover holds the old XSD-shaped
    // contract, and it is refused with its OWN error. Checked ahead of
    // `parseSale` deliberately: left to the parser, stored data written under
    // one contract would be reported as a caller mistake on a request that
    // carries no payload at all -- an error message about fields the caller
    // never sent, pointing at the wrong thing entirely.
    const staleKey = preDerivationDraftKey(draft.input);
    if (staleKey !== null) {
      mapFinalizationError(new DraftPredatesDerivationError(staleKey));
    }

    const storedSale = parseSale(draft.input);
    // Same reasoning as `assertIssuable` above: what a draft was ALLOWED to be
    // when it was written is not what it must satisfy when it is numbered. A
    // per-type rule added after the draft was stored has to refuse it here,
    // while the refusal is still free -- past this point a consecutive is
    // spent and the only remaining verdict is the worker's XSD failure.
    assertPerTypeRules(draft.documentType, storedSale);

    const prepared = await prepareFinalization(
      projectId,
      draft.issuerId,
      storedSale,
    );
    const receiverValidation = await gateReceiver(
      prepared.finalizedInput.receptor?.identificacion,
    );
    const persistence = persistenceFrom(
      draft.identification,
      prepared,
      receiverValidation,
    );

    let outcome: FinalizeDraftOutcome;
    try {
      outcome = await repository.finalizeDraft({
        projectId,
        invoiceId,
        environment: draft.environment,
        documentType: draft.documentType,
        branchCode: draft.branchCode,
        terminalCode: draft.terminalCode,
        ...persistence,
      });
    } catch (error) {
      mapFinalizationError(error);
    }
    if (outcome.kind === "not_draft") {
      throw new InvoiceServiceError(
        "invalid_transition",
        "The invoice was already finalized by a concurrent request",
      );
    }

    const queued = await enqueueBestEffort(outcome.invoice);
    return {
      invoice: queued,
      warnings: prepared.calculated.warnings,
      replay: false,
    };
  }

  async function getInvoice(
    projectId: string,
    invoiceId: string,
  ): Promise<StoredInvoice | null> {
    return repository.findForProject(projectId, invoiceId);
  }

  /**
   * Serve the frozen tax provenance for one invoice: why every line was
   * taxed the way it was, as derivation recorded it at finalization. The
   * catalog moves; this does not -- which is precisely what makes it useful
   * to an integrator auditing a PAST invoice.
   */
  async function getInvoiceProvenance(
    projectId: string,
    invoiceId: string,
  ): Promise<{
    cabysCatalogVersionId: string | null;
    provenance: TaxProvenance[];
  } | null> {
    const invoice = await repository.findForProject(projectId, invoiceId);
    if (!invoice) {
      return null;
    }
    return {
      cabysCatalogVersionId: invoice.cabysCatalogVersionId,
      provenance: invoice.calculated?.provenance ?? [],
    };
  }

  async function listEvents(
    projectId: string,
    invoiceId: string,
  ): Promise<StoredInvoiceEvent[] | null> {
    return repository.listEvents(projectId, invoiceId);
  }

  /**
   * Serve one fiscal artifact to an authorized caller.
   *
   * "Missing artifact" and "missing invoice" are distinct 404s on purpose: the
   * first tells an integrator to wait for the invoice to reach that stage, the
   * second that the id is wrong. Neither reveals anything about another project.
   */
  async function getArtifact(
    projectId: string,
    invoiceId: string,
    artifactType: InvoiceArtifactType,
  ): Promise<StoredInvoiceArtifact> {
    const outcome = await repository.downloadArtifact(
      projectId,
      invoiceId,
      artifactType,
    );
    if (outcome.kind === "invoice_not_found") {
      throw new InvoiceServiceError(
        "invoice_not_found",
        "Invoice does not exist for this project",
      );
    }
    if (outcome.kind === "artifact_not_found") {
      // A missing PDF is usually "not yet". When it is "never, for this
      // plan", saying so is what stops an integrator polling forever.
      if (artifactType === REPRESENTATION_PDF_ARTIFACT) {
        const deliverables = await repository.findDeliverables(
          projectId,
          invoiceId,
        );
        if (deliverables?.renderStatus === "not_enabled") {
          throw new InvoiceServiceError(
            "representation_not_enabled",
            REPRESENTATION_NOT_ENABLED_MESSAGE,
          );
        }
      }
      throw new InvoiceServiceError(
        "artifact_not_found",
        `The invoice has no '${artifactType}' artifact yet`,
      );
    }
    return outcome.artifact;
  }

  /**
   * The representation state and the downloadable artifacts of one invoice,
   * for `GET /invoices/{id}`. Null when the invoice is not this project's.
   */
  async function getInvoiceDeliverables(
    projectId: string,
    invoice: Pick<StoredInvoice, "id" | "status">,
  ): Promise<{
    representation: InvoiceRepresentation;
    artifacts: InvoiceArtifactLink[];
  } | null> {
    const deliverables = await repository.findDeliverables(
      projectId,
      invoice.id,
    );
    if (!deliverables) return null;
    return {
      representation: describeRepresentation(invoice.status, deliverables),
      artifacts: artifactLinks(invoice.id, deliverables.artifacts),
    };
  }

  async function retryInvoice(
    projectId: string,
    invoiceId: string,
  ): Promise<StoredInvoice> {
    const invoice = await repository.findForProject(projectId, invoiceId);
    if (!invoice) {
      throw new InvoiceServiceError(
        "invoice_not_found",
        "Invoice does not exist for this project",
      );
    }
    if (invoice.status === "queued") {
      return invoice;
    }
    if (invoice.status !== "finalized") {
      throw new InvoiceServiceError(
        "invalid_transition",
        `Only a finalized invoice awaiting enqueue can be retried; this invoice is '${invoice.status}'`,
      );
    }
    try {
      await enqueueInvoice(invoice.id);
    } catch {
      throw new InvoiceServiceError(
        "queue_unavailable",
        "The invoice is finalized but could not be enqueued for processing",
      );
    }
    return repository.markQueued(invoice.id);
  }

  return {
    createInvoice,
    finalizeInvoice,
    getInvoice,
    getInvoiceProvenance,
    getInvoiceDeliverables,
    getArtifact,
    listEvents,
    retryInvoice,
  };
}

export type InvoiceService = ReturnType<typeof createInvoiceService>;
