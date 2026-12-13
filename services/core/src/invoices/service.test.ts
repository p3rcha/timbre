import { beforeEach, describe, expect, test } from "bun:test";
import { ZodError } from "zod";

import fixtureDocument from "../../test/fixtures/fiscal/fe-complete.json";
import { CatalogUnavailableError } from "../cabys/store";
import type { CabysFact } from "../cabys/types";
import type {
  ReceiverValidationPolicy,
  ReceiverValidationResult,
} from "../fiscal/v4.4/receiver";
import type { TaxProvenance } from "../fiscal/v4.4/tax/types";
import type { TimbreDocumentType } from "../fiscal/numbering";
import {
  ExonerationHttpTimeoutError,
  type ExonerationClient,
  type ExonerationGrant,
} from "../hacienda/exoneration-client";
import {
  ARTIFACT_DOWNLOAD_EVENT,
  REPRESENTATION_PDF_ARTIFACT,
  SIGNED_XML_ARTIFACT,
} from "./artifacts";
import { createQuoteService } from "./quote-service";
import type { SaleInvoiceInput } from "./sale-schema";
import {
  createInvoiceService,
  describeRepresentation,
  InvoiceServiceError,
  REPRESENTATION_NOT_ENABLED_MESSAGE,
  type CalculatedInvoiceSnapshot,
  type CreateInvoiceCommand,
  type DraftForFinalization,
  type InvoiceRepository,
  type InvoiceStatus,
  type StoredInvoice,
  type StoredInvoiceEvent,
} from "./service";

/**
 * Service-layer tests for the invoice lifecycle. The repository is an in-memory
 * fake (no Postgres) that faithfully models the behaviors the service relies
 * on: project-scoped idempotency uniqueness, draft/finalize/queue transitions,
 * fabricated numbering, and an append-only event log. Real Postgres behavior
 * (row-locked numbering, the immutability trigger, idempotency races) is
 * exercised separately in `repository.integration.test.ts`.
 *
 * The fake counts CONSECUTIVES CONSUMED, because the ordering property this
 * task turns on cannot be observed any other way: a consecutive taken and then
 * discarded is a permanent gap in a fiscal sequence, visible to Hacienda
 * forever, so every refusal has to fire before numbering rather than merely
 * before the response.
 */

const PROJECT_A = "11111111-1111-4111-8111-111111111111";
const PROJECT_B = "99999999-9999-4999-8999-999999999999";
const ISSUER_ID = "22222222-2222-4222-8222-222222222222";
const IDENTIFICATION = "3101123456";
const CATALOG_VERSION = "44444444-4444-4444-8444-444444444444";

/** A 13% goods code. 2 x 5000 = 10000, +13% = 11300. */
const HARINA: CabysFact = {
  code: "2312000000300",
  description: "Harina de arroz",
  rate: "13.00",
  isService: false,
  status: "",
  catalogVersionId: CATALOG_VERSION,
};

/** Hand-computed from HARINA above, never read back out of the calculator. */
const SALE_TOTAL = "11300.00000";

/** A 100% grant covering the harina line, in force through 2026. */
const GRANT: ExonerationGrant = {
  authorizationNumber: "AL-12345678-90",
  tipoDocumentoEX1: "03",
  nombreInstitucion: "03",
  fechaEmisionEX: "2026-01-15T00:00:00-06:00",
  validFrom: "2026-01-15",
  validUntil: "2026-12-31",
  percentage: "100.00",
  coveredCabys: [HARINA.code],
};

/**
 * A sale-shaped document. Identity blocks are lifted from the repository's
 * complete FE fixture so they stay realistic; the sale itself is the smallest
 * thing whose tax can be checked by hand.
 */
const SALE_INVOICE: SaleInvoiceInput = {
  proveedorSistemas: fixtureDocument.proveedorSistemas,
  codigoActividadEmisor: fixtureDocument.codigoActividadEmisor,
  emisor: fixtureDocument.emisor as SaleInvoiceInput["emisor"],
  receptor: fixtureDocument.receptor as SaleInvoiceInput["receptor"],
  condicionVenta: "01",
  lines: [
    {
      lineNumber: 1,
      cabys: HARINA.code,
      detail: "Harina de arroz",
      quantity: "2",
      unitOfMeasure: "Unid",
      unitPrice: "5000",
    },
  ],
};

function saleInvoice(
  overrides: Partial<SaleInvoiceInput> = {},
): SaleInvoiceInput {
  return { ...SALE_INVOICE, ...overrides };
}

interface FakeInvoiceRow extends StoredInvoice {
  input: unknown;
  calculatedSnapshot: CalculatedInvoiceSnapshot | null;
  events: StoredInvoiceEvent[];
  /** Artifacts the worker would have written (the download path). */
  artifacts: Map<string, { content: Uint8Array; sha256: string; createdAt: Date }>;
  /** `representation_renders.status`, or absent when no render row exists. */
  renderStatus?: string | null;
}

