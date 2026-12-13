import { createHash } from "node:crypto";
import { startAbortTimer } from "../lib/abort-timer";

import {
  nombreInstitucionSchema,
  tipoExoneracionSchema,
  type NombreInstitucion,
  type TipoExoneracion,
} from "../fiscal/v4.4/codes";

/**
 * Client for Hacienda's public exoneration-authorization lookup,
 * `GET /fe/ex?autorizacion=AL-00000000-00` (that number is a synthetic probe,
 * not an observed authorization -- see the input guard below).
 *
 * **The null-vs-throw contract, and why it is load-bearing.** `lookup` resolves
 * to `null` ONLY for a definitive "Hacienda has no such authorization" -- an
 * HTTP 404, whose body shape is the one part of this endpoint that IS verified.
 * Every other outcome REJECTS: a 5xx, any other non-2xx, a non-JSON body, a
 * body that does not match the contract below, and a timeout. This mirrors
 * `registry-client.ts:26-34` and `cabys-client.ts`, and here the stakes are the
 * highest of the three. `null` means "this buyer holds no exoneration, charge
 * the full rate". If a Hacienda outage were reported as `null`, Timbre would
 * charge 13% IVA to buyers who are legally exempt, on real invoices, silently
 * and with no signal that anything went wrong. A rejection instead becomes
 * `exoneration_unavailable` and **refuses issuance**.
 * That availability cost is deliberate: deriving a wrong tax is worse than
 * declining to issue, and it is the reason results are cached aggressively.
 *
 * **The 200 shape below is PROVISIONAL.** `docs/fiscal/hacienda-public-apis.md`
 * records the 404 as verified against the live endpoint on 2026-07-28 and the
 * 200 as *not verified* -- no real authorization number was available. The field mapping here is the interface
 * this client needs, built from secondary descriptions of the endpoint, and it
 * is confirmed only when the gated `exoneration-live.test.ts` runs against a
 * real authorization. Until then, treat a shape-validation rejection from this
 * module as at least as likely to mean "our guess was wrong" as "Hacienda
 * broke", and fix the client, the unit-test fixture and the API doc together.
 *
 * The provisional mapping, wire field -> {@link ExonerationGrant} field:
 *
 * | Wire | Grant | Note |
 * | --- | --- | --- |
 * | (the requested number) | `authorizationNumber` | Not read from the body -- see below |
 * | `tipoDocumento` | `tipoDocumentoEX1` | Validated against `TipoExoneracion` |
 * | `nombreInstitucion` | `nombreInstitucion` | Validated against `NombreInstitucion` |
 * | `fechaEmision` | `fechaEmisionEX` | Passed through verbatim |
 * | `fechaRige` ?? `fechaEmision` | `validFrom` | Authorizations usually take effect on issue |
 * | `fechaVencimiento` | `validUntil` | Required |
 * | `porcentajeExoneracion` | `percentage` | Number on the wire, decimal string out |
 * | `cabys` | `coveredCabys` | Coverage is per-code; the caller checks membership |
 *
 * `authorizationNumber` is the *requested* number rather than whatever the body
 * echoes: the request is what Hacienda matched, and depending on an unverified
 * echo field for the value that ends up in the XML's `NumeroDocumento` would be
 * one guess too many.
 *
 * Codes and dates are validated; nothing else is interpreted. Whether an
 * authorization is in force at `fechaEmision`, and whether it covers a given
 * line's CAByS, are decisions for the derivation step -- validity is judged at
 * the document's `fechaEmision`, never at "now", so this module deliberately
 * has no clock.
 *
 * Secrecy: an authorization number is a piece of a customer's tax affairs. It
 * appears in exactly one place -- the outbound query string -- and never in a
 * log line, an error message, or a cache key (which is a SHA-256 fingerprint).
 */

