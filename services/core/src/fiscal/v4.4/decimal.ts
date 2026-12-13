import Decimal from "decimal.js";

/**
 * Decimal.js configuration for FE v4.4 monetary arithmetic.
 *
 * Rounding mode: ROUND_HALF_UP (Decimal.rounding = 4) — the conventional choice
 * for fiscal rounding (a tie at exactly .5 rounds away from zero). No row in the
 * conformance matrix specifies a different mode, so HALF_UP is used everywhere.
 * We set it explicitly here (rather than relying on the library default) so the
 * decision is visible and cannot drift if the global default ever changes.
 *
 * Precision: 40 significant digits internally — comfortably above the widest
 * XSD field (DecimalDineroType, totalDigits=18) plus headroom for intermediate
 * products (cantidad 16,3 × precioUnitario 18,5) so no rounding happens
 * mid-chain. Values are rounded to their field's fraction digits only at the
 * output boundary, via `formatMoney` / `formatFixed`.
 */
Decimal.set({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

export { Decimal };

/** Fraction digits of DecimalDineroType (xs:decimal totalDigits=18). */
export const MONEY_FRACTION_DIGITS = 5;

/** Parse a validated decimal-string into a Decimal. */
export function toDecimal(value: string | number | Decimal): Decimal {
  return new Decimal(value);
}

const ZERO = new Decimal(0);

/** Sum a list of decimal-strings / Decimals at full internal precision. */
export function sum(values: Array<string | Decimal>): Decimal {
  return values.reduce<Decimal>((acc, v) => acc.plus(new Decimal(v)), ZERO);
}

/**
 * Render a Decimal to a fixed number of fraction digits (rounding HALF_UP at the
 * boundary). This is the *only* place monetary rounding is applied.
 */
export function formatFixed(value: Decimal, fractionDigits: number): string {
  return value.toFixed(fractionDigits, Decimal.ROUND_HALF_UP);
}

/** Render a Decimal as a DecimalDineroType string (5 fraction digits). */
export function formatMoney(value: Decimal): string {
  return formatFixed(value, MONEY_FRACTION_DIGITS);
}
