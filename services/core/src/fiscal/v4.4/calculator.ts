import {
  Decimal,
  toDecimal,
  formatMoney,
  MONEY_FRACTION_DIGITS,
} from "./decimal";
import type {
  ElectronicInvoiceV44Input,
  LineaDetalle,
} from "./invoice-schema";
import type { CodigoImpuesto, CodigoTarifaIva, Moneda } from "./codes";
import type { TaxProvenance } from "./tax/types";

/**
 * Authoritative monetary calculation for FE v4.4.
 *
 * `calculateInvoice` is a **pure** function: given a validated
 * `ElectronicInvoiceV44Input` it derives every monetary field the Hacienda XSD
 * requires (line totals, taxes, exemptions, discounts, the ResumenFactura
 * summary, and the final TotalComprobante) using the exact formulas in the
 * "Calculation" column of `docs/fiscal/fe-v4.4-conformance-matrix.md`. It
 * performs no I/O, no registry/CAByS lookups, no numbering, and no signing —
 * those belong to later tasks. All arithmetic uses decimal.js (see decimal.ts);
 * JS `number` is never used for money or quantities. Values are accumulated at
 * high precision and rounded to each field's fraction digits only at output.
 *
 * Design decisions worth calling out (full rationale in task-6-report.md):
 *  - The per-tax `Monto` (matrix FE44-V-113 / -090) has NO formula in the
 *    matrix. It now arrives pre-derived by `tax/derive.ts` rather than
 *    caller-supplied (see authoritative tax derivation); for IVA
 *    lines this file still cross-checks it against base×tarifa, but a
 *    disagreement now throws `IvaMontoMismatchError` instead of warning --
 *    both sides are Timbre's own arithmetic, so a mismatch is a bug in
 *    derivation or calculation, not caller error.
 *  - Summary Serv / Merc buckets use each line's GROSS `MontoTotal`; discounts
 *    are subtracted once, at TotalVentaNeta ( = TotalVenta − TotalDescuentos ).
 *    This is the only reading under which TotalVentaNeta is meaningful.
 *  - `TotalImpuesto` is the NET tax actually charged (Σ line ImpuestoNeto), so
 *    exonerated and issuer-assumed tax are excluded from TotalComprobante.
 *  - Service-vs-goods classification is CAByS-driven: `tax/derive.ts` resolves
 *    it from the catalog and always populates the per-line `esServicio` flag
 *    before a line reaches this file, so the registry lookup this file used to
 *    defer is no longer out of scope -- it already happened upstream. An
 *    absent `esServicio` here is therefore a programming error, not a caller
 *    condition, and `classifyKind` throws rather than defaulting. It never
 *    affects TotalComprobante.
 */

// ---------------------------------------------------------------------------
// Tax-code groups
// ---------------------------------------------------------------------------

/** IVA-family codes: 01 = IVA, 07 = IVA (cálculo especial). */
const IVA_CODES = new Set<CodigoImpuesto>(["01", "07"]);

/**
 * Specific (non-tariff) taxes that are added to the IVA base for a line:
 * 02 selective consumption, 04 specific alcohol, 05 specific non-alcoholic
 * beverages / toilet soap, 12 cement (matrix FE44-C-100).
 */
const LINE_SPECIFIC_BASE_CODES = new Set<CodigoImpuesto>(["02", "04", "05", "12"]);

/**
 * Specific taxes added to a surtido component's IVA base (matrix FE44-C-078
 * lists 02, 04, 05 — cement 12 is not part of the component-level formula).
 */
const SURTIDO_SPECIFIC_BASE_CODES = new Set<CodigoImpuesto>(["02", "04", "05"]);

// ---------------------------------------------------------------------------
// Output types
// ---------------------------------------------------------------------------

export type LineKind = "servicio" | "mercancia";
export type LineTaxStatus = "gravado" | "exento" | "exonerado" | "noSujeto";

/** A single auditable calculation step. */
export interface CalculationTraceEntry {
  /** Where the value lives: "line[3]", "line[2].surtido[0]", "resumen". */
  scope: string;
  /** The derived field name, e.g. "baseImponible". */
  field: string;
  /** Human-readable formula (matrix-derived). */
  formula: string;
  /** The exact decimal-string inputs that produced the result. */
  inputs: Record<string, string>;
  /** The rounded decimal-string result. */
  result: string;
}