/**
 * Sanity check for an authorization number, run before any request. It rejects
 * only what *cannot* be an authorization number; it does not claim to know what
 * one looks like.
 *
 * **What is evidence, and what is not.** The one hard constraint comes from
 * Hacienda's own XSD, transcribed in `docs/fiscal/fe-v4.4-conformance-matrix.md`
 * and enforced at `fiscal/v4.4/invoice-schema.ts`'s
 * `exoneracionSchema.numeroDocumento`: `xs:string`, `minLength=3`,
 * `maxLength=40`. That is the whole of what Hacienda has published about the
 * field this number ends up in. **No real authorization number has ever been
 * observed here.** `AL-00000000-00` -- in the module docstring above, in
 * `docs/fiscal/hacienda-public-apis.md`, in the unit fixtures -- is a
 * *synthetic* number invented as a known-bad probe to verify the 404 path. It
 * is not a sample of the numbering, and nothing confirms that real numbers carry
 * an `AL` prefix, an 8-then-2 digit grouping, or any hyphens at all.
 *
 * So this guard deliberately does NOT pin a shape. A guessed grouping would
 * reproduce, one level down, exactly the failure that not pinning the prefix
 * avoids: a legitimately exonerated buyer whose number is spelled some other
 * way would be refused *locally, before any request*, and Hacienda would never
 * get the chance to say yes. **Hacienda's 404 -- not this guard -- decides
 * whether a well-formed number exists**, which is the discipline the rest of
 * this module is already built on: one definitive negative, from the source.
 *
 * The envelope is therefore just:
 *
 * - length within the XSD's own `3..40`, measured after `.trim()` -- shorter or
 *   longer could not be written into `NumeroDocumento` even if Hacienda knew it;
 * - characters drawn from `A-Z`, `0-9` and `-`. This spans every form the
 *   repository has ever treated as an authorization number (`AB-123` and
 *   `EX-2026-000123` in the FE v4.4 schema tests, `AL-00000000-00` in the probe)
 *   while excluding whitespace, control characters and the query-string
 *   metacharacters `& = ? # %`, so a malformed value can never read as a second
 *   parameter to anyone inspecting the outbound URL. Note that
 *   `encodeURIComponent` in `request` is what actually makes injection
 *   impossible -- this charset is a sanity bound, not the defence.
 *
 * If a real number ever turns out to use a character outside that set, this is
 * the wrong list and it should be widened -- against the observation, not
 * against a guess.
 *
 * **The normalisation this guard measures is not local to the guard.** `lookup`
 * upper-cases the number before checking it, and that upper-cased form is what
 * `ExonerationGrant.authorizationNumber` carries, what `derive.ts` writes into
 * `Exoneracion/NumeroDocumento`, and therefore what is signed into the XML. If
 * a real authorization number ever turns out to be case-sensitive, Timbre is
 * altering it on the way into a fiscal document -- so that observation has to
 * change `lookup`, not only this list.
 */
const AUTHORIZATION_MIN_LENGTH = 3;
const AUTHORIZATION_MAX_LENGTH = 40;
const AUTHORIZATION_CHARSET = /^[A-Z0-9-]+$/;

function couldBeAuthorizationNumber(normalized: string): boolean {
  return (
    normalized.length >= AUTHORIZATION_MIN_LENGTH &&
    normalized.length <= AUTHORIZATION_MAX_LENGTH &&
    AUTHORIZATION_CHARSET.test(normalized)
  );
}

const CACHE_KEY_PREFIX = "hacienda:exoneration:v1:";
/**
 * A confirmed grant is stable for its whole validity window, and an exoneration
 * outage refuses issuance -- so this cache is what keeps a Hacienda blip from
 * becoming a customer outage. 24h, matching the registry client's positive TTL.
 */
const DEFAULT_POSITIVE_TTL_SECONDS = 86_400;
/**
 * A confirmed "no such authorization" is cached for far less: a buyer whose
 * authorization was issued this morning must not be told "not found" all day.
 */
const DEFAULT_NEGATIVE_TTL_SECONDS = 3_600;
const DEFAULT_TIMEOUT_MS = 5_000;

/** What one exoneration authorization grants, decoupled from HTTP wire details. */
export interface ExonerationGrant {
  /** The authorization number as requested, e.g. `AL-00000000-00`. */
  authorizationNumber: string;
  tipoDocumentoEX1: TipoExoneracion;
  nombreInstitucion: NombreInstitucion;
  /** When the authorization was issued, verbatim from Hacienda. */
  fechaEmisionEX: string;
  /** Start of the validity window; the emission date when no separate one is given. */
  validFrom: string;
  /** End of the validity window. */
  validUntil: string;
  /** Exonerated percentage as a decimal string, e.g. `"100.00"`. Never a number. */
  percentage: string;
  /**
   * The CAByS codes this authorization covers. Coverage is per-code -- an
   * authorization does not exonerate everything a buyer purchases -- so an
   * empty list means "covers nothing here", which the caller turns into
   * `exoneration_cabys_not_covered` (a refusal), never into a silent full-rate
   * line.
   */
  coveredCabys: readonly string[];
}