function createFakeRepository(
  options: {
    environment?: "sandbox" | "production" | undefined;
    documentAllowance?:
      | { limit: number | null; usedThisMonth: number }
      | undefined;
  } = {},
) {
  const environment = options.environment ?? "sandbox";
  const documentAllowance = options.documentAllowance ?? {
    limit: null,
    usedThisMonth: 0,
  };
  const rows = new Map<string, FakeInvoiceRow>();
  let counter = 0;
  const nextId = () => `invoice-${++counter}`;
  /**
   * Consecutives consumed. In the real repository numbering runs inside the
   * freeze transaction (`allocateNumbering` in `createFinalized` /
   * `finalizeDraft`), so these two methods are exactly where the count belongs.
   */
  const sequence = { consumed: 0 };

  const keyOf = (projectId: string, key: string) => `${projectId}::${key}`;
  const byKey = new Map<string, string>();

  function record(
    row: FakeInvoiceRow,
    type: string,
    fromStatus: InvoiceStatus | null,
    toStatus: InvoiceStatus | null,
    detail?: unknown,
  ) {
    row.events.push({
      id: `${row.id}-event-${row.events.length + 1}`,
      type,
      fromStatus,
      toStatus,
      detail: detail ?? null,
      createdAt: new Date(),
    });
  }

  function reserveKey(projectId: string, key: string | null, id: string) {
    if (!key) return;
    const composite = keyOf(projectId, key);
    if (byKey.has(composite)) {
      const error = new Error("duplicate idempotency key") as Error & {
        code: string;
      };
      error.code = "23505";
      throw error;
    }
    byKey.set(composite, id);
  }

  function toStored(row: FakeInvoiceRow): StoredInvoice {
    const { input, calculatedSnapshot, events, artifacts, renderStatus, ...stored } =
      row;
    void renderStatus;
    void input;
    void calculatedSnapshot;
    void events;
    void artifacts;
    return { ...stored };
  }

  const repository: InvoiceRepository = {
    async resolveInvoiceContext(_projectId, issuerId) {
      if (issuerId !== ISSUER_ID) return null;
      return { environment, identification: IDENTIFICATION };
    },
    async readDocumentAllowance() {
      return {
        environment,
        periodStart: "2026-07-01T00:00:00-06:00",
        ...documentAllowance,
      };
    },
    async findByIdempotencyKey(projectId, key) {
      const id = byKey.get(keyOf(projectId, key));
      const row = id ? rows.get(id) : undefined;
      return row ? toStored(row) : null;
    },
    async findForProject(projectId, invoiceId) {
      const row = rows.get(invoiceId);
      return row && row.projectId === projectId ? toStored(row) : null;
    },
    async findDeliverables(projectId, invoiceId) {
      const row = rows.get(invoiceId);
      if (!row || row.projectId !== projectId) return null;
      return {
        renderStatus: row.renderStatus ?? null,
        artifacts: [...row.artifacts].map(([type, artifact]) => ({
          type,
          sha256: artifact.sha256,
        })),
      };
    },
    async loadDraftForFinalization(projectId, invoiceId) {
      const row = rows.get(invoiceId);
      if (!row || row.projectId !== projectId) return null;
      const draft: DraftForFinalization = {
        status: row.status,
        issuerId: row.issuerId,
        environment: row.environment,
        documentType: row.documentType,
        branchCode: row.branchCode,
        terminalCode: row.terminalCode,
        identification: IDENTIFICATION,
        input: row.input,
      };
      return draft;
    },
    async insertDraft(params) {
      const id = nextId();
      reserveKey(params.projectId, params.idempotencyKey, id);
      const row: FakeInvoiceRow = {
        id,
        projectId: params.projectId,
        issuerId: params.issuerId,
        environment: params.environment,
        documentType: params.documentType,
        status: "draft",
        branchCode: params.branchCode,
        terminalCode: params.terminalCode,
        idempotencyKey: params.idempotencyKey,
        requestFingerprint: params.requestFingerprint,
        clave: null,
        numeroConsecutivo: null,
        totalComprobante: null,
        currency: null,
        receiverValidation: null,
        cabysCatalogVersionId: null,
        createdAt: new Date(),
        finalizedAt: null,
        input: params.input,
        calculatedSnapshot: null,
        events: [],
        artifacts: new Map(),
      };
      rows.set(id, row);
      record(row, "created", null, "draft");
      return toStored(row);
    },
    async createFinalized(params) {
      const id = nextId();
      reserveKey(params.projectId, params.idempotencyKey, id);
      sequence.consumed += 1;
      const row: FakeInvoiceRow = {
        id,
        projectId: params.projectId,
        issuerId: params.issuerId,
        environment: params.environment,
        documentType: params.documentType,
        status: "finalized",
        branchCode: params.branchCode,
        terminalCode: params.terminalCode,
        idempotencyKey: params.idempotencyKey,
        requestFingerprint: params.requestFingerprint,
        clave: `CLAVE-${id}`,
        numeroConsecutivo: `CONSECUTIVO-${id}`,
        totalComprobante: params.totalComprobante,
        currency: params.currency,
        receiverValidation: params.receiverValidation,
        cabysCatalogVersionId: params.cabysCatalogVersionId,
        createdAt: new Date(),
        finalizedAt: new Date(),
        input: {
          ...params.input,
          clave: "50601072226031012345601000010100000000019999999999",
          numeroConsecutivo: "00100001010000000001",
        },
        calculatedSnapshot: params.calculated,
        events: [],
        artifacts: new Map(),
      };
      rows.set(id, row);
      record(row, "created", null, "draft");
      record(row, "finalized", "draft", "finalized");
      return toStored(row);
    },
    async finalizeDraft(params) {
      const row = rows.get(params.invoiceId);
      if (!row || row.projectId !== params.projectId) {
        return { kind: "not_draft" };
      }
      if (row.status !== "draft") {
        return { kind: "not_draft" };
      }
      sequence.consumed += 1;
      row.status = "finalized";
      row.clave = `CLAVE-${row.id}`;
      row.numeroConsecutivo = `CONSECUTIVO-${row.id}`;
      row.totalComprobante = params.totalComprobante;
      row.currency = params.currency;
      row.receiverValidation = params.receiverValidation;
      row.cabysCatalogVersionId = params.cabysCatalogVersionId;
      row.finalizedAt = new Date();
      row.input = params.input;
      row.calculatedSnapshot = params.calculated;
      record(row, "finalized", "draft", "finalized");
      return { kind: "finalized", invoice: toStored(row) };
    },
    async markQueued(invoiceId) {
      const row = rows.get(invoiceId);
      if (!row) throw new Error("markQueued: row not found");
      if (row.status === "finalized") {
        row.status = "queued";
        record(row, "queued", "finalized", "queued");
      }
      return toStored(row);
    },
    async listEvents(projectId, invoiceId) {
      const row = rows.get(invoiceId);
      if (!row || row.projectId !== projectId) return null;
      return row.events.map((event) => ({ ...event }));
    },
    async listArchivableArtifacts() {
      return [];
    },
    async deleteArtifactByHash() {
      return false;
    },

    async downloadArtifact(projectId, invoiceId, artifactType) {
      const row = rows.get(invoiceId);
      if (!row || row.projectId !== projectId) {
        return { kind: "invoice_not_found" };
      }
      const artifact = row.artifacts.get(artifactType);
      if (!artifact) {
        return { kind: "artifact_not_found" };
      }
      // Mirrors the real repository: the audit event is appended in the same
      // unit of work that reads the bytes.
      record(row, ARTIFACT_DOWNLOAD_EVENT, null, null, {
        artifact: artifactType,
        sha256: artifact.sha256,
      });
      return {
        kind: "artifact",
        artifact: {
          invoiceId,
          artifactType,
          content: artifact.content,
          sha256: artifact.sha256,
          createdAt: artifact.createdAt,
          clave: row.clave,
        },
      };
    },
  };

  return { repository, rows, sequence };
}

function validReceiver(): ReceiverValidationResult {
  return { status: "valid", source: "registry", checkedAt: new Date().toISOString() };
}

interface Harness {
  service: ReturnType<typeof createInvoiceService>;
  /**
   * A quote service wired to the SAME fake catalog, issuer profile,
   * exoneration client and clock as `service`.
   *
   * Present so the headline guarantee -- a quote never disagrees
   * with the invoice it previews -- can be asserted as a property of one
   * document rather than inferred from the two paths calling shared helpers.
   */
  quoteService: ReturnType<typeof createQuoteService>;
  repository: InvoiceRepository;
  enqueued: string[];
  rows: Map<string, FakeInvoiceRow>;
  /** Consecutives the fake repository handed out. */
  sequence: { consumed: number };
  /** Every authorization number the exoneration client was asked about. */
  exonerationLookups: string[];
}

function harness(
  overrides: {
    policy?: ReceiverValidationPolicy;
    validateReceiver?: (
      identificacion: unknown,
      policy: ReceiverValidationPolicy,
    ) => Promise<ReceiverValidationResult>;
    enqueue?: (invoiceId: string) => Promise<void>;
    environment?: "sandbox" | "production";
    facts?: Record<string, CabysFact>;
    lookup?: (code: string, asOf: string) => Promise<CabysFact | null>;
    regime?: "normal" | "simplificado" | "zona_franca";
    loadIssuerTaxProfile?: (
      projectId: string,
      issuerId: string,
    ) => Promise<{ regime: "normal" | "simplificado" | "zona_franca" } | null>;
    /** The grant Hacienda answers with; `null` is its 404. */
    grant?: ExonerationGrant | null;
    /** Overrides `grant` entirely, for the failure paths. */
    exonerationLookup?: ExonerationClient["lookup"];
    /**
     * What the repository answers about the account's monthly document
     * allowance. Absent means the fake answers an unlimited one, which is
     * what every account holds until a control plane sets a number -- so
     * every test written before this feature keeps its behaviour exactly.
     */
    documentAllowance?: { limit: number | null; usedThisMonth: number };
  } = {},
): Harness {
  const { repository, rows, sequence } = createFakeRepository({
    environment: overrides.environment,
    documentAllowance: overrides.documentAllowance,
  });
  const enqueued: string[] = [];
  const exonerationLookups: string[] = [];
  const facts = overrides.facts ?? { [HARINA.code]: HARINA };
  // Shared by both services below: two copies would let the quote and the
  // invoice diverge for a reason that is an artefact of the test setup.
  const cabysStore = {
    async lookup(code: string, asOf: string) {
      if (overrides.lookup) {
        return overrides.lookup(code, asOf);
      }
      return facts[code] ?? null;
    },
  };
  const loadIssuerTaxProfile =
    overrides.loadIssuerTaxProfile ??
    (async () => ({ regime: overrides.regime ?? "normal" }));
  const exonerationClient: ExonerationClient = {
    async lookup(authorizationNumber) {
      exonerationLookups.push(authorizationNumber);
      if (overrides.exonerationLookup) {
        return overrides.exonerationLookup(authorizationNumber);
      }
      return overrides.grant ?? null;
    },
  };
  const now = () => new Date("2026-07-22T20:30:00Z");

  const service = createInvoiceService({
    repository,
    receiverValidationPolicy: overrides.policy ?? "best_effort",
    validateReceiver:
      overrides.validateReceiver ?? (async () => validReceiver()),
    enqueueInvoice:
      overrides.enqueue ??
      (async (invoiceId: string) => {
        enqueued.push(invoiceId);
      }),
    cabysStore,
    loadIssuerTaxProfile,
    exonerationClient,
    now,
    securityCode: () => "00000000",
  });
  const quoteService = createQuoteService({
    cabysStore,
    loadIssuerTaxProfile,
    exonerationClient,
    now,
  });
  return {
    service,
    quoteService,
    repository,
    enqueued,
    rows,
    sequence,
    exonerationLookups,
  };
}

