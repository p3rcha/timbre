import type { CabysFact } from "../../../cabys/types";
import type { ExonerationGrant } from "../../../hacienda/exoneration-client";
import type { IvaCobradoFabrica } from "../codes";
import { Decimal, formatFixed, formatMoney, toDecimal } from "../decimal";
import type { Exoneracion, Impuesto } from "../invoice-schema";
import { resolveTariff } from "./tariff-table";
import type {
  IssuerTaxProfile,
  TaxOverride,
  TaxProvenance,
} from "./types";

/**
 * Deriving one line's tax from the catalog plus context.
 *
 * Pure: no database, no network, no clock. Everything it needs is passed in,
 * which is what makes the domain rules testable in milliseconds and keeps the
 * risky part of tax derivation in one place.
 *
 * **No clock, and that is load-bearing for exonerations.** Whether a grant is
 * in force is judged against the DOCUMENT's `fechaEmision`, once per document,
 * by the caller (`quote-service.ts`'s `resolveExoneration`) -- never against
 * "now". Re-deriving last year's invoice must reach last year's answer, so
 * this function receives only grants already known to be valid and must never
 * grow a validity check of its own.
 *
 * The output is deliberately exactly what `calculator.ts` already consumes --
 * an `Impuesto[]` and the goods/services flag -- so the whole downstream
 * pipeline (numbering, XML, signing, submission, webhooks) is untouched.
 */

/** IVA. The only tax code the engine derives; specific taxes are deferred. */
const IVA_CODE = "01" as const;
const ZERO_TARIFA = "0.00";
/** Fraction digits of `TarifaExonerada` (xs:decimal totalDigits=4). */
const TARIFA_FRACTION_DIGITS = 2;

export class RegimeUnsupportedError extends Error {
  readonly code = "regime_unsupported";
  constructor(readonly regime: string) {
    super(
      `tax derivation for the '${regime}' regime is not modelled; refusing rather than guessing`,
    );
    this.name = "RegimeUnsupportedError";
  }
}

export interface DeriveLineTaxInput {
  numeroLinea: number;
  cabys: CabysFact;
  /** cantidad x precioUnitario - sum of discounts, as a decimal string. */
  subTotal: string;
  issuer: IssuerTaxProfile;
  ivaCobradoFabrica?: IvaCobradoFabrica | undefined;
  /**
   * The BUYER's exoneration authorization, already resolved and already known
   * to be in force at the document's `fechaEmision` -- see the module
   * docstring. Coverage, by contrast, IS decided here, because it is per-line:
   * an authorization does not exonerate everything a buyer purchases.
   */
  exoneration?: ExonerationGrant | undefined;
}

export interface DerivedLineTax {
  impuesto: Impuesto[];
  esServicio: boolean;
  provenance: TaxProvenance;
}

/**
 * The `Exoneracion` block for one line, or `undefined` when the grant does not
 * reach it.
 *
 * Two things decide that, and they are different questions:
 *
 * 1. **Coverage.** The authorization must name this line's CAByS code. Coverage
 *    is per-code -- an authorization for medical equipment does not exonerate
 *    the stationery on the same invoice. A grant whose `coveredCabys` is empty
 *    therefore covers nothing, which the caller turns into a refusal rather
 *    than a full-price line. That matters because Hacienda's 200 shape is
 *    unverified (see `exoneration-client.ts`): if the real response signals
 *    "covers everything" with a flag instead of a list, this reads it as
 *    "covers nothing" and refuses. Wrong, but wrong in the safe direction --
 *    a refused document, not a silently mis-taxed one.
 * 2. **Something to exonerate.** A grant is relief FROM a charge. On a line
 *    that is charged nothing anyway -- a simplificado issuer, factory-collected
 *    IVA, a 0% CAByS -- there is no relief to grant, and a zero block would
 *    attach the buyer's authorization to a line their exemption did not touch.
 *
 * The two amounts are computed from DIFFERENT bases, which is the field's whole
 * subtlety:
 *
 * - `montoExoneracion = monto x percentage / 100` -- an amount of money.
 * - `tarifaExonerada  = tarifa x percentage / 100` -- a RATE, not the grant's
 *   percentage. FE 4.4 renamed this field from 4.3's `PorcentajeExoneracion`
 *   precisely because it stopped being one, and the vocabulary is consistent
 *   across the schema: `Tarifa*` is always a tax rate, `Porcentaje*` always a
 *   percentage (`fe-v4.4-conformance-matrix.md`). So a 100% grant on a 13% line
 *   yields "13.00", not "100.00" -- which is what `fe-complete.json`'s fully
 *   exonerated line 3 carries, and what `derive.differential.test.ts` grades
 *   this against.
 *
 * `montoExoneracion` is taken from the ROUNDED `monto` that the document
 * carries, not from the unrounded product behind it, because `calculator.ts`
 * subtracts these two printed numbers from each other: they have to agree as
 * printed, not merely as intended.
 *
 * `articulo` / `inciso` are not emitted. Both are optional in the XSD, and
 * nothing in {@link ExonerationGrant} carries them -- Hacienda's 200 shape is
 * unverified, so inventing wire field names for them would be a guess of
 * exactly the kind this module refuses to make elsewhere.
 */