/** A non-fatal notice surfaced to the caller. */
export interface CalculationWarning {
  code: string;
  message: string;
  /** Scope the warning relates to, when line-specific. */
  scope?: string | undefined;
}

/** A tax after net computation (monto − exoneración). */
export interface CalculatedTax {
  codigo: CodigoImpuesto;
  codigoTarifaIVA?: CodigoTarifaIva | undefined;
  /** Gross tax amount as supplied by the caller. */
  monto: string;
  /** Exonerated portion (0 when no exoneration applies). */
  montoExoneracion: string;
  /** monto − montoExoneracion. */
  montoNeto: string;
}

/** Derived fields for one surtido (bundle) component. */
export interface CalculatedSurtidoComponent {
  montoTotalSurtido: string;
  subTotalSurtido: string;
  baseImponibleSurtido: string;
  impuestoSurtido: CalculatedTax[];
}

/** One detail line with every derived monetary field filled in. */
export interface CalculatedLine {
  numeroLinea: number;
  montoTotal: string;
  subTotal: string;
  baseImponible: string;
  impuesto: CalculatedTax[];
  impuestoAsumidoEmisorFabrica: string;
  impuestoNeto: string;
  montoTotalLinea: string;
  surtido?: CalculatedSurtidoComponent[] | undefined;
  kind: LineKind;
  status: LineTaxStatus;
}

export interface CalculatedDesgloseImpuesto {
  codigo: CodigoImpuesto;
  codigoTarifaIVA?: CodigoTarifaIva | undefined;
  totalMontoImpuesto: string;
}

export interface CalculatedMedioPago {
  tipoMedioPago?: string | undefined;
  medioPagoOtros?: string | undefined;
  totalMedioPago?: string | undefined;
}

/** The computed ResumenFactura totals (all money strings). */
export interface CalculatedResumen {
  codigoTipoMoneda: { codigoMoneda: Moneda; tipoCambio: string };
  totalServGravados: string;
  totalServExentos: string;
  totalServExonerado: string;
  totalServNoSujeto: string;
  totalMercanciasGravadas: string;
  totalMercanciasExentas: string;
  totalMercExonerada: string;
  totalMercNoSujeta: string;
  totalGravado: string;
  totalExento: string;
  totalExonerado: string;
  totalNoSujeto: string;
  totalVenta: string;
  totalDescuentos: string;
  totalVentaNeta: string;
  totalDesgloseImpuesto: CalculatedDesgloseImpuesto[];
  totalImpuesto: string;
  totalImpAsumEmisorFabrica: string;
  totalIVADevuelto: string;
  totalOtrosCargos: string;
  medioPago?: CalculatedMedioPago[] | undefined;
  totalComprobante: string;
}

export interface CalculatedElectronicInvoiceV44 {
  lines: CalculatedLine[];
  resumen: CalculatedResumen;
  trace: CalculationTraceEntry[];
  warnings: CalculationWarning[];
  /** Authoritative TotalComprobante — the value all downstream code trusts. */
  totalComprobante: string;
}

/**
 * What is FROZEN into `electronic_invoices.calculated_snapshot`: everything
 * `calculateInvoice` produced, plus the per-line tax provenance the invoice
 * service derived just before calling it.
 *
 * `calculateInvoice` does NOT produce this and cannot: provenance is a record
 * of a CAByS lookup and a rules table, neither of which this pure function
 * knows anything about. It is declared here, beside the type it extends,
 * because the two are always stored as one document — and it rides inside the
 * existing jsonb column precisely so the
 * `electronic_invoices_snapshot_immutable` trigger already covers it, with no
 * new column and no migration.
 *
 * Together with the invoice's pinned `cabys_catalog_version_id` and the
 * `trace` above, this is what makes a line's tax reconstructable years later
 * without depending on today's catalog or today's code.
 */
export interface CalculatedInvoiceSnapshot
  extends CalculatedElectronicInvoiceV44 {
  provenance: TaxProvenance[];
}

/**
 * Thrown by `calculateInvoice` when the caller supplied `input.expectedTotal`
 * and it disagrees (numerically) with the authoritative TotalComprobante. This
 * runs before numbering so a permanent fiscal number is never assigned to an
 * invoice whose total the caller miscalculated.
 */
