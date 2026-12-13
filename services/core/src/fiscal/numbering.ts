import { and, eq } from "drizzle-orm";
import type { CoreDatabase } from "../db/client";
import { sequences } from "../db/schema";
import type { Sequence } from "../db/schema";

/**
 * Costa Rica FE v4.4 fiscal numbering: the 20-digit `NumeroConsecutivo` and the
 * 50-character `Clave`.
 *
 * This file is split into two clearly-separated concerns:
 *
 *   1. PURE FORMATTING (no I/O, fully unit-testable): digit-group composition,
 *      zero-padding, validation and overflow detection for both identifiers,
 *      plus the injected security-code generator. None of these touch Postgres.
 *
 *   2. TRANSACTIONAL ALLOCATION (`allocateNumbering`): reads-and-increments the
 *      `sequences` row under a `SELECT ... FOR UPDATE` row lock, INSIDE a
 *      caller-supplied transaction. It never opens its own top-level
 *      transaction — atomicity and the rollback boundary are owned by the
 *      caller (the snapshot-freeze), so a rolled-back caller transaction
 *      returns the allocated consecutive to the pool automatically.
 *
 * Structural composition (NOT in our vendored conformance matrix, which only
 * records the flat `Clave` = [a-zA-Z0-9]{50,50} / `NumeroConsecutivo` = \d{20,20}
 * patterns). The internal digit groups are stable, public-domain knowledge
 * across the CR e-invoicing ecosystem, documented in Hacienda's "Anexos y
 * Estructuras" (see docs/fiscal/hacienda-v4.4-source-manifest.md):
 *
 *   NumeroConsecutivo (20) = branchCode(3) + terminalCode(5)
 *                            + tipoDocumento(2) + consecutive(10)
 *   Clave (50)             = codigoPais(3) + dia(2) + mes(2) + ano(2)
 *                            + identificacion(12) + consecutivoFinal(20)
 *                            + situacion(1) + codigoSeguridad(8)
 */

// ---------------------------------------------------------------------------
// Errors — each failure mode is its own class so callers (and tests) can tell
// an overflow apart from a bad identification apart from a missing sequence.
// ---------------------------------------------------------------------------

/** The next consecutive would need an 11th digit (exceeds 9999999999). */
export class ConsecutiveOverflowError extends Error {
  constructor(consecutive: number) {
    super(
      `Consecutive ${consecutive} exceeds the 10-digit maximum (9999999999); ` +
        `this sequence is exhausted and must not wrap around or truncate.`,
    );
    this.name = "ConsecutiveOverflowError";
  }
}

/** Consecutive is not a positive integer. */
export class InvalidConsecutiveError extends Error {
  constructor(consecutive: number) {
    super(`Consecutive must be a positive integer, received: ${consecutive}`);
    this.name = "InvalidConsecutiveError";
  }
}

export class InvalidBranchCodeError extends Error {
  constructor(branchCode: string) {
    super(`Branch code must be 1-3 digits, received: ${JSON.stringify(branchCode)}`);
    this.name = "InvalidBranchCodeError";
  }
}

export class InvalidTerminalCodeError extends Error {
  constructor(terminalCode: string) {
    super(
      `Terminal code must be 1-5 digits, received: ${JSON.stringify(terminalCode)}`,
    );
    this.name = "InvalidTerminalCodeError";
  }
}

/**
 * The issuer identification contains a non-digit character (or is empty / too
 * long). See the module note on why non-numeric identifications are a hard
 * error rather than being passed through: every real Costa Rica issuer
 * identification is numeric, and emitting letters in this segment for values
 * Timbre itself does not yet support would be an unverified guess about
 * Hacienda's tolerance.
 */
export class InvalidIdentificationError extends Error {
  constructor(identification: string) {
    super(
      "Issuer identification must be 1-12 digits (Costa Rica cedulas are " +
        "always numeric); refusing to build a Clave from a non-numeric value.",
    );
    this.name = "InvalidIdentificationError";
    // Keep the raw value off the message to avoid leaking it into logs; still
    // expose it for programmatic inspection.
    this.identification = identification;
  }
  readonly identification: string;
}

/** numeroConsecutivo passed to formatClave is not exactly 20 digits. */
export class InvalidNumeroConsecutivoError extends Error {
  constructor(value: string) {
    super(
      `numeroConsecutivo must be exactly 20 digits, received length ${value.length}`,
    );
    this.name = "InvalidNumeroConsecutivoError";
  }
}