export interface ExonerationClient {
  /**
   * Resolves to `null` ONLY for a definitive 404 from Hacienda. Every other
   * failure -- 5xx, any other non-2xx, a non-JSON body, a shape mismatch, a
   * timeout -- REJECTS. A caller must never treat a rejection as evidence the
   * buyer holds no exoneration; see the module docstring.
   */
  lookup(authorizationNumber: string): Promise<ExonerationGrant | null>;
}

/** The lookup timed out. A transient unknown, never "no exoneration". */
export class ExonerationHttpTimeoutError extends Error {
  readonly code = "EXONERATION_HTTP_TIMEOUT";
  constructor(timeoutMs: number) {
    super(`Exoneration authorization lookup timed out after ${timeoutMs}ms`);
    this.name = "ExonerationHttpTimeoutError";
  }
}

/**
 * A transport-level or shape failure other than a timeout: a 5xx, another
 * non-2xx status, a non-JSON body, or a 200 body that does not match the
 * provisional contract. Distinct from {@link ExonerationHttpTimeoutError}
 * because a timeout and a bad response are different diagnoses, but both mean
 * "we don't know", never "Hacienda said no".
 */
export class ExonerationHttpResponseError extends Error {
  readonly code = "EXONERATION_HTTP_RESPONSE_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "ExonerationHttpResponseError";
  }
}

/**
 * The value could not be an authorization number at all -- it is empty, outside
 * the XSD's 3..40 characters, or contains a character no authorization number
 * can contain -- so no request was made. It does NOT mean "the number is
 * unfamiliar": an unfamiliar number is sent, and Hacienda answers.
 *
 * Deliberately NOT one of the two HTTP errors above, and deliberately not
 * `null`: this is a caller defect, deterministic, and pointless to retry --
 * whereas the HTTP errors are transient unknowns and `null` would quietly
 * downgrade a bug into "this buyer is not exonerated". Keeping it separate lets
 * the derivation step answer with a precise refusal instead of blaming Hacienda
 * for an outage that never happened.
 */
export class ExonerationAuthorizationFormatError extends Error {
  readonly code = "EXONERATION_AUTHORIZATION_MALFORMED";
  constructor() {
    // The offending value is NOT quoted: it is the customer's tax affairs even
    // when malformed. The message describes the envelope, not the value.
    super(
      "Exoneration authorization number cannot be one: it must be 3-40 characters of A-Z, 0-9 and '-'",
    );
    this.name = "ExonerationAuthorizationFormatError";
  }
}

/**
 * Injected transport, mirroring `RegistryFetch` in `registry-client.ts` and
 * `CabysFetch` in `cabys-client.ts`. A narrow custom type rather than
 * `typeof fetch` -- Bun's global `fetch` type carries a static `preconnect`
 * method that a plain function value (as every test fake here is) does not
 * have, so a bare function literal is not structurally assignable to it.
 */
export type ExonerationFetch = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>;

/** Minimal subset of the ioredis client this module needs, mirroring `RegistryCacheClient`. */
export interface ExonerationCacheClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "EX", seconds: number): Promise<unknown>;
}

export interface HaciendaExonerationClientOptions {
  /** Endpoint base, e.g. `https://api.hacienda.go.cr/fe/ex` (see `config.ts`). */
  baseUrl: string;
  timeoutMs?: number;
  fetch?: ExonerationFetch;
  /** Optional; without one every lookup goes to Hacienda. */
  cache?: ExonerationCacheClient;
  positiveTtlSeconds?: number;
  negativeTtlSeconds?: number;
}

/** Cache envelope. The version guards against a stale shape after a contract fix. */
interface CachedLookup {
  v: 1;
  grant: ExonerationGrant | null;
}

/**
 * Reject when `signal` aborts even if the transport ignores it. The signal is
 * the real teardown; this race is the backstop that guarantees the caller is
 * answered.
 *
 * The race listens to the SAME signal the transport was given rather than
 * running a timer of its own. Two timers for one deadline can fire in either
 * order: if the race's fired first, the caller was rejected, the `finally`
 * cleared the abort timer before it ran, and the request was abandoned with
 * its connection still open -- exactly what the signal exists to prevent. With
 * one timer, answering the caller and tearing the request down are the same
 * event, and by the time any listener runs the signal is already aborted.
 */
function withTimeout<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new ExonerationHttpTimeoutError(timeoutMs));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * A stable, non-reversible token for an authorization number, used for the
 * cache key and for log correlation, so neither a Redis `KEYS`/`MONITOR`
 * inspection nor a log line ever exposes the number itself. Same device as
 * `registry-client.ts`'s `fingerprint`.
 */