function command(
  overrides: Partial<CreateInvoiceCommand> = {},
): CreateInvoiceCommand {
  return {
    issuerId: ISSUER_ID,
    branchCode: "001",
    terminalCode: "00001",
    documentType: "FE" as TimbreDocumentType,
    finalize: false,
    invoice: SALE_INVOICE,
    ...overrides,
  };
}

async function expectServiceError(
  promise: Promise<unknown>,
  code: string,
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(InvoiceServiceError);
    expect(String((error as InvoiceServiceError).code)).toBe(code);
    return;
  }
  throw new Error(`Expected InvoiceServiceError '${code}' but none was thrown`);
}

describe("invoice service", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  describe("drafts", () => {
    test("creates a mutable draft with no fiscal number", async () => {
      const result = await h.service.createInvoice(PROJECT_A, command(), null);
      expect(result.replay).toBe(false);
      expect(result.invoice.status).toBe("draft");
      expect(result.invoice.clave).toBeNull();
      expect(result.invoice.numeroConsecutivo).toBeNull();
      expect(result.invoice.environment).toBe("sandbox");
      expect(h.enqueued).toHaveLength(0);
    });

    test("does not enqueue or validate the receiver for a draft", async () => {
      let receiverCalls = 0;
      const local = harness({
        validateReceiver: async () => {
          receiverCalls += 1;
          return validReceiver();
        },
      });
      await local.service.createInvoice(PROJECT_A, command(), null);
      expect(receiverCalls).toBe(0);
      expect(local.enqueued).toHaveLength(0);
    });

    test("stores the sale unpriced: a draft consults neither catalog nor Hacienda", async () => {
      let lookups = 0;
      const local = harness({
        lookup: async (code) => {
          lookups += 1;
          return code === HARINA.code ? HARINA : null;
        },
      });
      await local.service.createInvoice(
        PROJECT_A,
        command({
          invoice: saleInvoice({
            exoneration: { authorizationNumber: GRANT.authorizationNumber },
          }),
        }),
        null,
      );
      // Tax belongs to the emission date, and a draft has no emission date
      // yet: deriving now would pin a rate the finalized document may not use.
      expect(lookups).toBe(0);
      expect(local.exonerationLookups).toHaveLength(0);
    });
  });

  describe("derivation", () => {
    test("derives tax and pins the catalog version that produced it", async () => {
      const { invoice } = await h.service.createInvoice(
        PROJECT_A,
        command({ finalize: true }),
        null,
      );

      expect(invoice.totalComprobante).toBe(SALE_TOTAL);
      expect(invoice.cabysCatalogVersionId).toBe(CATALOG_VERSION);

      const snapshot = h.rows.get(invoice.id)!.calculatedSnapshot!;
      const provenance: TaxProvenance[] = snapshot.provenance;
      expect(provenance).toHaveLength(1);
      expect(provenance[0]!.rule).toBe("R-RATE-13");
      expect(provenance[0]!.scope).toBe("line[1]");
      expect(provenance[0]!.catalogVersion).toBe(CATALOG_VERSION);
      expect(provenance[0]!.confidence).toBe("confirmed");
    });

    test("derives esServicio and the Impuesto block the caller never sent", async () => {
      const { invoice } = await h.service.createInvoice(
        PROJECT_A,
        command({ finalize: true }),
        null,
      );

      const snapshot = h.rows.get(invoice.id)!.calculatedSnapshot!;
      expect(snapshot.lines[0]!.kind).toBe("mercancia");
      expect(snapshot.lines[0]!.impuesto[0]).toMatchObject({
        codigo: "01",
        codigoTarifaIVA: "08",
        monto: "1300.00000",
      });
    });

    test("reads the catalog at the EMISSION date, not at the draft's creation", async () => {
      const asOfDates: string[] = [];
      const local = harness({
        lookup: async (code, asOf) => {
          asOfDates.push(asOf);
          return code === HARINA.code ? HARINA : null;
        },
      });
      await local.service.createInvoice(
        PROJECT_A,
        command({ finalize: true }),
        null,
      );
      // 2026-07-22T20:30Z is still 2026-07-22 in Costa Rica (UTC-6, no DST).
      expect(asOfDates).toEqual(["2026-07-22"]);
    });

    test("refuses a caller-supplied tax field with tax_supplied_by_caller", async () => {
      const withTax = {
        ...SALE_INVOICE,
        lines: [{ ...SALE_INVOICE.lines[0]!, impuesto: [] }],
      } as unknown as SaleInvoiceInput;

      await expectServiceError(
        h.service.createInvoice(
          PROJECT_A,
          command({ finalize: true, invoice: withTax }),
          null,
        ),
        "tax_supplied_by_caller",
      );
      expect(h.sequence.consumed).toBe(0);
    });

    test("refuses two lines that claim the same lineNumber", async () => {
      const duplicated = saleInvoice({
        lines: [
          SALE_INVOICE.lines[0]!,
          { ...SALE_INVOICE.lines[0]!, detail: "Harina de arroz (again)" },
        ],
      });

      let thrown: unknown;
      try {
        await h.service.createInvoice(
          PROJECT_A,
          command({ finalize: true, invoice: duplicated }),
          null,
        );
      } catch (error) {
        thrown = error;
      }

      // `numeroLinea` is the primary key of a document's lines, and Postgres
      // says so: `electronic_invoice_lines_invoice_linea_unique`. Until the
      // schema learned this rule, the duplicate travelled all the way into the
      // numbering-and-freeze transaction and tripped that index there -- the
      // transaction rolled back, so no consecutive was lost, but a malformed
      // body was answered with a 500. The refusal belongs in the contract.
      expect(thrown).toBeInstanceOf(ZodError);
      expect((thrown as ZodError).issues[0]!.path).toEqual([
        "lines",
        1,
        "lineNumber",
      ]);
      // Refused by `parseSale`, which runs before the repository is touched at
      // all -- so no draft row either, not merely no consecutive.
      expect(h.sequence.consumed).toBe(0);
      expect(h.rows.size).toBe(0);
    });

    test("refuses an unmodelled CAByS rate before consuming a consecutive", async () => {
      // 7% is not a rate any tariff rule models. `tariff_ambiguous` is the
      // refusal for it, and like every other one it has to fire before
      // numbering rather than merely before the response.
      const local = harness({
        facts: { [HARINA.code]: { ...HARINA, rate: "7.00" } },
      });

      await expectServiceError(
        local.service.createInvoice(
          PROJECT_A,
          command({ finalize: true }),
          null,
        ),
        "tariff_ambiguous",
      );
      expect(local.sequence.consumed).toBe(0);
    });

    test("refuses an unknown CAByS before consuming a consecutive", async () => {
      const unknown = saleInvoice({
        lines: [{ ...SALE_INVOICE.lines[0]!, cabys: "9999999999999" }],
      });

      await expectServiceError(
        h.service.createInvoice(
          PROJECT_A,
          command({ finalize: true, invoice: unknown }),
          null,
        ),
        "cabys_unknown",
      );
      // The refusal must happen before numbering: a permanent fiscal number
      // must never be burned on a document that cannot be built.
      expect(h.sequence.consumed).toBe(0);
    });

    test("refuses an unmodelled issuer regime before consuming a consecutive", async () => {
      const local = harness({ regime: "zona_franca" });
      await expectServiceError(
        local.service.createInvoice(
          PROJECT_A,
          command({ finalize: true }),
          null,
        ),
        "regime_unsupported",
      );
      expect(local.sequence.consumed).toBe(0);
    });

    test("refuses when no catalog version covers the emission date", async () => {
      const local = harness({
        lookup: async () => {
          throw new CatalogUnavailableError("2026-07-22");
        },
      });
      await expectServiceError(
        local.service.createInvoice(
          PROJECT_A,
          command({ finalize: true }),
          null,
        ),
        "catalog_unavailable",
      );
      expect(local.sequence.consumed).toBe(0);
    });

    test("expectedTotal still reconciles against the derived total", async () => {
      await expectServiceError(
        h.service.createInvoice(
          PROJECT_A,
          command({
            finalize: true,
            invoice: saleInvoice({ expectedTotal: "1.00000" }),
          }),
          null,
        ),
        "expected_total_mismatch",
      );
      expect(h.sequence.consumed).toBe(0);

      // The same document with the total Timbre derives is accepted.
      const agreed = await h.service.createInvoice(
        PROJECT_A,
        command({
          finalize: true,
          invoice: saleInvoice({ expectedTotal: SALE_TOTAL }),
        }),
        null,
      );
      expect(agreed.invoice.totalComprobante).toBe(SALE_TOTAL);
    });
  });

  /**
   * The headline guarantee: `POST /core/v1/quotes` previews a
   * sale, and the invoice that follows must not contradict the preview.
   *
   * Asserted here rather than in `quote-service.test.ts` because it is the one
   * property neither file can hold alone -- it is about the two paths
   * agreeing, so it needs both services reading one catalog (see `harness`).
   */
  describe("a quote and the invoice it previews", () => {
    /**
     * IVA returned to the buyer: inert to derivation -- no rate, no bucket and
     * no line amount moves -- but `calculator.ts` subtracts it from
     * `totalComprobante`. That combination is exactly what made it easy to
     * omit from the quote envelope, and omitting it made the quote overstate
     * the total by this amount while the invoice contract accepted it.
     */
    const IVA_RETURNED = "200.00000";

    /**
     * Computed by hand, and NOT equal to `SALE_TOTAL`: 2 x 5000 = 10000
     * taxable, 13% = 1300, so 10000 + 1300 - 200 = 11100.
     *
     * Stated as a literal on purpose. Asserting only that the two paths agree
     * would pass just as green if both of them dropped `ivaReturned` on the
     * floor together -- agreement on a wrong number is still wrong.
     */
    const TOTAL_LESS_IVA_RETURNED = "11100.00000";

    test("agree on the total when the sale returns IVA to the buyer", async () => {
      const quote = await h.quoteService.quote(PROJECT_A, {
        issuerId: ISSUER_ID,
        lines: SALE_INVOICE.lines,
        ivaReturned: IVA_RETURNED,
      });

      // The SAME sale, issued. Same harness, so same catalog, same issuer
      // profile and the same clock -- the only thing that can differ is how
      // the two paths treat the field.
      const { invoice } = await h.service.createInvoice(
        PROJECT_A,
        command({
          finalize: true,
          invoice: saleInvoice({ ivaReturned: IVA_RETURNED }),
        }),
        null,
      );

      expect(quote.resumen.totalComprobante).toBe(TOTAL_LESS_IVA_RETURNED);
      expect(invoice.totalComprobante).toBe(TOTAL_LESS_IVA_RETURNED);
      expect(quote.resumen.totalComprobante).toBe(invoice.totalComprobante!);

      // And it reaches the resumen field Hacienda reads on both paths, not
      // merely the total: a document that netted the amount off the total
      // without declaring it would balance and still be wrong.
      const snapshot = h.rows.get(invoice.id)!.calculatedSnapshot!;
      expect(quote.resumen.totalIVADevuelto).toBe(IVA_RETURNED);
      expect(snapshot.resumen.totalIVADevuelto).toBe(IVA_RETURNED);

      // Nothing else moved: the returned IVA is subtracted from the total and
      // touches no bucket, no line and no tax amount.
      expect(quote.resumen.totalMercanciasGravadas).toBe("10000.00000");
      expect(quote.resumen.totalImpuesto).toBe("1300.00000");
      expect(snapshot.resumen.totalMercanciasGravadas).toBe("10000.00000");
      expect(snapshot.resumen.totalImpuesto).toBe("1300.00000");
    });

    test("agree on the total when the sale returns no IVA", async () => {
      // The control for the pair above: absent the field, both paths land on
      // the undiscounted 11300, so the 200 difference above is attributable
      // to `ivaReturned` and to nothing else.
      const quote = await h.quoteService.quote(PROJECT_A, {
        issuerId: ISSUER_ID,
        lines: SALE_INVOICE.lines,
      });
      const { invoice } = await h.service.createInvoice(
        PROJECT_A,
        command({ finalize: true }),
        null,
      );

      expect(quote.resumen.totalComprobante).toBe(SALE_TOTAL);
      expect(invoice.totalComprobante).toBe(SALE_TOTAL);
      expect(quote.resumen.totalIVADevuelto).toBe("0.00000");
    });

    test("the quote consumes no consecutive on the way to that agreement", async () => {
      await h.quoteService.quote(PROJECT_A, {
        issuerId: ISSUER_ID,
        lines: SALE_INVOICE.lines,
        ivaReturned: IVA_RETURNED,
      });
      // A preview that numbered anything would burn a fiscal consecutive on a
      // document nobody asked to issue.
      expect(h.sequence.consumed).toBe(0);
      expect(h.rows.size).toBe(0);
    });
  });

  describe("exonerations", () => {
    test("resolves the buyer's authorization once and exonerates the covered line", async () => {
      const local = harness({ grant: GRANT });
      const { invoice } = await local.service.createInvoice(
        PROJECT_A,
        command({
          finalize: true,
          invoice: saleInvoice({
            exoneration: { authorizationNumber: GRANT.authorizationNumber },
          }),
        }),
        null,
      );

      expect(local.exonerationLookups).toEqual([GRANT.authorizationNumber]);
      const snapshot = local.rows.get(invoice.id)!.calculatedSnapshot!;
      expect(snapshot.lines[0]!.status).toBe("exonerado");
      expect(snapshot.provenance[0]!.overrides.map((o) => o.rule)).toEqual([
        "R-EXONERATION",
      ]);
    });

    test("an authorization Hacienda has never heard of is refused before numbering", async () => {
      const local = harness({ grant: null });
      await expectServiceError(
        local.service.createInvoice(
          PROJECT_A,
          command({
            finalize: true,
            invoice: saleInvoice({
              exoneration: { authorizationNumber: GRANT.authorizationNumber },
            }),
          }),
          null,
        ),
        "exoneration_not_found",
      );
      // Exoneration refusals reach a network client, which makes them the ones
      // most likely to drift later in the flow than numbering. They must not.
      expect(local.sequence.consumed).toBe(0);
    });

    test("an exoneration lookup outage refuses issuance before numbering", async () => {
      const local = harness({
        exonerationLookup: async () => {
          throw new ExonerationHttpTimeoutError(2000);
        },
      });
      await expectServiceError(
        local.service.createInvoice(
          PROJECT_A,
          command({
            finalize: true,
            invoice: saleInvoice({
              exoneration: { authorizationNumber: GRANT.authorizationNumber },
            }),
          }),
          null,
        ),
        "exoneration_unavailable",
      );
      expect(local.sequence.consumed).toBe(0);
    });

    test("an authorization out of force at the emission date is refused", async () => {
      const local = harness({
        grant: { ...GRANT, validFrom: "2026-01-01", validUntil: "2026-01-31" },
      });
      await expectServiceError(
        local.service.createInvoice(
          PROJECT_A,
          command({
            finalize: true,
            invoice: saleInvoice({
              exoneration: { authorizationNumber: GRANT.authorizationNumber },
            }),
          }),
          null,
        ),
        "exoneration_expired",
      );
      expect(local.sequence.consumed).toBe(0);
    });

    test("an authorization covering none of the document's codes is refused", async () => {
      const local = harness({
        grant: { ...GRANT, coveredCabys: ["1111111111111"] },
      });
      await expectServiceError(
        local.service.createInvoice(
          PROJECT_A,
          command({
            finalize: true,
            invoice: saleInvoice({
              exoneration: { authorizationNumber: GRANT.authorizationNumber },
            }),
          }),
          null,
        ),
        "exoneration_cabys_not_covered",
      );
      expect(local.sequence.consumed).toBe(0);
    });
  });

  describe("finalization", () => {
    /**
     * The positive control for every `sequence.consumed === 0` above.
     *
     * Those assertions are all of the form "this number did not move", which
     * an edit that quietly stopped the fake counting would satisfy for free --
     * neutering the whole set at once, silently, while the suite stayed green.
     * This test is what makes them mean something: it pins the count moving,
     * on both routes that number a document.
     */
    test("consumes exactly one consecutive per finalize, and none for a draft", async () => {
      await h.service.createInvoice(PROJECT_A, command({ finalize: true }), null);
      expect(h.sequence.consumed).toBe(1);

      // A draft is stored unpriced and unnumbered...
      const draft = await h.service.createInvoice(PROJECT_A, command(), null);
      expect(h.sequence.consumed).toBe(1);

      // ...and takes its consecutive only when it is finalized. Counting in
      // `finalizeDraft` as well as in `createFinalized` is what makes the
      // refusal tests on the draft route (`cabys_unknown`,
      // `draft_predates_derivation`) able to observe anything.
      await h.service.finalizeInvoice(PROJECT_A, draft.invoice.id);
      expect(h.sequence.consumed).toBe(2);
    });

    test("finalizes a draft: assigns numbering, freezes, and enqueues", async () => {
      const draft = await h.service.createInvoice(PROJECT_A, command(), null);
      const finalized = await h.service.finalizeInvoice(
        PROJECT_A,
        draft.invoice.id,
      );
      expect(finalized.invoice.status).toBe("queued");
      expect(finalized.invoice.clave).not.toBeNull();
      expect(finalized.invoice.numeroConsecutivo).not.toBeNull();
      expect(finalized.invoice.receiverValidation?.status).toBe("valid");
      expect(finalized.invoice.totalComprobante).toBe(SALE_TOTAL);
      expect(finalized.invoice.cabysCatalogVersionId).toBe(CATALOG_VERSION);
      expect(h.enqueued).toEqual([draft.invoice.id]);
    });

    test("a Nota de Credito freezes as an NC row with its reference", async () => {
      const before = h.sequence.consumed;
      const draft = await h.service.createInvoice(
        PROJECT_A,
        command({
          documentType: "NC",
          invoice: saleInvoice({
            informacionReferencia: [
              {
                tipoDocIR: "01",
                numero: "50601011600310112345600100010100000000011999999999",
                fechaEmisionIR: "2026-06-01T10:00:00-06:00",
                codigo: "01",
              },
            ],
          }),
        }),
        null,
      );
      const finalized = await h.service.finalizeInvoice(
        PROJECT_A,
        draft.invoice.id,
      );

      expect(finalized.invoice.status).toBe("queued");
      expect(h.sequence.consumed).toBe(before + 1);
      // The reference is part of the FROZEN document, so what Hacienda will
      // verify is exactly what was stored at finalization. The clave's own
      // type position is composition (numbering.ts), asserted there.
      const row = h.rows.get(finalized.invoice.id)!;
      expect(row.documentType).toBe("NC");
      const input = row.input as { informacionReferencia?: unknown[] };
      expect(input.informacionReferencia).toHaveLength(1);
    });

    test("an NC without informacionReferencia is refused before consuming a consecutive", async () => {
      // Standalone harness: whatever the shared harness above consumed cannot
      // leak into the "first consecutive" proof below.
      const local = harness();
      await expectServiceError(
        local.service.createInvoice(
          PROJECT_A,
          command({ documentType: "NC" }),
          null,
        ),
        "informacion_referencia_required",
      );

      const feDraft = await local.service.createInvoice(PROJECT_A, command(), null);
      await local.service.finalizeInvoice(PROJECT_A, feDraft.invoice.id);
      // Exactly ONE consecutive was consumed -- by the FE, not by the refused note.
      expect(local.sequence.consumed).toBe(1);
    });

    test("an NC reference whose numero is not a 50-char clave is refused", async () => {
      await expectServiceError(
        h.service.createInvoice(
          PROJECT_A,
          command({
            documentType: "NC",
            invoice: saleInvoice({
              informacionReferencia: [
                {
                  tipoDocIR: "01",
                  numero: "FAC-123",
                  fechaEmisionIR: "2026-06-01T10:00:00-06:00",
                  codigo: "01",
                },
              ],
            }),
          }),
          null,
        ),
        "informacion_referencia_required",
      );
    });

    test("a Nota de Debito freezes as an ND row with its reference", async () => {
      const before = h.sequence.consumed;
      const draft = await h.service.createInvoice(
        PROJECT_A,
        command({
          documentType: "ND",
          invoice: saleInvoice({
            informacionReferencia: [
              {
                tipoDocIR: "01",
                numero: "50601011600310112345600100010100000000011999999999",
                fechaEmisionIR: "2026-06-01T10:00:00-06:00",
                codigo: "02",
              },
            ],
          }),
        }),
        null,
      );
      const finalized = await h.service.finalizeInvoice(
        PROJECT_A,
        draft.invoice.id,
      );

      expect(finalized.invoice.status).toBe("queued");
      expect(h.sequence.consumed).toBe(before + 1);
      const row = h.rows.get(finalized.invoice.id)!;
      expect(row.documentType).toBe("ND");
      const input = row.input as { informacionReferencia?: unknown[] };
      expect(input.informacionReferencia).toHaveLength(1);
    });

    test("an ND without informacionReferencia is refused before consuming a consecutive", async () => {
      const local = harness();
      await expectServiceError(
        local.service.createInvoice(
          PROJECT_A,
          command({ documentType: "ND" }),
          null,
        ),
        "informacion_referencia_required",
      );

      const feDraft = await local.service.createInvoice(PROJECT_A, command(), null);
      await local.service.finalizeInvoice(PROJECT_A, feDraft.invoice.id);
      expect(local.sequence.consumed).toBe(1);
    });

    test("a Tiquete Electronico freezes as a TE row", async () => {
      const before = h.sequence.consumed;
      const draft = await h.service.createInvoice(
        PROJECT_A,
        command({ documentType: "TE" }),
        null,
      );
      const finalized = await h.service.finalizeInvoice(
        PROJECT_A,
        draft.invoice.id,
      );

      expect(finalized.invoice.status).toBe("queued");
      expect(h.sequence.consumed).toBe(before + 1);
      expect(h.rows.get(finalized.invoice.id)!.documentType).toBe("TE");
    });

    test("a Tiquete Electronico may be issued to an unidentified buyer", async () => {
      // The whole point of the type: a walk-in customer who gives no cedula.
      // TiqueteElectronico_V4.4.xsd makes Receptor optional, so Timbre must
      // not be stricter than the schema it issues against.
      const { receptor: _anonymous, ...noReceptor } = SALE_INVOICE;
      const draft = await h.service.createInvoice(
        PROJECT_A,
        command({
          documentType: "TE",
          invoice: noReceptor as typeof SALE_INVOICE,
        }),
        null,
      );
      const finalized = await h.service.finalizeInvoice(
        PROJECT_A,
        draft.invoice.id,
      );

      expect(finalized.invoice.status).toBe("queued");
      const row = h.rows.get(finalized.invoice.id)!;
      expect((row.input as { receptor?: unknown }).receptor).toBeUndefined();
    });

    test("a Factura Electronica still requires a receptor, which its schema makes mandatory", async () => {
      const { receptor: _anonymous, ...noReceptor } = SALE_INVOICE;
      await expectServiceError(
        h.service.createInvoice(
          PROJECT_A,
          command({ invoice: noReceptor as typeof SALE_INVOICE }),
          null,
        ),
        "receptor_required",
      );
    });

    test("a TE carrying codigoActividadReceptor is refused before consuming a consecutive", async () => {
      // TiqueteElectronico_V4.4.xsd declares no such element, so the honest
      // answer is a refusal -- dropping it would issue a document that says
      // less than the caller asked for.
      const local = harness();
      await expectServiceError(
        local.service.createInvoice(
          PROJECT_A,
          command({
            documentType: "TE",
            invoice: saleInvoice({ codigoActividadReceptor: "691000" }),
          }),
          null,
        ),
        "unsupported_field_for_document_type",
      );

      const feDraft = await local.service.createInvoice(PROJECT_A, command(), null);
      await local.service.finalizeInvoice(PROJECT_A, feDraft.invoice.id);
      expect(local.sequence.consumed).toBe(1);
    });

    test("a TE whose line carries transactionType is refused", async () => {
      await expectServiceError(
        h.service.createInvoice(
          PROJECT_A,
          command({
            documentType: "TE",
            invoice: saleInvoice({
              lines: [
                {
                  ...SALE_INVOICE.lines[0]!,
                  transactionType: "01",
                },
              ],
            }),
          }),
          null,
        ),
        "unsupported_field_for_document_type",
      );
    });

    test("a stored draft that predates a per-type rule is refused at finalize, unnumbered", async () => {
      // `assertIssuable` already re-runs on the stored draft's type at
      // finalize, for exactly this reason: what a draft was allowed to be at
      // creation is not what it must satisfy when it is numbered. The payload
      // rules need the same treatment -- otherwise a note stored before its
      // reference became mandatory is numbered, rendered, and killed by the
      // XSD in the worker with a consecutive already spent.
      const draft = await h.service.createInvoice(
        PROJECT_A,
        command({
          documentType: "NC",
          invoice: saleInvoice({
            informacionReferencia: [
              {
                tipoDocIR: "01",
                numero: "50601011600310112345600100010100000000011999999999",
                fechaEmisionIR: "2026-06-01T10:00:00-06:00",
                codigo: "01",
              },
            ],
          }),
        }),
        null,
      );
      const before = h.sequence.consumed;
      // Stand in for a row written before the rule existed.
      const row = h.rows.get(draft.invoice.id)!;
      const { informacionReferencia: _gone, ...withoutReference } =
        row.input as Record<string, unknown>;
      row.input = withoutReference;

      await expectServiceError(
        h.service.finalizeInvoice(PROJECT_A, draft.invoice.id),
        "informacion_referencia_required",
      );
      expect(h.sequence.consumed).toBe(before);
    });

    test("a draft whose CAByS has since left the catalog is refused, unnumbered", async () => {
      // A draft is stored unpriced, so it is accepted even though this
      // harness's catalog holds nothing -- and refused at finalization, which
      // is where the emission date, and therefore the catalog version, exists.
      const local = harness({ facts: {} });
      const draft = await local.service.createInvoice(
        PROJECT_A,
        command(),
        null,
      );
      expect(draft.invoice.status).toBe("draft");

      await expectServiceError(
        local.service.finalizeInvoice(PROJECT_A, draft.invoice.id),
        "cabys_unknown",
      );
      expect(local.sequence.consumed).toBe(0);
    });

    test("refuses a draft stored before the derivation cutover", async () => {
      const draft = await h.service.createInvoice(PROJECT_A, command(), null);
      // Overwrite the stored payload with the XSD-shaped contract this
      // derivation replaced, exactly as a row written before the cutover holds.
      h.rows.get(draft.invoice.id)!.input = fixtureDocument;

      await expectServiceError(
        h.service.finalizeInvoice(PROJECT_A, draft.invoice.id),
        "draft_predates_derivation",
      );
      expect(h.sequence.consumed).toBe(0);
    });

    test("records created -> finalized -> queued events in order", async () => {
      const draft = await h.service.createInvoice(PROJECT_A, command(), null);
      await h.service.finalizeInvoice(PROJECT_A, draft.invoice.id);
      const events = await h.service.listEvents(PROJECT_A, draft.invoice.id);
      expect(events?.map((event) => event.type)).toEqual([
        "created",
        "finalized",
        "queued",
      ]);
    });

    test("a finalized invoice cannot be finalized again", async () => {
      const draft = await h.service.createInvoice(PROJECT_A, command(), null);
      await h.service.finalizeInvoice(PROJECT_A, draft.invoice.id);
      await expectServiceError(
        h.service.finalizeInvoice(PROJECT_A, draft.invoice.id),
        "invalid_transition",
      );
    });
  });

  describe("direct create + finalize", () => {
    test("creates, numbers, freezes and enqueues in one call", async () => {
      const result = await h.service.createInvoice(
        PROJECT_A,
        command({ finalize: true }),
        null,
      );
      expect(result.invoice.status).toBe("queued");
      expect(result.invoice.clave).not.toBeNull();
      expect(result.warnings).toBeDefined();
      expect(h.enqueued).toEqual([result.invoice.id]);
    });

    test("leaves the invoice finalized (not queued) when enqueue fails", async () => {
      const local = harness({
        enqueue: async () => {
          throw new Error("queue down");
        },
      });
      const result = await local.service.createInvoice(
        PROJECT_A,
        command({ finalize: true }),
        null,
      );
      expect(result.invoice.status).toBe("finalized");
    });
  });

  describe("request fingerprints + project-scoped idempotency", () => {
    const key = "de0d4f6e-b6f5-4e7d-8a1a-126263f079fb";

    test("replays the same invoice for a repeated key with an identical body", async () => {
      const first = await h.service.createInvoice(PROJECT_A, command(), key);
      const second = await h.service.createInvoice(PROJECT_A, command(), key);
      expect(second.replay).toBe(true);
      expect(second.invoice.id).toBe(first.invoice.id);
    });

    test("rejects a repeated key that arrives with a different body", async () => {
      await h.service.createInvoice(PROJECT_A, command(), key);
      await expectServiceError(
        h.service.createInvoice(
          PROJECT_A,
          command({ branchCode: "002" }),
          key,
        ),
        "idempotency_conflict",
      );
    });

    test("the same key is independent across projects", async () => {
      const inA = await h.service.createInvoice(PROJECT_A, command(), key);
      const inB = await h.service.createInvoice(PROJECT_B, command(), key);
      expect(inB.replay).toBe(false);
      expect(inB.invoice.id).not.toBe(inA.invoice.id);
    });
  });

  describe("legal transitions", () => {
    test("a draft cannot be retried (only finalized-awaiting-enqueue can)", async () => {
      const draft = await h.service.createInvoice(PROJECT_A, command(), null);
      await expectServiceError(
        h.service.retryInvoice(PROJECT_A, draft.invoice.id),
        "invalid_transition",
      );
    });

    test("retry re-enqueues a finalized-but-not-queued invoice", async () => {
      let attempts = 0;
      const local = harness({
        enqueue: async (invoiceId) => {
          attempts += 1;
          if (attempts === 1) throw new Error("queue down");
          local.enqueued.push(invoiceId);
        },
      });
      const created = await local.service.createInvoice(
        PROJECT_A,
        command({ finalize: true }),
        null,
      );
      expect(created.invoice.status).toBe("finalized");
      const retried = await local.service.retryInvoice(
        PROJECT_A,
        created.invoice.id,
      );
      expect(retried.status).toBe("queued");
    });

    test("retry on an already-queued invoice is an idempotent no-op", async () => {
      const created = await h.service.createInvoice(
        PROJECT_A,
        command({ finalize: true }),
        null,
      );
      const retried = await h.service.retryInvoice(
        PROJECT_A,
        created.invoice.id,
      );
      expect(retried.status).toBe("queued");
    });

    test("finalize on a missing invoice reports not_found", async () => {
      await expectServiceError(
        h.service.finalizeInvoice(PROJECT_A, "00000000-0000-4000-8000-000000000000"),
        "invoice_not_found",
      );
    });
  });

  describe("environment isolation", () => {
    test("rejects a request whose environment differs from the project's", async () => {
      // Project is sandbox; the caller asserts production.
      await expectServiceError(
        h.service.createInvoice(
          PROJECT_A,
          command({ environment: "production" }),
          null,
        ),
        "environment_mismatch",
      );
    });

    test("accepts a matching explicit environment", async () => {
      const result = await h.service.createInvoice(
        PROJECT_A,
        command({ environment: "sandbox" }),
        null,
      );
      expect(result.invoice.environment).toBe("sandbox");
    });
  });

  describe("receiver compliance gate", () => {
    test("rejects a confirmed-invalid receiver even under best_effort", async () => {
      const local = harness({
        policy: "best_effort",
        validateReceiver: async () => ({
          status: "invalid",
          source: "registry",
          checkedAt: new Date().toISOString(),
        }),
      });
      await expectServiceError(
        local.service.createInvoice(PROJECT_A, command({ finalize: true }), null),
        "receiver_invalid",
      );
      expect(local.sequence.consumed).toBe(0);
    });

    test("required policy rejects an unconfirmed (unknown) receiver", async () => {
      const local = harness({
        policy: "required",
        validateReceiver: async () => ({
          status: "unknown",
          source: "registry",
          checkedAt: new Date().toISOString(),
        }),
      });
      await expectServiceError(
        local.service.createInvoice(PROJECT_A, command({ finalize: true }), null),
        "receiver_unconfirmed",
      );
      // Symmetric with `receiver_invalid` above: the compliance gate runs
      // before the numbering-and-freeze transaction, so a receiver the
      // registry could not confirm costs no fiscal consecutive either.
      expect(local.sequence.consumed).toBe(0);
    });

    test("best_effort tolerates an unknown receiver and finalizes", async () => {
      const local = harness({
        policy: "best_effort",
        validateReceiver: async () => ({
          status: "unknown",
          source: "registry",
          checkedAt: new Date().toISOString(),
          warning: "registry unreachable",
        }),
      });
      const result = await local.service.createInvoice(
        PROJECT_A,
        command({ finalize: true }),
        null,
      );
      expect(result.invoice.status).toBe("queued");
      expect(result.invoice.receiverValidation?.status).toBe("unknown");
    });
  });

  describe("issuer scoping", () => {
    test("rejects an issuer that does not belong to the project", async () => {
      await expectServiceError(
        h.service.createInvoice(
          PROJECT_A,
          command({ issuerId: "33333333-3333-4333-8333-333333333333" }),
          null,
        ),
        "issuer_not_found",
      );
    });

    test("rejects an issuer with no tax profile before consuming a consecutive", async () => {
      const local = harness({ loadIssuerTaxProfile: async () => null });
      await expectServiceError(
        local.service.createInvoice(
          PROJECT_A,
          command({ finalize: true }),
          null,
        ),
        "issuer_not_found",
      );
      expect(local.sequence.consumed).toBe(0);
    });
  });
});