export class ExpectedTotalMismatchError extends Error {
  readonly code = "EXPECTED_TOTAL_MISMATCH";
  constructor(
    readonly expected: string,
    readonly calculated: string,
  ) {
    super(
      `expectedTotal (${expected}) does not match the calculated TotalComprobante (${calculated})`,
    );
    this.name = "ExpectedTotalMismatchError";
  }
}

/**
 * Thrown when a line reaches `calculateInvoice` without `esServicio`
 * populated. `tax/derive.ts` always sets it from the CAByS catalog, so a
 * missing value here means a line skipped derivation entirely -- a bug in
 * whatever assembled the line, not a caller-supplied input problem. Unlike
 * `ExpectedTotalMismatchError`, this should never surface in a
 * correctly-wired pipeline; it exists as a regression guard.
 */
export class MissingServiceClassificationError extends Error {
  readonly code = "ES_SERVICIO_MISSING";
  constructor(readonly scope: string) {
    super(
      `internal invariant violated: ${scope}.esServicio is absent. CAByS-driven derivation must always supply it before calculateInvoice() runs; this is a bug in the derivation pipeline, not caller error.`,
    );
    this.name = "MissingServiceClassificationError";
  }
}

/**
 * Thrown when a line's IVA `monto` disagrees with `baseImponible × tarifa`.
 * Both sides are Timbre's own arithmetic -- `tax/derive.ts` computes `monto`
 * and this file computes `baseImponible` -- so a mismatch is a bug in that
 * seam, not caller error. Keeps the `IVA_MONTO_MISMATCH` code from the warning
 * this replaces, now upgraded to a hard failure.
 */