function fingerprint(authorizationNumber: string): string {
  return createHash("sha256").update(authorizationNumber).digest("hex");
}

/**
 * Redacted failure log: the error's name and a short fingerprint only. Never
 * the authorization number, never the response body -- an error page served
 * with any status could contain anything.
 */
function logExonerationLookupFailure(
  authorizationNumber: string,
  error: unknown,
): void {
  console.error("Hacienda exoneration lookup failed", {
    errorName: error instanceof Error ? error.name : "UnknownError",
    authorizationFingerprint: fingerprint(authorizationNumber).slice(0, 16),
  });
}

/**
 * Reads a Hacienda code that may arrive bare (`"05"`) or wrapped
 * (`{ codigo: "05", descripcion: … }`). Both forms are accepted because the
 * packaging is unverified while the code itself is what matters -- and the code
 * is still validated against the FE v4.4 enum by the caller, so tolerance here
 * never widens what counts as valid.
 */
function readCode(value: unknown): string | null {
  if (typeof value === "string") return value.trim();
  if (typeof value === "object" && value !== null) {
    const codigo = (value as { codigo?: unknown }).codigo;
    if (typeof codigo === "string") return codigo.trim();
    if (typeof codigo === "number" && Number.isInteger(codigo)) {
      return String(codigo).padStart(2, "0");
    }
  }
  return null;
}

/** A date is required to be a parseable string; it is passed through verbatim. */
function readDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || Number.isNaN(Date.parse(trimmed))) return null;
  return trimmed;
}

function shapeError(detail: string): ExonerationHttpResponseError {
  // Field names only -- the body is never echoed.
  return new ExonerationHttpResponseError(
    `Exoneration authorization response does not match the documented contract: ${detail}`,
  );
}

function parseGrant(
  authorizationNumber: string,
  body: unknown,
): ExonerationGrant {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw shapeError("expected a JSON object");
  }
  const raw = body as Record<string, unknown>;

  const tipoDocumento = tipoExoneracionSchema.safeParse(
    readCode(raw.tipoDocumento),
  );
  if (!tipoDocumento.success) throw shapeError("tipoDocumento is not a TipoExoneracion code");

  const institucion = nombreInstitucionSchema.safeParse(
    readCode(raw.nombreInstitucion),
  );
  if (!institucion.success) {
    throw shapeError("nombreInstitucion is not a NombreInstitucion code");
  }

  const fechaEmisionEX = readDate(raw.fechaEmision);
  if (fechaEmisionEX === null) throw shapeError("fechaEmision is missing or unparseable");

  const validUntil = readDate(raw.fechaVencimiento);
  if (validUntil === null) {
    throw shapeError("fechaVencimiento is missing or unparseable");
  }

  // An authorization with no separate start date is in force from issue.
  const validFrom =
    raw.fechaRige === undefined || raw.fechaRige === null
      ? fechaEmisionEX
      : readDate(raw.fechaRige);
  if (validFrom === null) throw shapeError("fechaRige is unparseable");

  const rawPercentage = raw.porcentajeExoneracion;
  const percentage =
    typeof rawPercentage === "number"
      ? rawPercentage
      : typeof rawPercentage === "string" && rawPercentage.trim() !== ""
        ? Number(rawPercentage)
        : Number.NaN;
  if (!Number.isFinite(percentage) || percentage <= 0 || percentage > 100) {
    // 0 or >100 is not a percentage we can act on; refusing beats emitting a
    // nonsense `montoExoneracion` onto a fiscal document.
    throw shapeError("porcentajeExoneracion is missing or out of range");
  }

  if (!Array.isArray(raw.cabys)) {
    throw shapeError("cabys is missing or not an array");
  }
  const coveredCabys = raw.cabys.map((entry) => {
    const code = readCode(entry);
    if (code === null || code.length === 0) {
      throw shapeError("a cabys entry is not a code");
    }
    return code;
  });

  return {
    authorizationNumber,
    tipoDocumentoEX1: tipoDocumento.data,
    nombreInstitucion: institucion.data,
    fechaEmisionEX,
    validFrom,
    validUntil,
    percentage: percentage.toFixed(2),
    coveredCabys,
  };
}

/**
 * Re-validates a cached entry before trusting it. A corrupted or stale-shaped
 * entry is treated as a miss, never as an answer -- the same discipline the
 * network path follows.
 */