describe("describeRepresentation", () => {
  const none = { renderStatus: null, artifacts: [] };
  const pdf = {
    renderStatus: "rendered",
    artifacts: [{ type: REPRESENTATION_PDF_ARTIFACT, sha256: "b".repeat(64) }],
  };

  test("a stored PDF is ready, whatever else is true", () => {
    expect(describeRepresentation("accepted", pdf)).toEqual({ status: "ready" });
  });

  test("a document Hacienda has not accepted is still waiting", () => {
    expect(describeRepresentation("processing", none).status).toBe(
      "awaiting_acceptance",
    );
  });

  test("a rejected document has nothing to represent, affirmatively", () => {
    // Art. 9, MH-DGT-RES-0027-2024: a rejected comprobante has no validity.
    expect(describeRepresentation("rejected", none).status).toBe(
      "not_applicable",
    );
    expect(describeRepresentation("permanent_error", none).status).toBe(
      "not_applicable",
    );
  });

  test("an account without PDFs says so with a stable code", () => {
    expect(
      describeRepresentation("accepted", {
        renderStatus: "not_enabled",
        artifacts: [],
      }),
    ).toEqual({
      status: "not_enabled",
      code: "representation_not_enabled",
      message: REPRESENTATION_NOT_ENABLED_MESSAGE,
    });
  });

  test("an owed render is pending, an exhausted one failed", () => {
    expect(
      describeRepresentation("accepted", { renderStatus: "pending", artifacts: [] })
        .status,
    ).toBe("pending");
    expect(
      describeRepresentation("accepted", { renderStatus: "failed", artifacts: [] })
        .status,
    ).toBe("failed");
  });
});

