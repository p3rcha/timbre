import { z } from "zod";

import type { CabysStore } from "../cabys/store";
import type { CabysFact } from "../cabys/types";
import {
  calculateInvoice as defaultCalculateInvoice,
  type CalculatedElectronicInvoiceV44,
  type CalculatedLine,
  type CalculatedResumen,
  type CalculationWarning,
} from "../fiscal/v4.4/calculator";
import { monedaSchema } from "../fiscal/v4.4/codes";
import { formatMoney, toDecimal, type Decimal } from "../fiscal/v4.4/decimal";
import {
  moneySchema,
  otrosCargosSchema,
  saleLinesSchema,
  type Descuento,
  type ElectronicInvoiceV44Input,
  type LineaDetalle,
  type ResumenFactura,
  type SaleLine,
} from "../fiscal/v4.4/invoice-schema";
import { deriveLineTax } from "../fiscal/v4.4/tax/derive";
import type { IssuerTaxProfile, TaxProvenance } from "../fiscal/v4.4/tax/types";
import {
  ExonerationAuthorizationFormatError,
  type ExonerationClient,
  type ExonerationGrant,
} from "../hacienda/exoneration-client";
import { toCostaRicaDateString } from "../lib/costa-rica-time";

/**
 * Pricing a sale without issuing anything.
 *
 * `POST /core/v1/quotes` runs exactly the derivation and calculation a
 * real invoice runs -- same catalog, same tariff table, same regime rules,
 * same `calculateInvoice` -- and stops there. No consecutive is consumed, no
 * clave allocated, no signature produced, no row written. That is what makes
 * it safe to expose and what makes it useful: an integrator can show a
 * customer their tax before committing to a number.
 *
 * The per-line assembly below (`assembleSaleLine` / `deriveSaleLines`) is
 * deliberately exported rather than kept private, because the invoice path
 * calls the SAME functions. Two copies of this logic is precisely how a quote
 * and the invoice that follows it would start to disagree, which is the one
 * thing a quote must never do.
 */

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

/**
 * The line's CAByS code is absent from the catalog version in force at the
 * quote's date. A refusal, not a warning: with no catalog row there is no
 * rate, and inventing one is exactly what tax derivation exists to stop.
 */
export class CabysUnknownError extends Error {
  readonly code = "cabys_unknown";
  constructor(
    readonly cabys: string,
    readonly scope: string,
    readonly asOf: string,
  ) {
    super(
      `${scope}: CAByS code ${cabys} is absent from the catalog version in force on ${asOf}`,
    );
    this.name = "CabysUnknownError";
  }
}

/** The issuer does not belong to this project, or is inactive. */
export class IssuerNotFoundError extends Error {
  readonly code = "issuer_not_found";
  constructor(readonly issuerId: string) {
    super("Issuer does not belong to this project or is inactive");
    this.name = "IssuerNotFoundError";
  }
}

/**
 * Two lines of one quote resolved against different catalog versions.
 *
 * Every lookup in a quote uses the same `asOf`, so this can only happen if a
 * new catalog version is activated mid-request. The answer would then be a
 * blend of two versions, reproducible against neither -- an internal
 * invariant failure, not a caller error, so it is reported as an outage
 * (retry and the quote resolves cleanly against the new version).
 */
export class CatalogVersionSplitError extends Error {
  readonly code = "catalog_version_split";
  constructor(
    readonly expected: string,
    readonly found: string,
    readonly scope: string,
  ) {
    super(
      `internal invariant violated: ${scope} resolved against catalog version ${found} while earlier lines resolved against ${expected}; a quote may not span two versions`,
    );
    this.name = "CatalogVersionSplitError";
  }
}

/**
 * The caller claimed an authorization Hacienda has never heard of.
 *
 * A refusal, and the distinction it rests on is the important one: a caller who
 * supplies NO authorization number never invokes the client and is taxed
 * normally. A caller who *claims* one that does not exist gets the document
 * refused. An unsubstantiated claim is never silently downgraded into a
 * full-price line -- that would hand back a plausible-looking quote built on a
 * claim nobody verified.
 */
