import type { CodigoTarifaIva } from "../codes";

/**
 * How well a mapping rule is grounded in an authoritative source.
 *
 * `confirmed` means every available source agrees. `provisional` means the
 * rule rests on secondary sources and must be re-checked against *Anexos y
 * Estructuras v4.4* when that document lands.
 *
 * This is DATA, not a comment, precisely so a provisional rule cannot be
 * promoted without a test change that shows up in review -- and so every
 * invoice issued under a provisional rule is findable in one query.
 */
export type TariffConfidence = "confirmed" | "provisional";

/** The outcome of mapping a catalog rate percentage to an XML tariff code. */
export interface TariffResolution {
  codigoTarifaIVA: CodigoTarifaIva;
  /** The percentage as a two-fraction-digit decimal string, e.g. "13.00". */
  tarifa: string;
  /** Stable identifier for the rule that produced this, e.g. "R-RATE-13". */
  rule: string;
  confidence: TariffConfidence;
}

/**
 * The issuer's tax regime. A `simplificado` issuer charges no IVA;
 * `zona_franca` is deliberately unmodelled and refuses -- see `derive.ts`.
 */
export type TaxRegime = "normal" | "simplificado" | "zona_franca";

export interface IssuerTaxProfile {
  regime: TaxRegime;
}

/** A context rule that fired and changed what the rate table alone would give. */
export interface TaxOverride {
  rule: string;
  detail: string;
}

/**
 * Why a line's tax is what it is, persisted inside the frozen fiscal snapshot.
 *
 * Between this, the invoice's pinned `cabys_catalog_version_id` and the
 * calculator's existing formula trace, a line's tax is reconstructable years
 * later without depending on today's catalog or today's code. That
 * reproducibility is the whole justification for deriving tax server-side.
 */
export interface TaxProvenance {
  /** Where the value lives, e.g. "line[3]" -- matches the calculator's trace. */
  scope: string;
  cabys: string;
  catalogVersion: string;
  catalogRate: string;
  rule: string;
  confidence: TariffConfidence;
  codigoTarifaIVA: CodigoTarifaIva;
  overrides: TaxOverride[];
}