function deriveExoneracion(
  grant: ExonerationGrant,
  cabys: string,
  tarifa: string,
  monto: string,
): Exoneracion | undefined {
  if (!grant.coveredCabys.includes(cabys)) return undefined;

  const percentage = toDecimal(grant.percentage);
  const montoExoneracion = toDecimal(monto).times(percentage).dividedBy(100);
  if (montoExoneracion.lte(0)) return undefined;

  return {
    tipoDocumentoEX1: grant.tipoDocumentoEX1,
    numeroDocumento: grant.authorizationNumber,
    nombreInstitucion: grant.nombreInstitucion,
    fechaEmisionEX: grant.fechaEmisionEX,
    tarifaExonerada: formatFixed(
      toDecimal(tarifa).times(percentage).dividedBy(100),
      TARIFA_FRACTION_DIGITS,
    ),
    montoExoneracion: formatMoney(montoExoneracion),
  };
}

export function deriveLineTax(input: DeriveLineTaxInput): DerivedLineTax {
  // Refuse before doing any work: an unmodelled regime is not a rate problem,
  // and resolving the rate first would produce a misleading error.
  if (input.issuer.regime === "zona_franca") {
    throw new RegimeUnsupportedError(input.issuer.regime);
  }

  const resolution = resolveTariff(input.cabys.rate);
  const overrides: TaxOverride[] = [];

  // Context rules that zero the charge. Both keep the resolved tariff CODE --
  // the line is still classified by what it is -- and only drive the amount to
  // zero, which is what routes it into the exempt buckets downstream.
  let charged = true;

  if (input.issuer.regime === "simplificado") {
    charged = false;
    overrides.push({
      rule: "R-REGIME-SIMPLIFICADO",
      detail: "issuer is in the simplified regime and charges no IVA",
    });
  }

  if (input.ivaCobradoFabrica === "02") {
    charged = false;
    overrides.push({
      rule: "R-IVA-COBRADO-FABRICA",
      detail: "IVA was collected at factory level, so the line is exempt",
    });
  }

  const tarifa = charged ? resolution.tarifa : ZERO_TARIFA;
  const monto = charged
    ? toDecimal(input.subTotal).times(toDecimal(resolution.tarifa)).dividedBy(100)
    : new Decimal(0);
  const montoCharged = formatMoney(monto);

  // Applied AFTER the context rules above, not alongside them: the two zeroing
  // rules decide whether anything is charged at all, and an exoneration is
  // relief from a charge that was made.
  const grant = input.exoneration;
  let exoneracion: Exoneracion | undefined;
  if (grant) {
    exoneracion = deriveExoneracion(grant, input.cabys.code, tarifa, montoCharged);
    if (exoneracion) {
      overrides.push({
        rule: "R-EXONERATION",
        detail: `authorization ${grant.authorizationNumber} exonerates ${grant.percentage}% of this line's IVA`,
      });
    }
  }

  const impuesto: Impuesto[] = [
    {
      codigo: IVA_CODE,
      codigoTarifaIVA: resolution.codigoTarifaIVA,
      tarifa,
      // The GROSS tax, never netted down. `calculator.ts` computes
      // `impuestoNeto = monto - montoExoneracion` and routes the line into the
      // `TotalServExonerado` / `TotalMercExonerada` buckets; zeroing `monto`
      // here would count the relief twice.
      monto: montoCharged,
      ...(exoneracion ? { exoneracion } : {}),
    },
  ];

  return {
    impuesto,
    // The catalog decides the split -- the first CAByS digit -- so the caller
    // no longer supplies an esServicio hint and the calculator's
    // default-to-mercancia path becomes unreachable.
    esServicio: input.cabys.isService,
    provenance: {
      scope: `line[${input.numeroLinea}]`,
      cabys: input.cabys.code,
      catalogVersion: input.cabys.catalogVersionId,
      catalogRate: input.cabys.rate,
      rule: resolution.rule,
      confidence: resolution.confidence,
      codigoTarifaIVA: resolution.codigoTarifaIVA,
      overrides,
    },
  };
}
