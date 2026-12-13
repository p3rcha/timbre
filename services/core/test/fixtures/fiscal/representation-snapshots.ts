import fixtureDocument from "./fe-complete.json";
import { parseCabysSnapshot } from "../../../src/cabys/snapshot";
import type { CabysStore } from "../../../src/cabys/store";
import type { CabysFact } from "../../../src/cabys/types";
import type {
  ExonerationClient,
  ExonerationGrant,
} from "../../../src/hacienda/exoneration-client";
import type { CalculatedInvoiceSnapshot } from "../../../src/fiscal/v4.4/calculator";
import { calculateInvoice } from "../../../src/fiscal/v4.4/calculator";
import type { ElectronicInvoiceV44Input } from "../../../src/fiscal/v4.4/invoice-schema";
import type { IssuerTaxProfile } from "../../../src/fiscal/v4.4/tax/types";
import {
  deriveSaleLines,
  resolveExoneration,
} from "../../../src/invoices/quote-service";
import {
  saleInvoiceSchema,
  type SaleInvoiceInput,
} from "../../../src/invoices/sale-schema";
import { assembleSaleDocument } from "../../../src/invoices/service";

/**
 * One sale, priced by the real engine, in every envelope the renderer draws.
 *
 * This module exists so `fiscal/v4.4/tax/end-to-end.integration.test.ts` and
 * `representation/renderer.test.ts` describe the SAME document. A renderer
 * test written against its own hand-built pair of snapshots keeps passing
 * long after the engine has stopped producing that pair -- the failure mode
 * is a green suite over a document nobody issues any more. So the sale, the
 * grant, the reference blocks and the derive/assemble/calculate pipeline are
 * defined once, here, and both suites import them.
 *
 * The two suites differ in exactly one thing, deliberately: which catalog
 * answers the CAByS lookups. The integration test passes a real
 * `createCabysStore(db)` over an ingested version in Postgres, because
 * proving the rate came out of the database is its whole point. The renderer
 * test needs no database and passes {@link fixtureCabysStore}, which answers
 * from the same JSONL snapshot that the integration test ingests. Same rows,
 * same rates, same goods/services flags -- so the money the renderer prints
 * is the money the integration test hand-verified.
 */

// ---------------------------------------------------------------------------
// The catalog rows the sale sells from
// ---------------------------------------------------------------------------

export const HARINA = "2312000000300"; // 13.00, goods
export const ARROZ = "0111101000200"; //  1.00, goods
export const CONSULTORIA = "7331100000000"; // 13.00, service
export const EDUCACION = "9312001000000"; //  2.00, service

/**
 * The one detail string lines 1 and 2 share.
 *
 * Those two lines are byte-identical in every field a caller controls and
 * differ ONLY in the CAByS code, which is what makes the goods/services
 * split provable from the catalog alone.
 */
export const TWIN_DETAIL = "Partida identica salvo el codigo CAByS";

/**
 * The instant both documents are issued at, and the Costa Rica calendar date
 * it falls on. 20:30 UTC is 14:30 in Costa Rica (UTC-6, no DST, ever), so the
 * two agree on the day and the 2026-01-01 catalog version is unambiguously
 * the one in force.
 */
export const EMISSION_INSTANT = new Date("2026-07-22T20:30:00Z");
export const ASOF = "2026-07-22";

/** The authorization number the sale claims. */
export const AUTHORIZATION = "EX-2026-000123";

/**
 * What Hacienda answers with for {@link AUTHORIZATION}.
 *
 * `coveredCabys` names ONE code, so coverage is exercised in both directions
 * in a single document. 75% is chosen over a 100% grant because 75% of 2% is
 * 1.50 -- a number matching neither the tariff (2.00) nor the percentage
 * (75.00), so only the correct formula produces it.
 */
export const GRANT: ExonerationGrant = {
  authorizationNumber: AUTHORIZATION,
  tipoDocumentoEX1: "03",
  nombreInstitucion: "03",
  fechaEmisionEX: "2026-01-15T00:00:00-06:00",
  validFrom: "2026-01-01",
  validUntil: "2026-12-31",
  percentage: "75.00",
  coveredCabys: [EDUCACION],
};

/** A stub Hacienda that knows exactly one authorization. */
export const exonerationClient: ExonerationClient = {
  lookup: async (authorizationNumber) =>
    authorizationNumber === AUTHORIZATION ? GRANT : null,
};

/** A 50-character clave standing in for the document a note corrects. */
export const REFERENCED_CLAVE =
  "50601011600310112345600100010100000000011999999999";

/** The date that referenced document was emitted on. */
export const REFERENCED_EMISSION = "2026-06-01T10:00:00-06:00";

/** What a credit note over {@link REFERENCED_CLAVE} says it is doing. */
export const CREDIT_NOTE_REASON = "Anula la factura por devolucion total";

