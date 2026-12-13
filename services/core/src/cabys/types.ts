/**
 * One catalog row as it exists in a parsed snapshot, before it is written to
 * any version. Pure data -- no identity, no version.
 */
export interface CabysSourceRow {
  /** Exactly 13 digits. */
  code: string;
  description: string;
  /**
   * The catalog's IVA rate as a percentage, as a decimal string with two
   * fraction digits: "13.00", "1.00", "0.00".
   *
   * This is NOT a `CodigoTarifaIVA`. Mapping a percentage to a tariff code
   * needs context this module does not have and is deliberately elsewhere.
   */
  rate: string;
  /** Derived from the first digit: 0-4 merchandise, 5-9 service. */
  isService: boolean;
  /**
   * Hacienda's `estado`, verbatim. Semantics unestablished -- stored so the
   * data is not lost, and nothing may branch on it.
   */
  status: string;
  /** The CAByS hierarchy, outermost first. */
  categories: string[];
}

/**
 * What a catalog lookup answers with: a row plus the version that produced it.
 * The version travels with the fact so a caller cannot record one without the
 * other, which is what keeps a derived tax reproducible.
 */
export interface CabysFact {
  code: string;
  description: string;
  rate: string;
  isService: boolean;
  status: string;
  catalogVersionId: string;
}