export class IvaMontoMismatchError extends Error {
  readonly code = "IVA_MONTO_MISMATCH";
  constructor(
    readonly scope: string,
    readonly monto: string,
    readonly expected: string,
  ) {
    super(
      `internal invariant violated: ${scope} IVA monto ${monto} differs from baseImponible × tarifa (${expected}). Both sides are Timbre's own arithmetic, so this is a bug in derive() or calculateLine(), not caller error.`,
    );
    this.name = "IvaMontoMismatchError";
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const ZERO = new Decimal(0);

interface EffectiveTax {
  codigo: CodigoImpuesto;
  codigoTarifaIVA?: CodigoTarifaIva | undefined;
  tarifa?: Decimal | undefined;
  monto: Decimal;
  montoExoneracion: Decimal;
}

interface Accumulator {
  trace: CalculationTraceEntry[];
  warnings: CalculationWarning[];
}

function pushTrace(
  acc: Accumulator,
  scope: string,
  field: string,
  formula: string,
  inputs: Record<string, string>,
  result: Decimal,
): string {
  const rendered = formatMoney(result);
  acc.trace.push({ scope, field, formula, inputs, result: rendered });
  return rendered;
}

/**
 * subTotal = gross − Σ discounts. Discounts compound: each is meant to apply to
 * the base minus the prior discount (matrix note on Descuento / DescuentoSurtido).
 * Because the caller supplies absolute discount amounts, the subtotal is the
 * gross minus their sum; we additionally verify the compounding invariant (each
 * discount ≤ the running base) and warn if it is violated.
 */
function subtotalAfterDiscounts(
  gross: Decimal,
  discounts: Decimal[],
  scope: string,
  acc: Accumulator,
): Decimal {
  let running = gross;
  for (const [index, discount] of discounts.entries()) {
    if (discount.gt(running)) {
      acc.warnings.push({
        code: "DISCOUNT_EXCEEDS_BASE",
        scope,
        message: `discount #${index + 1} (${formatMoney(discount)}) exceeds the running base (${formatMoney(running)}) it compounds on`,
      });
    }
    running = running.minus(discount);
  }
  return running;
}

// ---------------------------------------------------------------------------
// Surtido component calculation
// ---------------------------------------------------------------------------

type SurtidoComponent = NonNullable<
  LineaDetalle["detalleSurtido"]
>["lineaDetalleSurtido"][number];

function calculateSurtidoComponent(
  component: SurtidoComponent,
  scope: string,
  acc: Accumulator,
): { calc: CalculatedSurtidoComponent; effective: EffectiveTax[]; discounts: Decimal[] } {
  const cantidad = toDecimal(component.cantidadSurtido);
  const precio = toDecimal(component.precioUnitarioSurtido);

  const montoTotal = cantidad.times(precio);
  pushTrace(
    acc,
    scope,
    "montoTotalSurtido",
    "cantidadSurtido × precioUnitarioSurtido",
    { cantidadSurtido: component.cantidadSurtido, precioUnitarioSurtido: component.precioUnitarioSurtido },
    montoTotal,
  );

  const discounts = (component.descuentoSurtido ?? []).map((d) =>
    toDecimal(d.montoDescuentoSurtido),
  );
  const subTotal = subtotalAfterDiscounts(montoTotal, discounts, scope, acc);
  pushTrace(
    acc,
    scope,
    "subTotalSurtido",
    "montoTotalSurtido − Σ montoDescuentoSurtido",
    { montoTotalSurtido: formatMoney(montoTotal), descuentos: discounts.map((d) => formatMoney(d)).join(", ") || "0" },
    subTotal,
  );

  const effective: EffectiveTax[] = (component.impuestoSurtido ?? []).map((tax) => ({
    codigo: tax.codigoImpuestoSurtido,
    codigoTarifaIVA: tax.codigoTarifaIVASurtido,
    tarifa: tax.tarifaSurtido !== undefined ? toDecimal(tax.tarifaSurtido) : undefined,
    monto: toDecimal(tax.montoImpuestoSurtido),
    montoExoneracion: ZERO,
  }));

  const hasIva = effective.some(
    (t) => IVA_CODES.has(t.codigo) && (t.monto.gt(0) || (t.tarifa?.gt(0) ?? false)),
  );
  const specificSum = effective
    .filter((t) => SURTIDO_SPECIFIC_BASE_CODES.has(t.codigo))
    .reduce<Decimal>((s, t) => s.plus(t.monto), ZERO);
  const baseImponible = hasIva ? subTotal.plus(specificSum) : subTotal;
  pushTrace(
    acc,
    scope,
    "baseImponibleSurtido",
    hasIva
      ? "subTotalSurtido + Σ impuesto específico (02, 04, 05)"
      : "subTotalSurtido (sin IVA: base = subtotal)",
    { subTotalSurtido: formatMoney(subTotal), impuestoEspecifico: formatMoney(specificSum) },
    baseImponible,
  );

  const calc: CalculatedSurtidoComponent = {
    montoTotalSurtido: formatMoney(montoTotal),
    subTotalSurtido: formatMoney(subTotal),
    baseImponibleSurtido: formatMoney(baseImponible),
    impuestoSurtido: effective.map((t) => ({
      codigo: t.codigo,
      codigoTarifaIVA: t.codigoTarifaIVA,
      monto: formatMoney(t.monto),
      montoExoneracion: formatMoney(t.montoExoneracion),
      montoNeto: formatMoney(t.monto.minus(t.montoExoneracion)),
    })),
  };
  return { calc, effective, discounts };
}

// ---------------------------------------------------------------------------
// Line calculation
// ---------------------------------------------------------------------------

interface LineResult {
  calc: CalculatedLine;
  /** Gross line amount (before discounts) — feeds the summary buckets. */
  montoTotal: Decimal;
  /** All effective taxes on the line (component taxes for a surtido). */
  effective: EffectiveTax[];
  impuestoNeto: Decimal;
  impuestoAsumido: Decimal;
  /** Every discount on the line (line-level + surtido components). */
  discounts: Decimal[];
}

/**
 * `esServicio` is no longer an optional caller hint: `tax/derive.ts` always
 * sets it from the CAByS catalog before a line reaches this file, so the
 * default-to-mercancía path is unreachable in a correctly-wired pipeline. An
 * absent value is therefore a programming error, not a caller condition --
 * thrown, not defaulted-with-a-warning.
 */
function classifyKind(line: LineaDetalle, scope: string): LineKind {
  if (line.esServicio === undefined) {
    throw new MissingServiceClassificationError(scope);
  }
  return line.esServicio ? "servicio" : "mercancia";
}

function classifyStatus(
  line: LineaDetalle,
  effective: EffectiveTax[],
  scope: string,
  acc: Accumulator,
): LineTaxStatus {
  if (line.iVACobradoFabrica === "02") {
    acc.warnings.push({
      code: "IVA_COBRADO_FABRICA_EXENTO",
      scope,
      message:
        "IVACobradoFabrica = 02: IVA was collected at factory level, so the product is treated as exempt (código 02).",
    });
    return "exento";
  }
  const hasExoneration = effective.some((t) => t.montoExoneracion.gt(0));
  if (hasExoneration) return "exonerado";
  const hasPositiveIva = effective.some(
    (t) => IVA_CODES.has(t.codigo) && (t.monto.gt(0) || (t.tarifa?.gt(0) ?? false)),
  );
  return hasPositiveIva ? "gravado" : "exento";
}

function calculateLine(line: LineaDetalle, acc: Accumulator): LineResult {
  const scope = `line[${line.numeroLinea}]`;
  const impuestoAsumido = toDecimal(line.impuestoAsumidoEmisorFabrica);

  let montoTotal: Decimal;
  let subTotal: Decimal;
  let baseImponible: Decimal;
  let effective: EffectiveTax[];
  let surtidoCalc: CalculatedSurtidoComponent[] | undefined;
  const discounts: Decimal[] = [];

  if (line.detalleSurtido) {
    // Surtido line: every monetary field aggregates from the components.
    surtidoCalc = [];
    effective = [];
    let mtSum = ZERO;
    let stSum = ZERO;
    let baseSum = ZERO;
    line.detalleSurtido.lineaDetalleSurtido.forEach((component, index) => {
      const { calc, effective: eff, discounts: compDiscounts } =
        calculateSurtidoComponent(component, `${scope}.surtido[${index}]`, acc);
      surtidoCalc!.push(calc);
      effective.push(...eff);
      discounts.push(...compDiscounts);
      mtSum = mtSum.plus(toDecimal(calc.montoTotalSurtido));
      stSum = stSum.plus(toDecimal(calc.subTotalSurtido));
      baseSum = baseSum.plus(toDecimal(calc.baseImponibleSurtido));
    });
    montoTotal = mtSum;
    subTotal = stSum;
    baseImponible = baseSum;
    pushTrace(acc, scope, "montoTotal", "Σ montoTotalSurtido", { componentes: String(surtidoCalc.length) }, montoTotal);
    pushTrace(acc, scope, "subTotal", "Σ subTotalSurtido", { componentes: String(surtidoCalc.length) }, subTotal);
    pushTrace(acc, scope, "baseImponible", "Σ baseImponibleSurtido", { componentes: String(surtidoCalc.length) }, baseImponible);
  } else {
    const cantidad = toDecimal(line.cantidad);
    const precio = toDecimal(line.precioUnitario);
    montoTotal = cantidad.times(precio);
    pushTrace(
      acc,
      scope,
      "montoTotal",
      "cantidad × precioUnitario",
      { cantidad: line.cantidad, precioUnitario: line.precioUnitario },
      montoTotal,
    );

    const lineDiscounts = (line.descuento ?? []).map((d) => toDecimal(d.montoDescuento));
    discounts.push(...lineDiscounts);
    subTotal = subtotalAfterDiscounts(montoTotal, lineDiscounts, scope, acc);
    pushTrace(
      acc,
      scope,
      "subTotal",
      "montoTotal − Σ montoDescuento",
      { montoTotal: formatMoney(montoTotal), descuentos: lineDiscounts.map((d) => formatMoney(d)).join(", ") || "0" },
      subTotal,
    );

    effective = (line.impuesto ?? []).map((tax) => ({
      codigo: tax.codigo,
      codigoTarifaIVA: tax.codigoTarifaIVA,
      tarifa: tax.tarifa !== undefined ? toDecimal(tax.tarifa) : undefined,
      monto: toDecimal(tax.monto),
      montoExoneracion: tax.exoneracion ? toDecimal(tax.exoneracion.montoExoneracion) : ZERO,
    }));

    const hasIva = effective.some(
      (t) => IVA_CODES.has(t.codigo) && (t.monto.gt(0) || (t.tarifa?.gt(0) ?? false)),
    );
    const hasCode07 = effective.some((t) => t.codigo === "07");
    const editable = line.iVACobradoFabrica === "01" || hasCode07;
    const specificSum = effective
      .filter((t) => LINE_SPECIFIC_BASE_CODES.has(t.codigo))
      .reduce<Decimal>((s, t) => s.plus(t.monto), ZERO);

    if (editable) {
      // Matrix FE44-C-100: BaseImponible is editable when IVACobradoFabrica=01
      // or Impuesto código 07 is used; trust the caller-supplied value.
      baseImponible = toDecimal(line.baseImponible);
      acc.warnings.push({
        code: "BASE_IMPONIBLE_EDITABLE",
        scope,
        message:
          "BaseImponible taken from input (editable case: IVACobradoFabrica=01 or Impuesto código 07).",
      });
      pushTrace(acc, scope, "baseImponible", "input (editable: IVACobradoFabrica=01 / código 07)", { baseImponible: line.baseImponible }, baseImponible);
    } else {
      baseImponible = hasIva ? subTotal.plus(specificSum) : subTotal;
      pushTrace(
        acc,
        scope,
        "baseImponible",
        hasIva ? "subTotal + Σ impuesto específico (02, 04, 05, 12)" : "subTotal (sin IVA: base = subtotal)",
        { subTotal: formatMoney(subTotal), impuestoEspecifico: formatMoney(specificSum) },
        baseImponible,
      );
    }

    // Cross-check IVA monto against base × tarifa. The matrix gives no formula
    // for Impuesto/Monto, but both sides are now Timbre's own arithmetic --
    // tax/derive.ts computes monto, this file computes baseImponible -- so a
    // disagreement is an internal-invariant failure (a bug in derive() or
    // calculateLine()), not caller error. Thrown, not warned: see
    // IvaMontoMismatchError.
    for (const [index, t] of effective.entries()) {
      if (IVA_CODES.has(t.codigo) && t.tarifa && t.tarifa.gt(0)) {
        const expected = baseImponible.times(t.tarifa).dividedBy(100);
        if (!expected.toDecimalPlaces(MONEY_FRACTION_DIGITS).equals(t.monto.toDecimalPlaces(MONEY_FRACTION_DIGITS))) {
          throw new IvaMontoMismatchError(
            `${scope}.impuesto[${index}]`,
            formatMoney(t.monto),
            formatMoney(expected),
          );
        }
      }
    }
  }

  const grossTax = effective.reduce<Decimal>((s, t) => s.plus(t.monto), ZERO);
  const exonerated = effective.reduce<Decimal>((s, t) => s.plus(t.montoExoneracion), ZERO);
  const impuestoNeto = grossTax.minus(exonerated).minus(impuestoAsumido);
  pushTrace(
    acc,
    scope,
    "impuestoNeto",
    "Σ monto − Σ montoExoneracion − impuestoAsumidoEmisorFabrica",
    { montoImpuesto: formatMoney(grossTax), montoExonerado: formatMoney(exonerated), impuestoAsumido: formatMoney(impuestoAsumido) },
    impuestoNeto,
  );
  if (impuestoNeto.lt(0)) {
    acc.warnings.push({
      code: "NEGATIVE_IMPUESTO_NETO",
      scope,
      message: `impuestoNeto is negative (${formatMoney(impuestoNeto)}); exoneration + assumed tax exceed the gross tax.`,
    });
  }

  const montoTotalLinea = subTotal.plus(impuestoNeto);
  pushTrace(
    acc,
    scope,
    "montoTotalLinea",
    "subTotal + impuestoNeto",
    { subTotal: formatMoney(subTotal), impuestoNeto: formatMoney(impuestoNeto) },
    montoTotalLinea,
  );

  const kind = classifyKind(line, scope);
  const status = classifyStatus(line, effective, scope, acc);

  const calc: CalculatedLine = {
    numeroLinea: line.numeroLinea,
    montoTotal: formatMoney(montoTotal),
    subTotal: formatMoney(subTotal),
    baseImponible: formatMoney(baseImponible),
    impuesto: effective.map((t) => ({
      codigo: t.codigo,
      codigoTarifaIVA: t.codigoTarifaIVA,
      monto: formatMoney(t.monto),
      montoExoneracion: formatMoney(t.montoExoneracion),
      montoNeto: formatMoney(t.monto.minus(t.montoExoneracion)),
    })),
    impuestoAsumidoEmisorFabrica: formatMoney(impuestoAsumido),
    impuestoNeto: formatMoney(impuestoNeto),
    montoTotalLinea: formatMoney(montoTotalLinea),
    surtido: surtidoCalc,
    kind,
    status,
  };

  return { calc, montoTotal, effective, impuestoNeto, impuestoAsumido, discounts };
}

// ---------------------------------------------------------------------------
// Summary aggregation
// ---------------------------------------------------------------------------

type BucketKey =
  | "totalServGravados"
  | "totalServExentos"
  | "totalServExonerado"
  | "totalServNoSujeto"
  | "totalMercanciasGravadas"
  | "totalMercanciasExentas"
  | "totalMercExonerada"
  | "totalMercNoSujeta";

function bucketField(kind: LineKind, status: LineTaxStatus): BucketKey {
  const map: Record<LineKind, Record<LineTaxStatus, BucketKey>> = {
    servicio: {
      gravado: "totalServGravados",
      exento: "totalServExentos",
      exonerado: "totalServExonerado",
      noSujeto: "totalServNoSujeto",
    },
    mercancia: {
      gravado: "totalMercanciasGravadas",
      exento: "totalMercanciasExentas",
      exonerado: "totalMercExonerada",
      noSujeto: "totalMercNoSujeta",
    },
  };
  return map[kind][status];
}

function buildResumen(
  input: ElectronicInvoiceV44Input,
  lineResults: LineResult[],
  acc: Accumulator,
): CalculatedResumen {
  const scope = "resumen";
  const buckets: Record<BucketKey, Decimal> = {
    totalServGravados: ZERO,
    totalServExentos: ZERO,
    totalServExonerado: ZERO,
    totalServNoSujeto: ZERO,
    totalMercanciasGravadas: ZERO,
    totalMercanciasExentas: ZERO,
    totalMercExonerada: ZERO,
    totalMercNoSujeta: ZERO,
  };

  let totalDescuentos = ZERO;
  let totalImpuesto = ZERO;
  let totalImpAsum = ZERO;

  // Desglose: net tax grouped by (codigo, codigoTarifaIVA).
  const desglose = new Map<string, { codigo: CodigoImpuesto; codigoTarifaIVA?: CodigoTarifaIva | undefined; total: Decimal }>();

  for (const lr of lineResults) {
    const field = bucketField(lr.calc.kind, lr.calc.status);
    buckets[field] = buckets[field].plus(lr.montoTotal);
    for (const d of lr.discounts) totalDescuentos = totalDescuentos.plus(d);
    totalImpuesto = totalImpuesto.plus(lr.impuestoNeto);
    totalImpAsum = totalImpAsum.plus(lr.impuestoAsumido);

    for (const t of lr.effective) {
      const net = t.monto.minus(t.montoExoneracion);
      if (net.lte(0)) continue;
      const key = `${t.codigo}|${t.codigoTarifaIVA ?? ""}`;
      const entry = desglose.get(key);
      if (entry) entry.total = entry.total.plus(net);
      else desglose.set(key, { codigo: t.codigo, codigoTarifaIVA: t.codigoTarifaIVA, total: net });
    }
  }

  const totalGravado = buckets.totalServGravados.plus(buckets.totalMercanciasGravadas);
  const totalExento = buckets.totalServExentos.plus(buckets.totalMercanciasExentas);
  const totalExonerado = buckets.totalServExonerado.plus(buckets.totalMercExonerada);
  const totalNoSujeto = buckets.totalServNoSujeto.plus(buckets.totalMercNoSujeta);
  pushTrace(acc, scope, "totalGravado", "totalServGravados + totalMercanciasGravadas", { totalServGravados: formatMoney(buckets.totalServGravados), totalMercanciasGravadas: formatMoney(buckets.totalMercanciasGravadas) }, totalGravado);

  const totalVenta = totalGravado.plus(totalExento).plus(totalExonerado).plus(totalNoSujeto);
  pushTrace(acc, scope, "totalVenta", "totalGravado + totalExento + totalExonerado + totalNoSujeto", { totalGravado: formatMoney(totalGravado), totalExento: formatMoney(totalExento), totalExonerado: formatMoney(totalExonerado), totalNoSujeto: formatMoney(totalNoSujeto) }, totalVenta);

  pushTrace(acc, scope, "totalDescuentos", "Σ todos los montos de descuento (línea + surtido)", {}, totalDescuentos);
  const totalVentaNeta = totalVenta.minus(totalDescuentos);
  pushTrace(acc, scope, "totalVentaNeta", "totalVenta − totalDescuentos", { totalVenta: formatMoney(totalVenta), totalDescuentos: formatMoney(totalDescuentos) }, totalVentaNeta);

  const otrosCargos = input.otrosCargos ?? [];
  const totalOtrosCargos = otrosCargos.reduce<Decimal>((s, c) => s.plus(toDecimal(c.montoCargo)), ZERO);
  pushTrace(acc, scope, "totalOtrosCargos", "Σ montoCargo", {}, totalOtrosCargos);

  pushTrace(acc, scope, "totalImpuesto", "Σ impuestoNeto de cada línea", {}, totalImpuesto);

  const totalIVADevuelto = input.resumenFactura.totalIVADevuelto
    ? toDecimal(input.resumenFactura.totalIVADevuelto)
    : ZERO;

  const totalComprobante = totalVentaNeta
    .plus(totalImpuesto)
    .plus(totalOtrosCargos)
    .minus(totalIVADevuelto);
  pushTrace(
    acc,
    scope,
    "totalComprobante",
    "totalVentaNeta + totalImpuesto + totalOtrosCargos − totalIVADevuelto",
    { totalVentaNeta: formatMoney(totalVentaNeta), totalImpuesto: formatMoney(totalImpuesto), totalOtrosCargos: formatMoney(totalOtrosCargos), totalIVADevuelto: formatMoney(totalIVADevuelto) },
    totalComprobante,
  );

  const desgloseSorted = [...desglose.values()].sort((a, b) =>
    a.codigo === b.codigo
      ? (a.codigoTarifaIVA ?? "").localeCompare(b.codigoTarifaIVA ?? "")
      : a.codigo.localeCompare(b.codigo),
  );

  return {
    codigoTipoMoneda: {
      codigoMoneda: input.resumenFactura.codigoTipoMoneda.codigoMoneda,
      tipoCambio: input.resumenFactura.codigoTipoMoneda.tipoCambio,
    },
    totalServGravados: formatMoney(buckets.totalServGravados),
    totalServExentos: formatMoney(buckets.totalServExentos),
    totalServExonerado: formatMoney(buckets.totalServExonerado),
    totalServNoSujeto: formatMoney(buckets.totalServNoSujeto),
    totalMercanciasGravadas: formatMoney(buckets.totalMercanciasGravadas),
    totalMercanciasExentas: formatMoney(buckets.totalMercanciasExentas),
    totalMercExonerada: formatMoney(buckets.totalMercExonerada),
    totalMercNoSujeta: formatMoney(buckets.totalMercNoSujeta),
    totalGravado: formatMoney(totalGravado),
    totalExento: formatMoney(totalExento),
    totalExonerado: formatMoney(totalExonerado),
    totalNoSujeto: formatMoney(totalNoSujeto),
    totalVenta: formatMoney(totalVenta),
    totalDescuentos: formatMoney(totalDescuentos),
    totalVentaNeta: formatMoney(totalVentaNeta),
    totalDesgloseImpuesto: desgloseSorted.map((d) => ({
      codigo: d.codigo,
      codigoTarifaIVA: d.codigoTarifaIVA,
      totalMontoImpuesto: formatMoney(d.total),
    })),
    totalImpuesto: formatMoney(totalImpuesto),
    totalImpAsumEmisorFabrica: formatMoney(totalImpAsum),
    totalIVADevuelto: formatMoney(totalIVADevuelto),
    totalOtrosCargos: formatMoney(totalOtrosCargos),
    medioPago: input.resumenFactura.medioPago?.map((m) => ({
      tipoMedioPago: m.tipoMedioPago,
      medioPagoOtros: m.medioPagoOtros,
      totalMedioPago: m.totalMedioPago,
    })),
    totalComprobante: formatMoney(totalComprobante),
  };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Compute every derived monetary field for a validated FE v4.4 invoice input.
 *
 * @throws {ExpectedTotalMismatchError} when `input.expectedTotal` is present and
 *   does not numerically equal the calculated TotalComprobante.
 */
export function calculateInvoice(
  input: ElectronicInvoiceV44Input,
): CalculatedElectronicInvoiceV44 {
  const acc: Accumulator = { trace: [], warnings: [] };

  const lines = input.detalleServicio?.lineaDetalle ?? [];
  const lineResults = lines.map((line) => calculateLine(line, acc));
  const resumen = buildResumen(input, lineResults, acc);

  if (input.expectedTotal !== undefined) {
    const expected = toDecimal(input.expectedTotal);
    const calculated = toDecimal(resumen.totalComprobante);
    if (!expected.equals(calculated)) {
      throw new ExpectedTotalMismatchError(input.expectedTotal, resumen.totalComprobante);
    }
  }

  return {
    lines: lineResults.map((lr) => lr.calc),
    resumen,
    trace: acc.trace,
    warnings: acc.warnings,
    totalComprobante: resumen.totalComprobante,
  };
}