export class ExonerationNotFoundError extends Error {
  readonly code = "exoneration_not_found";
  constructor() {
    // The number is NOT quoted, here or in any sibling below. It is a piece of
    // the buyer's tax affairs, and `exoneration-client.ts` keeps it out of
    // every log line and cache key; an error message that travels into the
    // gateway's logs would undo that.
    super(
      "Hacienda does not recognise the exoneration authorization number supplied",
    );
    this.name = "ExonerationNotFoundError";
  }
}

/**
 * The authorization exists but is not in force on the document's date.
 *
 * Judged at the DOCUMENT's date, never at "now", so re-pricing a back-dated
 * sale reaches the same answer tomorrow as it does today.
 */
export class ExonerationExpiredError extends Error {
  readonly code = "exoneration_expired";
  constructor(
    readonly validFrom: string,
    readonly validUntil: string,
    readonly asOf: string,
  ) {
    super(
      `the exoneration authorization is in force from ${validFrom} to ${validUntil}, which does not include ${asOf}`,
    );
    this.name = "ExonerationExpiredError";
  }
}

/**
 * The authorization is in force but covers none of the CAByS codes on this
 * document.
 *
 * Coverage is per-code, so a grant that covers *some* lines is normal and the
 * uncovered lines are simply taxed in full. This fires only when it reaches
 * nothing at all, which means the caller attached an authorization that cannot
 * apply -- a claim worth refusing rather than quietly ignoring.
 */
export class ExonerationCabysNotCoveredError extends Error {
  readonly code = "exoneration_cabys_not_covered";
  constructor(readonly cabys: readonly string[]) {
    super(
      `the exoneration authorization covers none of this document's CAByS codes (${cabys.join(", ")})`,
    );
    this.name = "ExonerationCabysNotCoveredError";
  }
}

/**
 * The authorization could not be looked up at all.
 *
 * **Refuses issuance**, and that is the deliberate trade in the design spec:
 * an outage at `/fe/ex` costs availability, while treating it as "no
 * exoneration" would charge 13% IVA to legally exempt buyers on real invoices,
 * silently. Note the asymmetry with the CAByS catalog, whose outage cannot
 * block anything because the snapshot is local.
 */
export class ExonerationUnavailableError extends Error {
  readonly code = "exoneration_unavailable";
  constructor(detail: string, options?: { cause?: unknown }) {
    super(
      `the exoneration authorization could not be verified with Hacienda (${detail}); refusing rather than charging the full rate`,
      options,
    );
    this.name = "ExonerationUnavailableError";
  }
}

// ---------------------------------------------------------------------------
// Request contract
// ---------------------------------------------------------------------------

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Zero as a DecimalDineroType string. */
const ZERO_MONEY = "0.00000";

/**
 * What a caller sends to be priced.
 *
 * `calculateInvoice` takes a whole `ElectronicInvoiceV44Input`, but it only
 * ever reads six things out of it: the detail lines, `otrosCargos`, and the
 * resumen's `codigoTipoMoneda`, `medioPago` and `totalIVADevuelto`, plus
 * `expectedTotal`. Everything else -- `emisor`, `receptor`, `clave`,
 * `numeroConsecutivo` -- is inert to the arithmetic. So this envelope asks
 * only for the fields that can move a number, and the service synthesizes
 * fixed placeholders for the identity ones (see `INERT_IDENTITY`).
 *
 * `medioPago` is the one calculator input deliberately left out: it echoes
 * into the resumen without changing a single derived amount, so it is noise
 * on a pricing call. Every other one is here, `totalIVADevuelto` included --
 * an envelope missing a field the calculator subtracts would quote a total
 * the invoice then contradicts.
 */