/** And a debit note. */
export const DEBIT_NOTE_REASON = "Corrige el monto de la factura referenciada";

/**
 * The reference block a credit note carries: code 01, "anula documento de
 * referencia". A note that does not name the clave it corrects is unusable to
 * both the buyer and Hacienda, which is why the renderer must print it.
 */
export const CREDIT_NOTE_REFERENCE = {
  tipoDocIR: "01",
  numero: REFERENCED_CLAVE,
  fechaEmisionIR: REFERENCED_EMISSION,
  codigo: "01",
  razon: CREDIT_NOTE_REASON,
} as const;

/** The same, for a debit note: code 02, "corrige texto". */
export const DEBIT_NOTE_REFERENCE = {
  tipoDocIR: "01",
  numero: REFERENCED_CLAVE,
  fechaEmisionIR: REFERENCED_EMISSION,
  codigo: "02",
  razon: DEBIT_NOTE_REASON,
} as const;

// ---------------------------------------------------------------------------
// The sales
// ---------------------------------------------------------------------------

/**
 * Document A: a `normal`-regime issuer selling four lines across three tariff
 * rates, two line kinds and one partial exoneration.
 *
 * The identity blocks (`emisor`, `receptor`, activity codes) are lifted from
 * `fe-complete.json` because they are already known to satisfy the XSD; every
 * field the suites are actually about is written out here.
 */
export const SALE_A: SaleInvoiceInput = saleInvoiceSchema.parse({
  proveedorSistemas: fixtureDocument.proveedorSistemas,
  codigoActividadEmisor: fixtureDocument.codigoActividadEmisor,
  emisor: fixtureDocument.emisor,
  receptor: fixtureDocument.receptor,
  // Cash, so no `plazoCredito` is required and nothing about the payment terms
  // can move a total.
  condicionVenta: "01",
  exoneration: { authorizationNumber: AUTHORIZATION },
  lines: [
    // Line 1 -- the goods half of the twin pair. 13% from the catalog.
    {
      lineNumber: 1,
      cabys: HARINA,
      detail: TWIN_DETAIL,
      quantity: "2.000",
      unitOfMeasure: "Unid",
      unitPrice: "5000.00000",
    },
    // Line 2 -- the service half. Note `unitOfMeasure` is "Unid" here too:
    // even the one caller field that hints at a service ("Sp") is held
    // identical, so it cannot be credited with the split either.
    {
      lineNumber: 2,
      cabys: CONSULTORIA,
      detail: TWIN_DETAIL,
      quantity: "2.000",
      unitOfMeasure: "Unid",
      unitPrice: "5000.00000",
    },
    // Line 3 -- 1% goods. The first non-13% rate ever to reach an assembled
    // document; confirmed against nota 8.1 on 2026-08-22.
    {
      lineNumber: 3,
      cabys: ARROZ,
      detail: "Arroz descascarillado, saco de 50 kg",
      quantity: "4.000",
      unitOfMeasure: "Unid",
      unitPrice: "1500.00000",
    },
    // Line 4 -- 2% service, partially exonerated. The only line the grant
    // covers.
    {
      lineNumber: 4,
      cabys: EDUCACION,
      detail: "Servicios de educacion primaria, trimestre lectivo",
      quantity: "1.000",
      unitOfMeasure: "Unid",
      unitPrice: "40000.00000",
    },
  ],
});

/**
 * Document B: the same catalog, the same twin CAByS codes, a `simplificado`
 * issuer -- which charges no IVA while KEEPING the tariff code the catalog
 * rate resolved to.
 */
export const SALE_B: SaleInvoiceInput = saleInvoiceSchema.parse({
  proveedorSistemas: fixtureDocument.proveedorSistemas,
  codigoActividadEmisor: fixtureDocument.codigoActividadEmisor,
  emisor: fixtureDocument.emisor,
  receptor: fixtureDocument.receptor,
  condicionVenta: "01",
  lines: [
    {
      lineNumber: 1,
      cabys: HARINA,
      detail: "Harina de arroz, saco de 25 kg",
      quantity: "1.000",
      unitOfMeasure: "Unid",
      unitPrice: "10000.00000",
    },
    {
      lineNumber: 2,
      cabys: CONSULTORIA,
      detail: "Servicios de consultoria en gestion, hora profesional",
      quantity: "1.000",
      unitOfMeasure: "Unid",
      unitPrice: "4000.00000",
    },
  ],
});

/** {@link SALE_A} corrected by a credit note -- what an NC is issued against. */
export const CREDITED_SALE_A: SaleInvoiceInput = {
  ...SALE_A,
  informacionReferencia: [{ ...CREDIT_NOTE_REFERENCE }],
};

/** The same, for a debit note. */
export const DEBITED_SALE_A: SaleInvoiceInput = {
  ...SALE_A,
  informacionReferencia: [{ ...DEBIT_NOTE_REFERENCE }],
};

