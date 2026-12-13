/**
 * Typed errors for Hacienda's reception (comprobantes electronicos) API.
 *
 * The whole point of this hierarchy is the distinction the state machine
 * depends on:
 *
 * - A **terminal fiscal rejection** ({@link HaciendaFiscalRejectionError}) is
 *   Hacienda's considered legal judgment on a validly-submitted document. It
 *   must NEVER enter automatic retry -- resubmitting the identical document
 *   would be rejected identically, and the document's fiscal fate is decided.
 * - A **validation error** ({@link HaciendaValidationError}, HTTP 400) means
 *   Hacienda never accepted the submission for processing at all (malformed
 *   JSON, bad clave format, ...). It is a bug in the caller's request
 *   construction, not a fiscal verdict -- and retrying the *identical* request
 *   would fail identically, so it is also non-retryable as-is.
 * - **Authentication** ({@link HaciendaAuthenticationError}, 401), **rate
 *   limiting** ({@link HaciendaRateLimitError}, 429) and **transport/server**
 *   failures ({@link HaciendaTransportError}, 5xx / network / timeout) are the
 *   bounded-retryable family: the caller may try again (after refreshing a
 *   token, after `Retry-After`, or after a backoff delay).
 * - A **protocol error** ({@link HaciendaProtocolError}) means Hacienda's
 *   response did not match the documented contract (unknown `ind-estado`,
 *   unparseable body, non-base64 `respuesta-xml`). It is deliberately
 *   non-retryable and loud rather than being guessed at.
 *
 * Every error carries only sanitized detail: response bodies pass through
 * {@link redactSecrets} before being embedded in a message, mirroring the
 * redaction discipline of `hacienda/auth-client.ts`'s `HaciendaAuthError`, so
 * a pathological Hacienda response that echoes the request (or a transport
 * exception whose message includes the URL/headers) can never leak a bearer
 * token into a log or an API response.
 */

/**
 * Replace every occurrence of any (non-empty) secret with a redaction marker.
 *
 * Deliberately duplicated from `auth-client.ts`'s private helper of the same
 * name rather than refactoring that module: the client is committed and
 * verified, and the two modules keep independent secret vocabularies
 * (credentials there, bearer tokens here).
 */
export function redactSecrets(
  text: string,
  secrets: readonly string[],
): string {
  return secrets.reduce((redacted, secret) => {
    if (secret.length === 0) {
      return redacted;
    }
    return redacted.split(secret).join("[REDACTED]");
  }, text);
}

/** Upper bound on how much of a Hacienda response body is kept on an error. */
const MAX_DETAIL_LENGTH = 1_000;

/** Trim a (already redacted) response body to a bounded, loggable size. */
export function truncateDetail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= MAX_DETAIL_LENGTH
    ? trimmed
    : `${trimmed.slice(0, MAX_DETAIL_LENGTH)}...[truncated]`;
}

export interface HaciendaReceptionErrorOptions {
  /** The 50-char clave the failed request concerned, when known. */
  clave?: string | undefined;
  /** HTTP status, when the failure was an HTTP response rather than a transport fault. */
  status?: number | undefined;
  /** Sanitized, truncated Hacienda response body (never contains a token). */
  detail?: string | undefined;
  cause?: unknown;
}

/**
 * Base class for every reception-API failure. Callers can branch on
 * `instanceof` for the specific kind, or on {@link retryable} for the coarse
 * "may a caller try this again?" decision.
 */
export abstract class HaciendaReceptionError extends Error {
  /**
   * Whether a caller (the bounded retry policy) may attempt the same
   * operation again. `false` means retrying is pointless or unsafe -- most
   * importantly for a fiscal rejection, which must never be auto-retried.
   */
  readonly retryable: boolean;
  readonly clave: string | undefined;
  readonly status: number | undefined;
  readonly detail: string | undefined;

  /**
   * True when this error leaves it UNKNOWN whether Hacienda received and is
   * processing the submission. A caller must query by key before ever POSTing
   * the same clave again. Set by the reception client on the ambiguity paths;
   * it is not readonly only because the flag becomes known one layer above
   * where the error is constructed (the recovery query decides it).
   */
  ambiguousSubmission = false;

