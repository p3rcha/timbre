import { Decimal } from "../decimal";
import type { CodigoTarifaIva } from "../codes";
import type { TariffConfidence, TariffResolution } from "./types";

/**
 * Mapping a CAByS catalog rate percentage to a `CodigoTarifaIVA`.
 *
 * Hacienda's catalog answers with a NUMBER (`impuesto: 13`); the XML needs a
 * CODE (`08`). Since 2026-08-22 the authoritative mapping is in hand: nota 8.1
 * of *Anexos y Estructuras v4.4* (retrieved fresh, hash-matched to the
 * manifest pin) defines codes 01-11, and its table agrees exactly with the
 * vendored XSD's `CodigoTarifaIVAType` annotations -- two independent sources.
 *
 * What nota 8.1 still cannot do is read the caller's mind on two points, and
 * each is recorded where it applies:
 *  - A catalog rate of 0% is three different legal things (`01` full credit,
 *    `10` exempt, `11` no-credit); the percentage alone cannot pick one.
 *  - Codes `05`/`06`/`07` are transitory rates restricted by footnotes 30-32
 *    to Notas de Credito/Debito. Timbre only issues FE today, so those rates
 *    are refused rather than emitted under a restricted code.
 *
 * Each rule records how well it is grounded. A `provisional` rule resolves
 * normally but stamps its id and confidence into the invoice's provenance, so
 * documents issued under it are auditable in one query. Refusal is reserved
 * for a rate NO rule models.
 *
 * This file is meant to be read on its own by a domain expert checking it
 * against Anexos. Keep it free of anything that is not the mapping.
 */

export interface TariffRule {
  /** The catalog percentage, normalised to two fraction digits. */
  rate: string;
  codigoTarifaIVA: CodigoTarifaIva;
  rule: string;
  confidence: TariffConfidence;
  /** Why this mapping, and what the alternative reading would be. */
  note: string;
}

export const TARIFF_RULES: readonly TariffRule[] = [
  {
    rate: "13.00",
    codigoTarifaIVA: "08",
    rule: "R-RATE-13",
    confidence: "confirmed",
    note: "The general rate. Agreed by nota 8.1 and the XSD enumeration.",
  },
  {
    rate: "4.00",
    codigoTarifaIVA: "04",
    rule: "R-RATE-4",
    confidence: "confirmed",
    note: "Reduced 4%. Nota 8.1 assigns 04; code 06 is the same percentage but footnote 30 restricts it to NC/ND. 04 is the general code and stays correct on every type, so a note gets a legal document either way -- what is missing is the ability to CHOOSE 06 where a note intends the transitory rate, which needs the document-type awareness this table does not have.",
  },
  {
    rate: "2.00",
    codigoTarifaIVA: "03",
    rule: "R-RATE-2",
    confidence: "confirmed",
    note: "Reduced 2% per nota 8.1.",
  },
  {
    rate: "1.00",
    codigoTarifaIVA: "02",
    rule: "R-RATE-1",
    confidence: "confirmed",
    note: "Reduced 1% per nota 8.1 (canasta basica and similar).",
  },
  {
    rate: "0.50",
    codigoTarifaIVA: "09",
    rule: "R-RATE-050",
    confidence: "confirmed",
    note: "Reduced 0.5% per nota 8.1. This settles the old dispute: code 05 is Transitorio 0% (NC/ND-only), NOT 0.5%; a competitor's field documentation claiming otherwise was wrong.",
  },
  // rate "8.00" is deliberately UNMODELLED -- do not "helpfully" add it back.
  // Its only code, 07 (tarifa transitoria 8%), is restricted by nota 8.1
  // footnote 32 to Notas de Credito y Debito. Decided 2026-08-22 to refuse
  // rather than emit a restricted code on an FE, which has no legal code for
  // 8% at all.
  //
  // UPDATED 2026-08-23: NC and ND generators now exist, so the old blocker
  // ("Timbre issues FE only") is gone -- but the new one is that NOTHING
  // here knows which document type it is resolving for. `resolveTariff` takes
  // a rate and nothing else, and it is shared with `POST /quotes`, which has
  // no document type to give it. Lifting the refusal means threading the type
  // through derivation AND deciding what the whole transitory set (05/06/07)
  // does on each type -- a table this repository has no authoritative source
  // for beyond footnotes 30/32. So 8% stays refused on EVERY type: a refusal
  // is wrong-but-safe, a guessed transitory code is wrong-and-filed.
  {
    rate: "0.00",
    codigoTarifaIVA: "01",
    rule: "R-RATE-0",
    confidence: "provisional",
    note:
      "Tarifa 0%. Footnotes 29/33/34 give authoritative meanings to all three " +
      "zero-rate codes: 01 = full credit right (art. 32 num. 1 RLIVA, e.g. " +
      "CCSS/municipalities), 10 = exenta (Ley 9635 art. 8), 11 = no sujeto " +
      "without credit right. The catalog percentage cannot distinguish them. " +
      "Decided 2026-08-22 to keep emitting 01 pending context-driven " +
      "derivation; TotalComprobante is unaffected but ResumenFactura buckets " +
      "(and therefore the customer's D-104) move with this choice, which is " +
      "why it stays provisional and provenance-stamped.",
  },
];

const RULES_BY_RATE = new Map(TARIFF_RULES.map((rule) => [rule.rate, rule]));

export class TariffAmbiguousError extends Error {
  readonly code = "tariff_ambiguous";
  constructor(
    readonly rate: string,
    readonly knownRates: readonly string[],
  ) {
    super(
      `no tariff rule models a CAByS rate of ${rate}; modelled rates are ${knownRates.join(", ")}`,
    );
    this.name = "TariffAmbiguousError";
  }
}

/**
 * Normalise a rate to the two-fraction-digit spelling the table is keyed by,
 * so "13", "13.0" and "13.00" are the same rate.
 *
 * @throws {TariffAmbiguousError} when the input is not a number at all.
 */
function normalizeRate(rate: string): string {
  let decimal: Decimal;
  try {
    decimal = new Decimal(rate);
  } catch {
    throw new TariffAmbiguousError(rate, [...RULES_BY_RATE.keys()]);
  }
  if (!decimal.isFinite()) {
    throw new TariffAmbiguousError(rate, [...RULES_BY_RATE.keys()]);
  }
  return decimal.toFixed(2);
}

/**
 * Map a catalog rate percentage to its tariff code.
 *
 * @throws {TariffAmbiguousError} when no rule models the rate.
 */
export function resolveTariff(rate: string): TariffResolution {
  const normalized = normalizeRate(rate);
  const rule = RULES_BY_RATE.get(normalized);
  if (!rule) {
    throw new TariffAmbiguousError(normalized, [...RULES_BY_RATE.keys()]);
  }
  return {
    codigoTarifaIVA: rule.codigoTarifaIVA,
    tarifa: rule.rate,
    rule: rule.rule,
    confidence: rule.confidence,
  };
}