/** The security code is not exactly 8 numeric digits. */
export class InvalidSecurityCodeError extends Error {
  constructor(value: string) {
    super(
      `Security code must be exactly 8 digits, received: ${JSON.stringify(value)}`,
    );
    this.name = "InvalidSecurityCodeError";
  }
}

export class InvalidCountryCodeError extends Error {
  constructor(value: string) {
    super(`Country code must be exactly 3 digits, received: ${JSON.stringify(value)}`);
    this.name = "InvalidCountryCodeError";
  }
}

/** No `sequences` row matched the allocation key. */
export class SequenceNotFoundError extends Error {
  constructor(key: AllocationKey) {
    super(
      "No sequence row found for " +
        `issuer=${key.issuerId} env=${key.environment} branch=${key.branchCode} ` +
        `terminal=${key.terminalCode} type=${key.documentType}. The sequence ` +
        "must be provisioned before numbers can be allocated.",
    );
    this.name = "SequenceNotFoundError";
  }
}

// ---------------------------------------------------------------------------
// Constants and small domain types
// ---------------------------------------------------------------------------

/** Timbre's internal document-type strings (mirrors documentTypeEnum). */
export type TimbreDocumentType = Sequence["documentType"];

/**
 * Hacienda's own 2-digit document-type code for the `tipoDocumento` group of
 * the NumeroConsecutivo. Only the four types Timbre currently supports are
 * mapped; the other Hacienda codes (CCE/CPCE/RCE/FEC/FEE, ...) are intentionally
 * absent because they are not part of this system yet.
 */
const HACIENDA_DOCUMENT_TYPE_CODE: Record<TimbreDocumentType, string> = {
  FE: "01",
  ND: "02",
  NC: "03",
  TE: "04",
};

/**
 * Transmission situation. Only `normal` (real-time transmission, digit `1`) is
 * wired up today. The union is deliberately open so contingency (`2`) and
 * no-internet (`3`) modes can be added later without a breaking change — a new
 * member here plus a new entry in SITUACION_DIGIT is all it takes.
 */
export type Situacion = "normal";

const SITUACION_DIGIT: Record<Situacion, string> = {
  normal: "1",
};

/** Costa Rica's fixed country prefix used inside the Clave. Not configurable. */
export const COSTA_RICA_COUNTRY_CODE = "506";

/** Largest value representable in the 10-digit consecutive group. */
export const MAX_CONSECUTIVE = 9_999_999_999;

/**
 * Costa Rica observes UTC-6 year-round (no daylight saving), so the emission
 * calendar date is derived by shifting the instant by a fixed offset. Deriving
 * it this way (rather than from the host's local `Date` getters) keeps the
 * result independent of wherever the process happens to run.
 */
const COSTA_RICA_UTC_OFFSET_MINUTES = -6 * 60;

// ---------------------------------------------------------------------------
// Pure formatting — NumeroConsecutivo
// ---------------------------------------------------------------------------

export interface NumeroConsecutivoParts {
  /** Branch code from the sequence row; 1-3 digits, zero-padded left to 3. */
  branchCode: string;
  /** Terminal code from the sequence row; 1-5 digits, zero-padded left to 5. */
  terminalCode: string;
  documentType: TimbreDocumentType;
  /** Atomically-allocated 1..9999999999 sequence number. */
  consecutive: number;
}

function coerceDigits(
  value: string,
  width: number,
  onError: (value: string) => never,
): string {
  if (!new RegExp(`^\\d{1,${width}}$`).test(value)) {
    onError(value);
  }
  return value.padStart(width, "0");
}

/**
 * Build the 20-digit NumeroConsecutivo. Throws:
 *  - {@link InvalidBranchCodeError} / {@link InvalidTerminalCodeError} for
 *    non-numeric or over-wide codes,
 *  - {@link InvalidConsecutiveError} for a non-positive / non-integer value,
 *  - {@link ConsecutiveOverflowError} when the value exceeds 9999999999
 *    (never silently wraps or truncates).
 */
