/**
 * Every value this module receives is a snapshot string taken from an
 * already-signed invoice: a decimal amount, a quantity, the 50-digit clave,
 * an ISO timestamp. The signed XML is the legal document; a rendered PDF is
 * only a human-readable view of it, and a view is only trustworthy if it can
 * never disagree with what it is a view of. Arithmetic is exactly how a
 * "view" quietly turns into a second, competing source of truth -- a
 * `toFixed` rounds, a `Number()` loses trailing zeros or overflows
 * precision, and either way the PDF ends up saying something the XML did
 * not sign. So this module is built entirely out of string manipulation:
 * split on ".", pad or slice characters, insert separators with a regex.
 * There is nothing here for a caller to accidentally recompute. (The
 * covering test in format.test.ts enforces this by tokenizing this file
 * with the real TypeScript scanner and inspecting the tokens, not by
 * scanning this text as a string, so naming these APIs here is safe.)
 */

function assertString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string") {
    throw new TypeError(
      `${label} must be the stored string, not a ${typeof value}`,
    );
  }
}

/**
 * Inserts a thousands separator into a run of digits without touching a
 * leading sign. Grouping is purely visual segmentation of characters that
 * are already known-correct -- it never changes which digits are present.
 */
function groupDigits(digits: string, separator: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, separator);
}

/** Splits off a leading "-" so the sign is never mistaken for a digit. */
function splitSign(value: string): { sign: string; unsigned: string } {
  if (value.startsWith("-")) {
    return { sign: "-", unsigned: value.slice(1) };
  }
  return { sign: "", unsigned: value };
}

/**
 * Formats a stored decimal amount for display: space-grouped thousands,
 * comma decimal separator, exactly two fraction digits -- the Costa Rican
 * convention (`1 234 567,89`).
 *
 * The fraction is truncated to two characters, never rounded. The stored
 * string is authoritative; if it carries more precision than the display
 * shows (e.g. a five-decimal snapshot), the extra digits are simply not
 * shown. Rounding "100.00500" up to "100,01" would print a number that
 * disagrees with the signed value it was rendered from -- truncation is the
 * only operation that guarantees the displayed digits are a strict subset of
 * the stored ones.
 */
export function formatMoneyForDisplay(value: string, currency: string): string {
  assertString(value, "value");
  // `currency` is validated now but not yet rendered -- it's reserved for a
  // later task's symbol/locale placement, so "accepted and unused" here is
  // intentional, not a dropped parameter.
  assertString(currency, "currency");

  const { sign, unsigned } = splitSign(value);
  const [integerPart = "0", fractionPart = ""] = unsigned.split(".");
  const paddedFraction = `${fractionPart}00`.slice(0, 2);

  return `${sign}${groupDigits(integerPart, " ")},${paddedFraction}`;
}

/**
 * Formats a stored quantity, keeping whatever precision the snapshot
 * carries and dropping only a trailing run of zero fraction digits (and the
 * separator with it) -- "2.500" reads as "2,5", not "2,500" or "2,50".
 */
export function formatQuantityForDisplay(value: string): string {
  assertString(value, "value");

  const { sign, unsigned } = splitSign(value);
  const [integerPart = "0", fractionPart = ""] = unsigned.split(".");
  const trimmedFraction = fractionPart.replace(/0+$/, "");

  const grouped = groupDigits(integerPart, " ");
  return trimmedFraction
    ? `${sign}${grouped},${trimmedFraction}`
    : `${sign}${grouped}`;
}

/**
 * Breaks the 50-character clave numérica into groups of five for legibility
 * on a printed page. Whitespace is display-only decoration: stripping it
 * always recovers the exact 50 characters that were stored.
 */
export function formatClave(clave: string): string {
  assertString(clave, "clave");

  return (clave.match(/.{1,5}/g) ?? []).join(" ");
}

/**
 * Renders an ISO-8601 date (or timestamp) as Costa Rican `DD/MM/YYYY`. The
 * year, month and day are lifted from fixed character offsets in the ISO
 * string -- there is no `Date` parsing, so there is no timezone conversion
 * to silently shift the calendar day away from the one that was signed.
 */
export function formatDate(iso: string): string {
  assertString(iso, "iso");

  const year = iso.slice(0, 4);
  const month = iso.slice(5, 7);
  const day = iso.slice(8, 10);

  return `${day}/${month}/${year}`;
}