describe("getInvoiceDeliverables", () => {
  test("lists every stored artifact as a link with its recorded hash", async () => {
    const local = harness();
    const created = await local.service.createInvoice(
      PROJECT_A,
      command({ finalize: true }),
      null,
    );
    const row = local.rows.get(created.invoice.id)!;
    row.status = "accepted";
    row.renderStatus = "rendered";
    for (const type of [REPRESENTATION_PDF_ARTIFACT, SIGNED_XML_ARTIFACT]) {
      row.artifacts.set(type, {
        content: new Uint8Array([1]),
        sha256: type === SIGNED_XML_ARTIFACT ? "a".repeat(64) : "b".repeat(64),
        createdAt: new Date(0),
      });
    }

    const deliverables = await local.service.getInvoiceDeliverables(
      PROJECT_A,
      row,
    );

    expect(deliverables?.representation).toEqual({ status: "ready" });
    // Fiscal-lifecycle order, whatever order they were stored in.
    expect(deliverables?.artifacts).toEqual([
      {
        type: SIGNED_XML_ARTIFACT,
        url: `/core/v1/invoices/${row.id}/artifacts/${SIGNED_XML_ARTIFACT}`,
        sha256: "a".repeat(64),
        contentType: "application/xml; charset=utf-8",
      },
      {
        type: REPRESENTATION_PDF_ARTIFACT,
        url: `/core/v1/invoices/${row.id}/artifacts/${REPRESENTATION_PDF_ARTIFACT}`,
        sha256: "b".repeat(64),
        contentType: "application/pdf",
      },
    ]);
  });

  test("another project's invoice is not found", async () => {
    const local = harness();
    const created = await local.service.createInvoice(
      PROJECT_A,
      command({ finalize: true }),
      null,
    );

    expect(
      await local.service.getInvoiceDeliverables(
        "55555555-5555-4555-8555-555555555555",
        created.invoice,
      ),
    ).toBeNull();
  });
});