export const quoteRequestSchema = z.strictObject({
  issuerId: z.uuid(),
  /**
   * Costa Rica calendar date (YYYY-MM-DD) the quote is priced as of; it
   * selects the catalog version, exactly as an invoice's `fechaEmision`
   * does. Defaults to today in Costa Rica. English-named because this
   * envelope is Timbre's own contract, like `saleLineSchema`; the XSD-shaped
   * `fechaEmision` lives inside `ElectronicInvoiceV44Input`, which callers of
   * this endpoint never construct.
   */
  issueDate: z.string().regex(ISO_DATE).optional(),
  /**
   * The invoice currency and its exchange rate to colones. Both are reported
   * back verbatim: no amount is ever converted, so this cannot move a total.
   * The rate is required alongside the code because Timbre does not hold a
   * rate table and will not guess one.
   */
  currency: z
    .strictObject({ code: monedaSchema, exchangeRate: moneySchema })
    .optional(),
  /**
   * The BUYER's exoneration authorization. It belongs to the document, not to
   * a line: it is resolved ONCE and then applied per line by CAByS coverage.
   *
   * There is no receiver in this envelope -- receiver identity is inert to the
   * calculation -- so the number is carried at the top level rather than
   * dragging a whole `receptor` block in behind it.
   *
   * `3..40` characters is the XSD's own bound on `Exoneracion/NumeroDocumento`
   * and the whole of what Hacienda has published about the field. No tighter
   * pattern: no real authorization number has ever been observed, a guessed
   * shape was already shipped and reverted during development, and a local refusal
   * would deny an exonerated buyer before Hacienda ever got to answer. See
   * `docs/fiscal/hacienda-public-apis.md` §3.
   */
  exoneration: z
    .strictObject({ authorizationNumber: z.string().min(3).max(40) })
    .optional(),
  lines: saleLinesSchema,
  /**
   * Charges owed to a third party (freight, service charge, ...). Passed to
   * the calculator verbatim in its XSD shape: unlike a sale line, Timbre
   * derives nothing about them, so there is nothing to translate.
   */
  otherCharges: z.array(otrosCargosSchema).max(15).optional(),
  /**
   * `TotalIVADevuelto`: IVA returned to the buyer, subtracted from
   * `TotalComprobante`. Spelled and treated exactly as the invoice contract
   * spells it (`sale-schema.ts`), because that is the point of it being here.
   *
   * It is inert to derivation -- no rate, no bucket and no line amount moves
   * -- but the calculator subtracts it from the total, so a sale quoted
   * without it and then issued WITH it would get a quote that overstates the
   * total by exactly this amount. A quote disagreeing with its invoice is the
   * one failure this endpoint exists to rule out.
   */
  ivaReturned: moneySchema.optional(),
  /**
   * The total the caller expects. Never an override -- the quote is refused
   * when it disagrees, which is what makes it a useful cross-check during a
   * migration.
   */
  expectedTotal: moneySchema.optional(),
});

export type QuoteRequest = z.infer<typeof quoteRequestSchema>;

export interface QuoteResult {
  lines: CalculatedLine[];
  resumen: CalculatedResumen;
  provenance: TaxProvenance[];
  warnings: CalculationWarning[];
  /** The catalog version id every line resolved against. */
  catalogVersion: string;
}

// ---------------------------------------------------------------------------
// Exoneration resolution -- once per document, shared with the invoice path
// ---------------------------------------------------------------------------

/** Leading `YYYY-MM-DD` of a date or date-time, or `null` if there isn't one. */
const CALENDAR_DATE_PREFIX = /^(\d{4}-\d{2}-\d{2})/;

function calendarDate(value: string): string | null {
  return CALENDAR_DATE_PREFIX.exec(value)?.[1] ?? null;
}

export interface ExonerationResolutionInput {
  authorizationNumber: string;
  /**
   * The Costa Rica calendar date of the document being priced or issued -- its
   * `fechaEmision`, not "now".
   */
  asOf: string;
  client: ExonerationClient;
}

/**
 * Resolve one authorization number into a grant that is known to be in force.
 *
 * Called ONCE per document. An authorization is a property of the buyer, not of
 * a line, so calling it per line would multiply Hacienda traffic by the line
 * count for an answer that cannot differ -- and, worse, could return two
 * different answers for one document if the cache expired mid-loop.
 *
 * Validity is compared as `YYYY-MM-DD` STRINGS, never as `Date`. Costa Rica is
 * UTC-6 with no DST, so for six hours of every day a `Date` comparison lands on
 * the wrong calendar day -- which on the first or last day of a window is the
 * difference between an exonerated invoice and a fully taxed one. Both ends are
 * inclusive: an authorization valid until the 31st is valid on the 31st.
 *
 * Every failure mode is a refusal, none is a downgrade to "no exoneration":
 * see the four error classes above.
 */