/** {@link SALE_A} with nobody named -- what a tiquete is issued against. */
export const ANONYMOUS_SALE_A: SaleInvoiceInput = (() => {
  const { receptor: _unidentified, ...rest } = SALE_A;
  return rest as SaleInvoiceInput;
})();

// ---------------------------------------------------------------------------
// The pipeline
// ---------------------------------------------------------------------------

/** Both frozen columns of one `electronic_invoices` row, plus its catalog. */
export interface DerivedDocument {
  /** `input_snapshot`: identity, descriptions, references. */
  document: ElectronicInvoiceV44Input;
  /** `calculated_snapshot`: every authoritative money string, plus provenance. */
  snapshot: CalculatedInvoiceSnapshot;
  /** The single catalog version id every line resolved against. */
  catalogVersion: string;
}

/**
 * Run one sale through the three stages the invoice path runs: derivation
 * (catalog lookup + tariff table + regime + exoneration), assembly, and
 * calculation.
 *
 * Numbering, signing and persistence are out of scope -- `assembleSaleDocument`
 * fills in placeholder identity for exactly that reason, which is also why
 * `RepresentationInput` takes `clave` and `numeroConsecutivo` separately from
 * the invoice row rather than from the frozen input.
 *
 * Derivation is deliberately document-type-agnostic: a credit note's tax is
 * the tax of what it credits, so the document type never enters here. It
 * chooses only the envelope, downstream.
 */
export async function deriveDocument(
  sale: SaleInvoiceInput,
  issuer: IssuerTaxProfile,
  cabysStore: Pick<CabysStore, "lookup">,
): Promise<DerivedDocument> {
  // Resolved ONCE per document, against the document's own date -- never
  // "now" -- exactly as the invoice service does it.
  const exoneration = sale.exoneration
    ? await resolveExoneration({
        authorizationNumber: sale.exoneration.authorizationNumber,
        asOf: ASOF,
        client: exonerationClient,
      })
    : undefined;

  const derived = await deriveSaleLines({
    lines: sale.lines,
    issuer,
    asOf: ASOF,
    cabysStore,
    exoneration,
  });

  const document = assembleSaleDocument(sale, derived.lines, EMISSION_INSTANT);

  return {
    document,
    snapshot: {
      ...calculateInvoice(document),
      provenance: derived.provenance,
    },
    catalogVersion: derived.catalogVersion,
  };
}

// ---------------------------------------------------------------------------
// A catalog that needs no database
// ---------------------------------------------------------------------------

/** The version id the in-memory store stamps onto every fact it answers. */
const FIXTURE_CATALOG_VERSION = "fixture-cabys-2026-01-01";

/**
 * The same rows `test/fixtures/cabys/snapshot-2026-01-01.jsonl` carries,
 * answered from memory and parsed by the REAL parser production ingest uses
 * -- so a rate or a goods/services flag here can only be wrong in the same
 * way the ingested catalog would be wrong.
 *
 * Read at module load with `Bun.file(...).text()`, which is why this module
 * has a top-level await. Only `lookup` is implemented: it is the entire
 * surface `deriveSaleLines` asks for.
 */
const catalogRows = new Map(
  parseCabysSnapshot(
    await Bun.file(
      new URL("../cabys/snapshot-2026-01-01.jsonl", import.meta.url),
    ).text(),
  ).map((row) => [row.code, row] as const),
);

export const fixtureCabysStore: Pick<CabysStore, "lookup"> = {
  lookup: async (code): Promise<CabysFact | null> => {
    const row = catalogRows.get(code);
    if (row === undefined) return null;
    return {
      code: row.code,
      description: row.description,
      rate: row.rate,
      isService: row.isService,
      status: row.status,
      catalogVersionId: FIXTURE_CATALOG_VERSION,
    };
  },
};

// ---------------------------------------------------------------------------
// The three snapshots the renderer is tested against
// ---------------------------------------------------------------------------

/** The factura: a receptor, no references. */
export const feSnapshot: DerivedDocument = await deriveDocument(
  SALE_A,
  { regime: "normal" },
  fixtureCabysStore,
);

/** The credit note: a receptor AND the clave of the document it corrects. */
export const noteSnapshot: DerivedDocument = await deriveDocument(
  CREDITED_SALE_A,
  { regime: "normal" },
  fixtureCabysStore,
);

/** The debit note: the same obligation, a different reference code. */
export const debitNoteSnapshot: DerivedDocument = await deriveDocument(
  DEBITED_SALE_A,
  { regime: "normal" },
  fixtureCabysStore,
);

/** The tiquete: no receptor at all, and no references. */
export const tiqueteSnapshot: DerivedDocument = await deriveDocument(
  ANONYMOUS_SALE_A,
  { regime: "normal" },
  fixtureCabysStore,
);