describe("getArtifact", () => {
  /** Seed an artifact the worker would have written for a finalized invoice. */
  async function withSignedArtifact() {
    const local = harness();
    const created = await local.service.createInvoice(
      PROJECT_A,
      command({ finalize: true }),
      null,
    );
    const row = local.rows.get(created.invoice.id)!;
    row.artifacts.set(SIGNED_XML_ARTIFACT, {
      content: new TextEncoder().encode("<FacturaElectronica/>"),
      sha256: "a".repeat(64),
      createdAt: new Date("2026-07-25T18:00:00.000Z"),
    });
    return { local, invoiceId: created.invoice.id, row };
  }

  test("returns the stored bytes with their recorded hash", async () => {
    const { local, invoiceId } = await withSignedArtifact();

    const artifact = await local.service.getArtifact(
      PROJECT_A,
      invoiceId,
      SIGNED_XML_ARTIFACT,
    );

    expect(new TextDecoder().decode(artifact.content)).toBe(
      "<FacturaElectronica/>",
    );
    expect(artifact.sha256).toBe("a".repeat(64));
    expect(artifact.artifactType).toBe(SIGNED_XML_ARTIFACT);
    expect(artifact.clave).toBe(`CLAVE-${invoiceId}`);
  });

  test("appends an audit event for every download", async () => {
    const { local, invoiceId } = await withSignedArtifact();

    await local.service.getArtifact(PROJECT_A, invoiceId, SIGNED_XML_ARTIFACT);
    await local.service.getArtifact(PROJECT_A, invoiceId, SIGNED_XML_ARTIFACT);

    const events = (await local.service.listEvents(PROJECT_A, invoiceId)) ?? [];
    const downloads = events.filter(
      (event) => event.type === ARTIFACT_DOWNLOAD_EVENT,
    );
    expect(downloads).toHaveLength(2);
    expect(downloads[0]!.detail).toEqual({
      artifact: SIGNED_XML_ARTIFACT,
      sha256: "a".repeat(64),
    });
  });

  test("a PDF the account's plan excludes is refused as never coming, not as missing", async () => {
    const { local, invoiceId, row } = await withSignedArtifact();
    row.status = "accepted";
    row.renderStatus = "not_enabled";

    await expectServiceError(
      local.service.getArtifact(PROJECT_A, invoiceId, REPRESENTATION_PDF_ARTIFACT),
      "representation_not_enabled",
    );
  });

  test("a PDF still being drawn is merely not there yet", async () => {
    const { local, invoiceId, row } = await withSignedArtifact();
    row.status = "accepted";
    row.renderStatus = "pending";

    await expectServiceError(
      local.service.getArtifact(PROJECT_A, invoiceId, REPRESENTATION_PDF_ARTIFACT),
      "artifact_not_found",
    );
  });

  test("reports a missing artifact separately from a missing invoice", async () => {
    const { local, invoiceId } = await withSignedArtifact();

    await expectServiceError(
      local.service.getArtifact(PROJECT_A, invoiceId, "hacienda_response_xml"),
      "artifact_not_found",
    );
    await expectServiceError(
      local.service.getArtifact(
        PROJECT_A,
        "44444444-4444-4444-8444-444444444443",
        SIGNED_XML_ARTIFACT,
      ),
      "invoice_not_found",
    );
  });

  test("refuses to serve another project's artifact, and logs no download", async () => {
    const { local, invoiceId, row } = await withSignedArtifact();

    await expectServiceError(
      local.service.getArtifact(PROJECT_B, invoiceId, SIGNED_XML_ARTIFACT),
      "invoice_not_found",
    );
    expect(
      row.events.filter((event) => event.type === ARTIFACT_DOWNLOAD_EVENT),
    ).toHaveLength(0);
  });
});