export function formatNumeroConsecutivo(parts: NumeroConsecutivoParts): string {
  const branch = coerceDigits(parts.branchCode, 3, (v) => {
    throw new InvalidBranchCodeError(v);
  });
  const terminal = coerceDigits(parts.terminalCode, 5, (v) => {
    throw new InvalidTerminalCodeError(v);
  });
  const tipoDocumento = HACIENDA_DOCUMENT_TYPE_CODE[parts.documentType];

  if (!Number.isInteger(parts.consecutive) || parts.consecutive < 1) {
    throw new InvalidConsecutiveError(parts.consecutive);
  }
  if (parts.consecutive > MAX_CONSECUTIVE) {
    throw new ConsecutiveOverflowError(parts.consecutive);
  }

  const consecutive = String(parts.consecutive).padStart(10, "0");
  return branch + terminal + tipoDocumento + consecutive;
}

// ---------------------------------------------------------------------------
// Pure formatting — Clave
// ---------------------------------------------------------------------------

/** Day / month / 2-digit-year of an instant in Costa Rica local time (UTC-6). */
export function toCostaRicaDateParts(instant: Date): {
  day: string;
  month: string;
  year: string;
} {
  const shifted = new Date(
    instant.getTime() + COSTA_RICA_UTC_OFFSET_MINUTES * 60_000,
  );
  return {
    day: String(shifted.getUTCDate()).padStart(2, "0"),
    month: String(shifted.getUTCMonth() + 1).padStart(2, "0"),
    year: String(shifted.getUTCFullYear() % 100).padStart(2, "0"),
  };
}

export interface ClaveParts {
  /** Emission instant; converted to the Costa Rica calendar date internally. */
  emissionDate: Date;
  /** Issuer tax ID; must be 1-12 digits, zero-padded left to 12. */
  identification: string;
  /** The 20-digit NumeroConsecutivo (used verbatim as consecutivoFinal). */
  numeroConsecutivo: string;
  /** Defaults to `"normal"` (situacion digit `1`). */
  situacion?: Situacion;
  /** 8-digit numeric security code. */
  securityCode: string;
  /** Defaults to {@link COSTA_RICA_COUNTRY_CODE} (`"506"`). */
  countryCode?: string;
}

/**
 * Build the 50-character Clave. Throws {@link InvalidIdentificationError},
 * {@link InvalidNumeroConsecutivoError}, {@link InvalidSecurityCodeError} or
 * {@link InvalidCountryCodeError} on malformed components.
 */
export function formatClave(parts: ClaveParts): string {
  const countryCode = parts.countryCode ?? COSTA_RICA_COUNTRY_CODE;
  if (!/^\d{3}$/.test(countryCode)) {
    throw new InvalidCountryCodeError(countryCode);
  }

  const { day, month, year } = toCostaRicaDateParts(parts.emissionDate);

  if (!/^\d{1,12}$/.test(parts.identification)) {
    throw new InvalidIdentificationError(parts.identification);
  }
  const identificacion = parts.identification.padStart(12, "0");

  if (!/^\d{20}$/.test(parts.numeroConsecutivo)) {
    throw new InvalidNumeroConsecutivoError(parts.numeroConsecutivo);
  }

  if (!/^\d{8}$/.test(parts.securityCode)) {
    throw new InvalidSecurityCodeError(parts.securityCode);
  }

  const situacion = SITUACION_DIGIT[parts.situacion ?? "normal"];

  return (
    countryCode +
    day +
    month +
    year +
    identificacion +
    parts.numeroConsecutivo +
    situacion +
    parts.securityCode
  );
}

// ---------------------------------------------------------------------------
// Injected cryptographic security-code source
// ---------------------------------------------------------------------------

/**
 * Fills the given typed array with random 32-bit words. The production default
 * is `crypto.getRandomValues`; tests inject a deterministic fake so the emitted
 * security code (and therefore the whole Clave) is reproducible.
 */
export type RandomWordSource = (out: Uint32Array) => void;

const defaultRandomWordSource: RandomWordSource = (out) => {
  crypto.getRandomValues(out);
};

// 2^32 is not a multiple of 10^8, so a plain modulo would bias the low codes.
// Reject the top partial bucket to keep the 8-digit code uniform over 0..10^8-1.
const REJECTION_THRESHOLD =
  Math.floor(0x1_0000_0000 / 100_000_000) * 100_000_000; // 4_200_000_000

/**
 * Build a security-code generator: a `() => string` returning a uniformly
 * random 8-digit numeric code. Defaults to a `crypto.getRandomValues`-backed
 * source; pass a deterministic {@link RandomWordSource} in tests.
 */