export async function resolveExoneration(
  input: ExonerationResolutionInput,
): Promise<ExonerationGrant> {
  let grant: ExonerationGrant | null;
  try {
    grant = await input.client.lookup(input.authorizationNumber);
  } catch (error) {
    // A malformed number is a caller defect, not a Hacienda outage: it travels
    // out intact so the gateway can answer 400 rather than blaming an outage
    // that never happened. Everything else the client throws -- a timeout, a
    // 5xx, a body that does not match the contract -- means "we don't know",
    // which refuses.
    if (error instanceof ExonerationAuthorizationFormatError) {
      throw error;
    }
    throw new ExonerationUnavailableError(
      error instanceof Error ? error.name : "unknown error",
      { cause: error },
    );
  }

  if (grant === null) {
    throw new ExonerationNotFoundError();
  }

  const validFrom = calendarDate(grant.validFrom);
  const validUntil = calendarDate(grant.validUntil);
  if (validFrom === null || validUntil === null) {
    // Hacienda's 200 shape is unverified (`exoneration-client.ts`), and the
    // client passes dates through verbatim. A window we cannot read as a
    // calendar date is a shape we do not understand, which is the same
    // "we don't know" as an outage -- never a licence to compare it anyway.
    throw new ExonerationUnavailableError(
      "its validity window is not an ISO calendar date",
    );
  }
  if (input.asOf < validFrom || input.asOf > validUntil) {
    throw new ExonerationExpiredError(validFrom, validUntil, input.asOf);
  }

  return grant;
}

// ---------------------------------------------------------------------------
// The per-line assembly -- shared with the invoice path
// ---------------------------------------------------------------------------

/** A `LineaDetalle` built from a sale line, and why its tax is what it is. */
export interface AssembledSaleLine {
  linea: LineaDetalle;
  provenance: TaxProvenance;
}

function toDescuento(discount: NonNullable<SaleLine["discounts"]>[number]): Descuento {
  return {
    montoDescuento: discount.amount,
    codigoDescuento: discount.code,
    ...(discount.otherDescription !== undefined
      ? { codigoDescuentoOTRO: discount.otherDescription }
      : {}),
    ...(discount.nature !== undefined
      ? { naturalezaDescuento: discount.nature }
      : {}),
  };
}

/**
 * Turn one sale line plus its catalog fact into the `LineaDetalle` the
 * calculator and the XML generator consume.
 *
 * Pure: no clock, no I/O. The monetary fields it fills in (`montoTotal`,
 * `subTotal`, `baseImponible`, `impuestoNeto`, `montoTotalLinea`) are all
 * recomputed by `calculateInvoice` from `cantidad`, `precioUnitario` and the
 * discounts -- they are written here because the XSD shape requires them, and
 * the calculator's `IVA_MONTO_MISMATCH` invariant then guards that this
 * file's arithmetic and the calculator's agree.
 */