/*
 * The monthly document allowance.
 *
 * A hosted deployment gives its customers a free ceiling and has to be able
 * to hold them to it. The ENGINE is the only place that can: a vendor's ERP
 * files documents against this service directly with an API key, so a control
 * plane counting its own synced mirror would be counting something that lags
 * the thing it is meant to gate.
 *
 * The engine still learns nothing about plans. It holds one nullable number
 * per account, exactly as `accounts.max_issuers` does, and the deployment
 * decides what that number is and why.
 */
describe("the monthly document allowance", () => {
  test("refuses a finalization once the month's allowance is used up", async () => {
    const { service } = harness({
      environment: "production",
      documentAllowance: { limit: 100, usedThisMonth: 100 },
    });

    await expectServiceError(
      service.createInvoice(PROJECT_A, command({ finalize: true }), null),
      "document_limit_reached",
    );
  });

  test("permits a finalization below the allowance", async () => {
    const { service } = harness({
      environment: "production",
      documentAllowance: { limit: 100, usedThisMonth: 99 },
    });

    const { invoice } = await service.createInvoice(
      PROJECT_A,
      command({ finalize: true }),
      null,
    );

    expect(invoice.status).not.toBe("draft");
  });

  test("an absent allowance never refuses", async () => {
    // Null is unlimited, not zero. Every account predates the column, and a
    // reading that treated the absence as a ceiling of nothing would stop
    // every customer of a deployment that has not set one.
    const { service } = harness({
      environment: "production",
      documentAllowance: { limit: null, usedThisMonth: 10_000 },
    });

    const { invoice } = await service.createInvoice(
      PROJECT_A,
      command({ finalize: true }),
      null,
    );

    expect(invoice.status).not.toBe("draft");
  });

  test("a draft does not consume the allowance", async () => {
    // A draft is not a filed document: it has no consecutive, no signature
    // and never reached Hacienda. Refusing one at the ceiling would block the
    // customer from preparing the work they will file next month.
    const { service } = harness({
      environment: "production",
      documentAllowance: { limit: 100, usedThisMonth: 100 },
    });

    const { invoice } = await service.createInvoice(
      PROJECT_A,
      command({ finalize: false }),
      null,
    );

    expect(invoice.status).toBe("draft");
  });

  test("a replay at the ceiling answers the original, not a refusal", async () => {
    /*
     * The allowance is checked AFTER the idempotency replay, and this is why.
     * A client that files its hundredth document, loses the response and
     * retries has not asked for a hundred and first -- it is asking what
     * happened to the one it already sent. Answering 429 there would leave it
     * unable to ever learn the clave of a document it successfully filed.
     */
    const { service } = harness({
      environment: "production",
      documentAllowance: { limit: 100, usedThisMonth: 99 },
    });
    const first = await service.createInvoice(
      PROJECT_A,
      command({ finalize: true }),
      "key-1",
    );

    const replay = await service.createInvoice(
      PROJECT_A,
      command({ finalize: true }),
      "key-1",
    );

    expect(replay.replay).toBe(true);
    expect(replay.invoice.id).toBe(first.invoice.id);
  });

  test("sandbox is never bounded, whatever the account's allowance says", async () => {
    /*
     * The whole point of the free tier. Sandbox documents cost a deployment
     * nothing real -- no Hacienda filing, no fiscal consequence -- and they
     * are where an integrator does the work that makes them worth having. A
     * ceiling there would spend the customer's allowance on their own
     * testing, which is the opposite of what it is for.
     */
    const { service } = harness({
      environment: "sandbox",
      documentAllowance: { limit: 1, usedThisMonth: 10_000 },
    });

    const { invoice } = await service.createInvoice(
      PROJECT_A,
      command({ finalize: true }),
      null,
    );

    expect(invoice.status).not.toBe("draft");
  });
});