export function createSecurityCodeGenerator(
  randomWordSource: RandomWordSource = defaultRandomWordSource,
): () => string {
  const buffer = new Uint32Array(1);
  return () => {
    let value: number;
    do {
      randomWordSource(buffer);
      value = buffer[0] ?? 0;
    } while (value >= REJECTION_THRESHOLD);
    return String(value % 100_000_000).padStart(8, "0");
  };
}

/** Process-wide default generator (real CSPRNG). */
export const defaultSecurityCodeGenerator = createSecurityCodeGenerator();

// ---------------------------------------------------------------------------
// Transactional allocation
// ---------------------------------------------------------------------------

/** Uniquely identifies a `sequences` row. */
export interface AllocationKey {
  issuerId: string;
  environment: Sequence["environment"];
  branchCode: string;
  terminalCode: string;
  documentType: TimbreDocumentType;
}

export interface AllocateNumberingParams {
  key: AllocationKey;
  /** Issuer tax ID for the Clave's identificacion group. */
  identification: string;
  /** Emission instant (from an injected clock / the caller). */
  emissionDate: Date;
  situacion?: Situacion;
  /** Injected 8-digit security-code source; defaults to the real CSPRNG one. */
  randomSecurityCode?: () => string;
}

export interface AllocatedNumbering {
  /** Raw consecutive value consumed from the sequence (1..9999999999). */
  consecutive: number;
  numeroConsecutivo: string;
  clave: string;
  securityCode: string;
}

/**
 * The subset of a Drizzle handle this module needs. Extracting the transaction
 * type from `CoreDatabase["transaction"]` means the caller's `db.transaction`
 * callback argument is assignable here with no casts. The top-level `db` also
 * satisfies it, but callers MUST pass a transaction so that (a) the FOR UPDATE
 * lock is held for the read-modify-write and (b) a caller rollback returns the
 * consecutive to the pool.
 */
export type NumberingTransaction = Parameters<
  Parameters<CoreDatabase["transaction"]>[0]
>[0];

/**
 * Atomically allocate the next consecutive for a sequence and build both
 * identifiers, running INSIDE the caller-supplied transaction.
 *
 * Steps, all under the caller's transaction:
 *   1. `SELECT ... FOR UPDATE` the specific sequence row (serializes concurrent
 *      allocators on this exact row; others block until this tx commits/rolls
 *      back).
 *   2. Format the NumeroConsecutivo from the current value — this throws on
 *      overflow BEFORE any write, so an exhausted sequence never advances.
 *   3. Increment `nextConsecutiveNumber`. This write is only made permanent by
 *      the caller's COMMIT; if the caller rolls back, the increment is undone
 *      and the next allocation reuses the same value (the "rollback boundary").
 *   4. Build the Clave from the emission date, identification, security code and
 *      the just-built NumeroConsecutivo.
 */
export async function allocateNumbering(
  tx: NumberingTransaction,
  params: AllocateNumberingParams,
): Promise<AllocatedNumbering> {
  const { key } = params;

  const [row] = await tx
    .select({
      id: sequences.id,
      nextConsecutiveNumber: sequences.nextConsecutiveNumber,
    })
    .from(sequences)
    .where(
      and(
        eq(sequences.issuerId, key.issuerId),
        eq(sequences.environment, key.environment),
        eq(sequences.branchCode, key.branchCode),
        eq(sequences.terminalCode, key.terminalCode),
        eq(sequences.documentType, key.documentType),
      ),
    )
    .for("update")
    .limit(1);

  if (!row) {
    throw new SequenceNotFoundError(key);
  }

  const consecutive = row.nextConsecutiveNumber;

  // Format first: this throws ConsecutiveOverflowError before we write, so an
  // exhausted sequence is never advanced past its maximum.
  const numeroConsecutivo = formatNumeroConsecutivo({
    branchCode: key.branchCode,
    terminalCode: key.terminalCode,
    documentType: key.documentType,
    consecutive,
  });

  await tx
    .update(sequences)
    .set({ nextConsecutiveNumber: consecutive + 1 })
    .where(eq(sequences.id, row.id));

  const generateSecurityCode =
    params.randomSecurityCode ?? defaultSecurityCodeGenerator;
  const securityCode = generateSecurityCode();

  const clave = formatClave({
    emissionDate: params.emissionDate,
    identification: params.identification,
    numeroConsecutivo,
    ...(params.situacion !== undefined ? { situacion: params.situacion } : {}),
    securityCode,
  });

  return { consecutive, numeroConsecutivo, clave, securityCode };
}