export function assembleSaleLine(
  sale: SaleLine,
  cabys: CabysFact,
  issuer: IssuerTaxProfile,
  /**
   * The document's exoneration grant, already resolved and already known to be
   * in force (see {@link resolveExoneration}). Whether it reaches THIS line is
   * decided by `deriveLineTax` from the CAByS code, not here.
   */
  exoneration?: ExonerationGrant | undefined,
): AssembledSaleLine {
  const montoTotal = toDecimal(sale.quantity).times(toDecimal(sale.unitPrice));
  const descuento = sale.discounts?.map(toDescuento);
  const subTotal = (descuento ?? []).reduce<Decimal>(
    (running, discount) => running.minus(toDecimal(discount.montoDescuento)),
    montoTotal,
  );

  const derived = deriveLineTax({
    numeroLinea: sale.lineNumber,
    cabys,
    // The UNROUNDED subtotal, not `formatMoney(subTotal)`. The calculator
    // cross-checks the derived tax against its own `baseImponible × tarifa`
    // computed at full precision; rounding the base to five digits here
    // first could round the product across a boundary and trip
    // `IvaMontoMismatchError` on a lawful line.
    subTotal: subTotal.toFixed(),
    issuer,
    ivaCobradoFabrica: sale.ivaCollectedAtFactory,
    ...(exoneration ? { exoneration } : {}),
  });

  // Gross tax minus whatever an exoneration relieved. No factory-assumed tax
  // today, so that term is zero. Every value here is an already
  // rounded money string -- the same ones the calculator will re-derive from,
  // so the two arrive at the same net by construction rather than by luck.
  const impuestoNeto = derived.impuesto.reduce(
    (running, tax) =>
      running
        .plus(toDecimal(tax.monto))
        .minus(
          tax.exoneracion ? toDecimal(tax.exoneracion.montoExoneracion) : 0,
        ),
    toDecimal(0),
  );

  const linea: LineaDetalle = {
    numeroLinea: sale.lineNumber,
    codigoCABYS: sale.cabys,
    // Derived from the catalog, never from the caller: see `deriveLineTax`.
    esServicio: derived.esServicio,
    ...(sale.commercialCode
      ? {
          codigoComercial: sale.commercialCode.map((commercial) => ({
            tipo: commercial.type,
            codigo: commercial.code,
          })),
        }
      : {}),
    cantidad: sale.quantity,
    unidadMedida: sale.unitOfMeasure,
    ...(sale.transactionType !== undefined
      ? { tipoTransaccion: sale.transactionType }
      : {}),
    ...(sale.unitOfMeasureCommercial !== undefined
      ? { unidadMedidaComercial: sale.unitOfMeasureCommercial }
      : {}),
    detalle: sale.detail,
    ...(sale.serialNumbers ? { numeroVINoSerie: sale.serialNumbers } : {}),
    ...(sale.medicineRegistry !== undefined
      ? { registroMedicamento: sale.medicineRegistry }
      : {}),
    ...(sale.pharmaceuticalForm !== undefined
      ? { formaFarmaceutica: sale.pharmaceuticalForm }
      : {}),
    precioUnitario: sale.unitPrice,
    montoTotal: formatMoney(montoTotal),
    ...(descuento ? { descuento } : {}),
    subTotal: formatMoney(subTotal),
    ...(sale.ivaCollectedAtFactory !== undefined
      ? { iVACobradoFabrica: sale.ivaCollectedAtFactory }
      : {}),
    // Only IVA is derived today, so no specific tax joins the
    // base and it equals the subtotal.
    baseImponible: formatMoney(subTotal),
    impuesto: derived.impuesto,
    impuestoAsumidoEmisorFabrica: ZERO_MONEY,
    impuestoNeto: formatMoney(impuestoNeto),
    montoTotalLinea: formatMoney(subTotal.plus(impuestoNeto)),
  };

  return { linea, provenance: derived.provenance };
}

export interface SaleLinesDerivationInput {
  lines: readonly SaleLine[];
  issuer: IssuerTaxProfile;
  /** The Costa Rica calendar date the catalog is read at. */
  asOf: string;
  cabysStore: Pick<CabysStore, "lookup">;
  /** The document's grant, resolved once by {@link resolveExoneration}. */
  exoneration?: ExonerationGrant | undefined;
}

export interface DerivedSaleLines {
  lines: LineaDetalle[];
  provenance: TaxProvenance[];
  /** The single catalog version id every line resolved against. */
  catalogVersion: string;
}

/**
 * Resolve, derive and assemble every line of a sale.
 *
 * Sequential on purpose: the first offending line is the one reported, so a
 * caller fixing a payload works through it in the order they wrote it rather
 * than being handed whichever lookup happened to lose a race.
 */