function readCachedLookup(serialized: string): CachedLookup | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const envelope = parsed as { v?: unknown; grant?: unknown };
  if (envelope.v !== 1) return null;
  if (envelope.grant === null) return { v: 1, grant: null };
  if (typeof envelope.grant !== "object") return null;

  const grant = envelope.grant as Record<string, unknown>;
  const ok =
    typeof grant.authorizationNumber === "string" &&
    tipoExoneracionSchema.safeParse(grant.tipoDocumentoEX1).success &&
    nombreInstitucionSchema.safeParse(grant.nombreInstitucion).success &&
    typeof grant.fechaEmisionEX === "string" &&
    typeof grant.validFrom === "string" &&
    typeof grant.validUntil === "string" &&
    typeof grant.percentage === "string" &&
    Array.isArray(grant.coveredCabys) &&
    grant.coveredCabys.every((code) => typeof code === "string");
  return ok ? { v: 1, grant: grant as unknown as ExonerationGrant } : null;
}

export function createHaciendaExonerationClient(
  options: HaciendaExonerationClientOptions,
): ExonerationClient {
  const doFetch: ExonerationFetch =
    options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const positiveTtlSeconds =
    options.positiveTtlSeconds ?? DEFAULT_POSITIVE_TTL_SECONDS;
  const negativeTtlSeconds =
    options.negativeTtlSeconds ?? DEFAULT_NEGATIVE_TTL_SECONDS;
  const cache = options.cache;

  async function request(
    authorizationNumber: string,
  ): Promise<ExonerationGrant | null> {
    const separator = options.baseUrl.includes("?") ? "&" : "?";
    const url = `${options.baseUrl}${separator}autorizacion=${encodeURIComponent(authorizationNumber)}`;

    // The body read is inside the timeout too: a connection that opens and
    // then stalls mid-body is the same outage as one that never opens, and
    // either way an issuance request is waiting on it. The signal tears the
    // request itself down at the deadline; the race below listens to that
    // same signal, as a backstop for transports that ignore it, so the caller
    // is never answered without the abort.
    const timer = startAbortTimer(timeoutMs);
    const grant = await withTimeout(
      (async () => {
        const response = await doFetch(url, {
          headers: { Accept: "application/json" },
          signal: timer.signal,
        });

        if (!response.ok) {
          // 404 is Hacienda's verified "no such authorization" -- the ONLY
          // definitive negative. Everything else (5xx, 400, 429, a WAF
          // challenge) is a failure to ask, not an answer.
          if (response.status === 404) return null;
          throw new ExonerationHttpResponseError(
            `Exoneration authorization lookup failed with HTTP ${response.status}`,
          );
        }

        const text = await response.text();
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          // Neither the body nor the parser's error is attached: some
          // SyntaxError messages quote a snippet of the offending text, which
          // would leak exactly what the outer message is careful to omit.
          throw new ExonerationHttpResponseError(
            "Exoneration authorization lookup returned a non-JSON body for a 2xx response",
          );
        }

        return parseGrant(authorizationNumber, body);
      })(),
      timer.signal,
      timeoutMs,
    ).catch((error: unknown) => {
      if (timer.timedOut) throw new ExonerationHttpTimeoutError(timeoutMs);
      throw error;
    }).finally(() => {
      timer.clear();
    });

    return grant;
  }

  return {
    async lookup(authorizationNumber) {
      const normalized = authorizationNumber.trim().toUpperCase();
      if (!couldBeAuthorizationNumber(normalized)) {
        throw new ExonerationAuthorizationFormatError();
      }

      const cacheKey = CACHE_KEY_PREFIX + fingerprint(normalized);
      if (cache) {
        // A cache failure degrades to a live lookup; it never becomes an
        // answer of its own.
        const cached = await cache.get(cacheKey).catch(() => null);
        if (cached !== null) {
          const entry = readCachedLookup(cached);
          if (entry) return entry.grant;
        }
      }

      let grant: ExonerationGrant | null;
      try {
        grant = await request(normalized);
      } catch (error) {
        // Nothing is cached here, on purpose: caching a transient failure would
        // turn one bad minute into a whole TTL of refused issuance -- and, far
        // worse, any future attempt to "cache the failure as null" would charge
        // full IVA to exonerated buyers for that entire window.
        logExonerationLookupFailure(normalized, error);
        throw error;
      }

      if (cache) {
        const envelope: CachedLookup = { v: 1, grant };
        await cache
          .set(
            cacheKey,
            JSON.stringify(envelope),
            "EX",
            grant === null ? negativeTtlSeconds : positiveTtlSeconds,
          )
          .catch(() => undefined);
      }

      return grant;
    },
  };
}
