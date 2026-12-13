import type { CabysSourceRow } from "./types";

/**
 * Parsing a normalized CAByS snapshot: one JSON object per line, mirroring the
 * shape Hacienda's own `/fe/cabys` returns.
 *
 * JSONL rather than CSV on purpose: a description containing a comma or a quote
 * cannot corrupt a row, and a bad line is reported by number instead of
 * silently shifting every column after it.
 *
 * This module is pure -- no database, no network -- so the validation rules,
 * where most of the bugs will be, are testable in milliseconds.
 */

const CODE_PATTERN = /^\d{13}$/;

/** The rate arrives as a JSON number and leaves as a decimal string. */
const MIN_RATE = 0;
const MAX_RATE = 100;

export class CabysSnapshotError extends Error {
  readonly code = "CABYS_SNAPSHOT_INVALID";
  constructor(
    readonly line: number,
    message: string,
  ) {
    super(`CAByS snapshot line ${line}: ${message}`);
    this.name = "CabysSnapshotError";
  }
}

interface RawRow {
  codigo?: unknown;
  descripcion?: unknown;
  impuesto?: unknown;
  estado?: unknown;
  categorias?: unknown;
}

/**
 * Parse and validate a snapshot. Throws on the FIRST invalid row rather than
 * accumulating: a snapshot with a bad row is a corrupt download, not a
 * partially usable catalog, and ingesting 19,000 of 20,500 codes would be worse
 * than ingesting none.
 */
export function parseCabysSnapshot(text: string): CabysSourceRow[] {
  const rows: CabysSourceRow[] = [];

  const lines = text.split("\n");
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (line === "") continue;
    const lineNumber = index + 1;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new CabysSnapshotError(lineNumber, "not valid JSON");
    }

    // `null`, `42`, `"x"` and `true` are all valid JSON but are not rows.
    // Without this guard the property access below throws a bare TypeError
    // with no line number, escaping the structured-error contract every
    // other invalid shape in this function honours. `parsed` is declared
    // `unknown` (not `RawRow`) precisely so the compiler cannot let a later
    // property access skip past this guard unnoticed -- the cast to `RawRow`
    // only happens once the guard has actually run.
    if (typeof parsed !== "object" || parsed === null) {
      throw new CabysSnapshotError(lineNumber, "must be a JSON object");
    }
    const row = parsed as RawRow;

    const code = row.codigo;
    if (typeof code !== "string" || !CODE_PATTERN.test(code)) {
      throw new CabysSnapshotError(
        lineNumber,
        `codigo must be exactly 13 digits, got ${JSON.stringify(code)}`,
      );
    }

    const description = row.descripcion;
    if (typeof description !== "string" || description.trim() === "") {
      throw new CabysSnapshotError(lineNumber, "descripcion must be a non-empty string");
    }

    const rate = row.impuesto;
    if (
      typeof rate !== "number" ||
      !Number.isFinite(rate) ||
      rate < MIN_RATE ||
      rate > MAX_RATE
    ) {
      throw new CabysSnapshotError(
        lineNumber,
        `impuesto must be a number between ${MIN_RATE} and ${MAX_RATE}, got ${JSON.stringify(rate)}`,
      );
    }

    const status = row.estado;
    if (status !== undefined && typeof status !== "string") {
      throw new CabysSnapshotError(lineNumber, "estado must be a string when present");
    }

    const categories = row.categorias;
    if (
      !Array.isArray(categories) ||
      categories.some((entry) => typeof entry !== "string")
    ) {
      throw new CabysSnapshotError(lineNumber, "categorias must be an array of strings");
    }

    rows.push({
      code,
      description: description.trim(),
      // The one place a JSON number is accepted; it becomes a decimal string
      // immediately and never travels as a number again.
      rate: rate.toFixed(2),
      isService: code.charCodeAt(0) >= "5".charCodeAt(0),
      status: status ?? "",
      categories: categories as string[],
    });
  }

  return rows;
}