export async function deriveSaleLines(
  input: SaleLinesDerivationInput,
): Promise<DerivedSaleLines> {
  const lines: LineaDetalle[] = [];
  const provenance: TaxProvenance[] = [];
  let catalogVersion: string | null = null;

  for (const sale of input.lines) {
    const scope = `line[${sale.lineNumber}]`;
    const fact = await input.cabysStore.lookup(sale.cabys, input.asOf);
    if (!fact) {
      throw new CabysUnknownError(sale.cabys, scope, input.asOf);
    }
    if (catalogVersion === null) {
      catalogVersion = fact.catalogVersionId;
    } else if (fact.catalogVersionId !== catalogVersion) {
      throw new CatalogVersionSplitError(
        catalogVersion,
        fact.catalogVersionId,
        scope,
      );
    }

    const assembled = assembleSaleLine(
      sale,
      fact,
      input.issuer,
      input.exoneration,
    );
    lines.push(assembled.linea);
    provenance.push(assembled.provenance);
  }

  // A grant that reaches no line at all. Checked against the codes the caller
  // sent rather than against what was emitted, because a covered line that
  // happens to carry no tax (a simplificado issuer, a 0% CAByS) is still
  // covered -- refusing there would be a false alarm. Note that a grant whose
  // `coveredCabys` is empty always lands here: if Hacienda's unverified 200
  // shape turns out to signal "covers everything" with a flag rather than a
  // list, this refuses a document it should have exonerated. Wrong, but in the
  // safe direction, and the gated live test is what settles it.
  if (
    input.exoneration &&
    !input.lines.some((sale) =>
      input.exoneration!.coveredCabys.includes(sale.cabys),
    )
  ) {
    throw new ExonerationCabysNotCoveredError(
      input.lines.map((sale) => sale.cabys),
    );
  }

  if (catalogVersion === null) {
    // Unreachable through the schema (`lines` has a minimum of 1) and kept
    // as a guard for direct callers rather than as a caller-facing case.
    throw new Error("deriveSaleLines requires at least one line");
  }

  return { lines, provenance, catalogVersion };
}

// ---------------------------------------------------------------------------
// The document the calculator is handed
// ---------------------------------------------------------------------------

/**
 * The document identity `calculateInvoice` never reads.
 *
 * A quote has no issuer identity, no receiver, no fiscal number and no
 * emission of any kind, but the calculator's parameter type is the whole
 * FE 4.4 input. These placeholders satisfy that type (and the input schema,
 * so the shape stays legal if a future caller validates it) and are inert to
 * every total: verified against `calculator.ts`, which touches only
 * `detalleServicio`, `otrosCargos`, `resumenFactura.codigoTipoMoneda`,
 * `resumenFactura.medioPago`, `resumenFactura.totalIVADevuelto` and
 * `expectedTotal`. None of these values can reach a signed document -- the
 * quote path never persists, numbers or renders anything.
 */
const INERT_IDENTITY: Omit<
  ElectronicInvoiceV44Input,
  "fechaEmision" | "resumenFactura"
> = {
  clave: "0".repeat(50),
  proveedorSistemas: "QUOTE",
  codigoActividadEmisor: "000000",
  numeroConsecutivo: "0".repeat(20),
  emisor: {
    nombre: "Quote placeholder",
    identificacion: { tipo: "01", numero: "0" },
    ubicacion: {
      provincia: "1",
      canton: "01",
      distrito: "01",
      otrasSenas: "Quote placeholder",
    },
    correoElectronico: ["quotes@timbre.invalid"],
  },
  receptor: {
    nombre: "Quote placeholder",
    identificacion: { tipo: "01", numero: "0" },
  },
  condicionVenta: "01",
};

/** CRC at par, used when the caller states no currency. */
const DEFAULT_CURRENCY: ResumenFactura["codigoTipoMoneda"] = {
  codigoMoneda: "CRC",
  tipoCambio: "1.00000",
};