  protected constructor(
    message: string,
    retryable: boolean,
    options: HaciendaReceptionErrorOptions = {},
  ) {
    super(
      message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "HaciendaReceptionError";
    this.retryable = retryable;
    this.clave = options.clave;
    this.status = options.status;
    this.detail = options.detail;
  }
}

/**
 * HTTP 400 -- Hacienda refused the request before assigning it any fiscal
 * `ind-estado`. NOT a fiscal rejection: the document was never processed.
 */
export class HaciendaValidationError extends HaciendaReceptionError {
  constructor(message: string, options: HaciendaReceptionErrorOptions = {}) {
    super(message, false, options);
    this.name = "HaciendaValidationError";
  }
}

/**
 * HTTP 401 -- the bearer token was rejected. The caller is expected to call
 * `HaciendaAuthClient.invalidate()` and retry with a fresh token;
 * this module never holds a reference to that client.
 */
export class HaciendaAuthenticationError extends HaciendaReceptionError {
  constructor(message: string, options: HaciendaReceptionErrorOptions = {}) {
    super(message, true, options);
    this.name = "HaciendaAuthenticationError";
  }
}

/** HTTP 429 -- retry no sooner than {@link retryAfterSeconds}, when Hacienda supplied one. */
export class HaciendaRateLimitError extends HaciendaReceptionError {
  /** Raw `Retry-After` header value, verbatim (may be an HTTP-date). */
  readonly retryAfter: string | undefined;
  /** Parsed delta-seconds form of `Retry-After`, when it was numeric. */
  readonly retryAfterSeconds: number | undefined;

  constructor(
    message: string,
    options: HaciendaReceptionErrorOptions & {
      retryAfter?: string | undefined;
    } = {},
  ) {
    super(message, true, options);
    this.name = "HaciendaRateLimitError";
    this.retryAfter = options.retryAfter;
    this.retryAfterSeconds = parseRetryAfterSeconds(options.retryAfter);
  }
}

/** Best-effort `Retry-After` parsing: delta-seconds only, never fails. */
function parseRetryAfterSeconds(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    // An HTTP-date form is valid per RFC 9110 but is not translated here --
    // the raw header is preserved on `retryAfter` for a caller that wants it.
    return undefined;
  }
  const seconds = Number.parseInt(trimmed, 10);
  return Number.isFinite(seconds) ? seconds : undefined;
}

/**
 * A 5xx response, a network-level failure, or a request timeout. Bounded
 * retryable. When raised from a submission, check {@link
 * HaciendaReceptionError.ambiguousSubmission}: `true` means the document's
 * receipt by Hacienda is unknown and a query by key MUST precede any re-POST.
 */
export class HaciendaTransportError extends HaciendaReceptionError {
  constructor(message: string, options: HaciendaReceptionErrorOptions = {}) {
    super(message, true, options);
    this.name = "HaciendaTransportError";
  }
}

/** Hacienda's response did not match the documented contract. Loud, not guessed at. */
export class HaciendaProtocolError extends HaciendaReceptionError {
  constructor(message: string, options: HaciendaReceptionErrorOptions = {}) {
    super(message, false, options);
    this.name = "HaciendaProtocolError";
  }
}

/**
 * `ind-estado: rechazado` -- Hacienda's terminal fiscal rejection of the
 * document. `retryable` is `false` and must stay that way: no downstream
 * component may ever put a rejected document back into automatic retry.
 * Carries the decoded `respuesta-xml` (Hacienda's own signed rejection
 * document) so the caller can persist it as the terminal artifact.
 */
export class HaciendaFiscalRejectionError extends HaciendaReceptionError {
  readonly state = "rechazado" as const;
  /** Decoded (raw, still-signed) bytes of Hacienda's response document. */
  readonly responseXml: Uint8Array | undefined;

  constructor(
    message: string,
    options: HaciendaReceptionErrorOptions & {
      responseXml?: Uint8Array | undefined;
    } = {},
  ) {
    super(message, false, options);
    this.name = "HaciendaFiscalRejectionError";
    this.responseXml = options.responseXml;
  }
}