function synthesizeDocument(
  request: QuoteRequest,
  lines: LineaDetalle[],
  /** The Costa Rica calendar date the quote is priced at (the catalog `asOf`). */
  asOf: string,
): ElectronicInvoiceV44Input {
  const codigoTipoMoneda = request.currency
    ? {
        codigoMoneda: request.currency.code,
        tipoCambio: request.currency.exchangeRate,
      }
    : DEFAULT_CURRENCY;

  return {
    ...INERT_IDENTITY,
    // Not a placeholder: this is the date the sale is being priced for, so
    // it agrees with the catalog version the lines resolved against. Held at
    // the Costa Rica day boundary because a quote names a date, not an
    // instant -- and an instant would make an otherwise identical quote
    // differ from one second to the next.
    fechaEmision: `${asOf}T00:00:00-06:00`,
    detalleServicio: { lineaDetalle: lines },
    ...(request.otherCharges ? { otrosCargos: request.otherCharges } : {}),
    resumenFactura: {
      codigoTipoMoneda,
      // Threaded exactly as `assembleSaleDocument` threads it on the invoice
      // path, so the two paths hand the calculator the same subtrahend.
      ...(request.ivaReturned !== undefined
        ? { totalIVADevuelto: request.ivaReturned }
        : {}),
      // Every other resumen field is derived; these three are required by the
      // type and are overwritten by the calculator's own totals.
      totalVenta: "0",
      totalVentaNeta: "0",
      totalComprobante: "0",
    },
    ...(request.expectedTotal !== undefined
      ? { expectedTotal: request.expectedTotal }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface QuoteServiceDependencies {
  /** Read-only slice of the catalog store: a quote only ever looks codes up. */
  cabysStore: Pick<CabysStore, "lookup">;
  /**
   * The issuer's tax profile, scoped to the project, so one project cannot
   * price a sale against another project's issuer. `null` when the issuer
   * does not belong to the project or is inactive.
   */
  loadIssuerTaxProfile(
    projectId: string,
    issuerId: string,
  ): Promise<IssuerTaxProfile | null>;
  /**
   * Hacienda's exoneration-authorization lookup. Required, not optional: a
   * service wired without one would answer a request that claims an
   * authorization by charging the full rate, which is the single failure this
   * whole path exists to prevent. It is consulted only when a request actually
   * carries an authorization number.
   */
  exonerationClient: ExonerationClient;
  /** Injectable clock; defaults to `() => new Date()`. */
  now?(): Date;
  /** Injectable for deterministic tests; defaults to the real calculator. */
  calculateInvoice?: (
    input: ElectronicInvoiceV44Input,
  ) => CalculatedElectronicInvoiceV44;
}

export interface QuoteService {
  quote(projectId: string, request: QuoteRequest): Promise<QuoteResult>;
}

export function createQuoteService(
  dependencies: QuoteServiceDependencies,
): QuoteService {
  const { cabysStore, loadIssuerTaxProfile, exonerationClient } = dependencies;
  const calculate = dependencies.calculateInvoice ?? defaultCalculateInvoice;
  const now = dependencies.now ?? (() => new Date());

  async function quote(
    projectId: string,
    request: QuoteRequest,
  ): Promise<QuoteResult> {
    // Re-validated rather than trusted: the HTTP boundary already parses this
    // body, but the refusal of caller-supplied tax is a fiscal guarantee, not
    // a transport concern, and this service is also called directly.
    const parsed = quoteRequestSchema.parse(request);

    const emissionInstant = now();
    // Costa Rica is UTC-6 with no DST, so a UTC date is wrong for six hours of
    // every day -- exactly long enough to price against the wrong catalog
    // version on the day one takes effect.
    const asOf = parsed.issueDate ?? toCostaRicaDateString(emissionInstant);

    const issuer = await loadIssuerTaxProfile(projectId, parsed.issuerId);
    if (!issuer) {
      throw new IssuerNotFoundError(parsed.issuerId);
    }

    // Once per quote, before any line is derived: the answer is a property of
    // the buyer and the date, so a per-line lookup would be the same question
    // asked N times.
    const exoneration = parsed.exoneration
      ? await resolveExoneration({
          authorizationNumber: parsed.exoneration.authorizationNumber,
          asOf,
          client: exonerationClient,
        })
      : undefined;

    const derived = await deriveSaleLines({
      lines: parsed.lines,
      issuer,
      asOf,
      cabysStore,
      exoneration,
    });

    const calculated = calculate(
      synthesizeDocument(parsed, derived.lines, asOf),
    );

    return {
      lines: calculated.lines,
      resumen: calculated.resumen,
      provenance: derived.provenance,
      warnings: calculated.warnings,
      catalogVersion: derived.catalogVersion,
    };
  }

  return { quote };
}
