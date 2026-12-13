/**
 * Client for Hacienda's public CAByS catalog API.
 *
 * **This is not on the issuance path and must never be.** The ingested snapshot
 * is the authority for deriving tax; this client exists only so the drift
 * detector can notice when Hacienda's live data has moved away from it. Calling
 * it while issuing would reintroduce exactly the third-party dependency the
 * snapshot model removes.
 *
 * The endpoint returns two different envelopes: `?codigo=` yields a bare JSON
 * array, `?q=` yields a wrapped object. Only the point lookup is implemented --
 * search is served locally from the snapshot.
 *
 * **The null-vs-throw contract, and why it is load-bearing.** `lookup` resolves
 * to `null` ONLY for a definitive "this code does not exist upstream" answer --
 * a 200 with a bare empty array, or a 404. Every other failure (a 5xx, any
 * other non-2xx status, a non-JSON body, or a body that does not match the
 * documented shape) REJECTS instead. This mirrors `registry-client.ts`'s
 * `RegistryHttpClient.lookup` contract exactly, and for the same reason: the
 * drift detector turns a `null` into the affirmative finding
 * `code_absent_upstream`, which an operator will act on. Turning a WAF
 * challenge page, a timeout, or a mid-sweep rate limit into that same
 * affirmative finding would fabricate evidence of drift that was actually just
 * "we could not ask Hacienda this time" -- so anything short of a confirmed
 * answer must throw and let the caller abort the sweep, exactly as a timeout
 * already does via {@link CabysHttpTimeoutError}.
 *
 * **A 400 is not a per-code answer.** Diagnosed live on 2026-09-30 (Sentry
 * TIMBRE-CORE-2): every real code tried, and every unknown or malformed one,
 * came back 200 -- an unknown code is `[]`, never 400. The only 400 observed
 * was Akamai's edge rejecting a request with no usable `codigo`/`q`, a static
 * body served without Hacienda's `x-origin-app` header. Hacienda documents 400
 * as "missing or invalid parameters" and answers rate limits with 429. So a
 * 400 for a well-formed code says nothing about that code, and it throws like
 * any other failure. What the error does carry is the code, the status and
 * whether Hacienda's origin or the edge in front of it answered, so the next
 * one in Sentry diagnoses itself instead of needing a live reproduction.
 */

import { startAbortTimer } from "../lib/abort-timer";

const CODE_PATTERN = /^\d{13}$/;

export class CabysHttpTimeoutError extends Error {
  readonly code = "CABYS_HTTP_TIMEOUT";
  constructor(timeoutMs: number) {
    super(`CAByS catalog lookup timed out after ${timeoutMs}ms`);
    this.name = "CabysHttpTimeoutError";
  }
}

/**
 * Who produced a response: Hacienda's application, or the Akamai edge in
 * front of it. Only the origin sets `x-origin-app`; an edge rejection (a
 * malformed request, a blocked client) arrives without it.
 */
export type CabysResponder = "origin" | "edge";

export interface CabysResponseDetails {
  /** The CAByS code that was looked up. A public catalog key, not personal data. */
  cabysCode: string;
  status: number;
  servedBy: CabysResponder;
}

/**
 * A transport-level or shape failure other than a timeout: a 5xx, another
 * non-2xx status, a non-JSON body, or a 200 body that does not match the
 * documented contract. Kept distinct from {@link CabysHttpTimeoutError} --
 * a timeout and a bad response are different diagnoses -- but both are
 * "we don't know", never "Hacienda said no".
 *
 * The details are repeated in the message because the error reporter sends
 * the message, not arbitrary fields on the error.
 */
export class CabysHttpResponseError extends Error {
  readonly code = "CABYS_HTTP_RESPONSE_INVALID";
  readonly cabysCode: string;
  readonly status: number;
  readonly servedBy: CabysResponder;
  constructor(reason: string, details: CabysResponseDetails) {
    super(
      `${reason} (code ${details.cabysCode}, HTTP ${details.status}, served by ${details.servedBy})`,
    );
    this.name = "CabysHttpResponseError";
    this.cabysCode = details.cabysCode;
    this.status = details.status;
    this.servedBy = details.servedBy;
  }
}

export interface CabysHttpLookupResult {
  code: string;
  description: string;
  /** Percentage as a decimal string, e.g. "13.00". */
  rate: string;
}

export interface CabysHttpClient {
  /**
   * Resolves to `null` ONLY for a definitive "this code does not exist"
   * answer from Hacienda -- a 200 with a bare empty array, or a 404. Every
   * other failure REJECTS; see the module docstring for why the distinction
   * is load-bearing. A caller must never treat a rejection as evidence the
   * code is gone.
   */
  lookup(code: string): Promise<CabysHttpLookupResult | null>;
}

/**
 * Injected transport, mirroring `RegistryFetch` in `registry-client.ts`. A
 * narrow custom type rather than `typeof fetch` -- Bun's global `fetch` type
 * carries a static `preconnect` method that a plain function value (as every
 * test fake here is) does not have, so a bare function literal is not
 * structurally assignable to `typeof fetch`. Only the call shape this module
 * actually uses is required.
 */
export type CabysFetch = (
  input: string,
  init?: { signal?: AbortSignal },
) => Promise<Response>;

export interface HaciendaCabysHttpClientOptions {
  baseUrl: string;
  timeoutMs: number;
  fetch?: CabysFetch;
}

interface RawCabysEntry {
  codigo?: unknown;
  descripcion?: unknown;
  impuesto?: unknown;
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
      reject(new CabysHttpTimeoutError(timeoutMs));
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

export function createHaciendaCabysHttpClient(
  options: HaciendaCabysHttpClientOptions,
): CabysHttpClient {
  const fetchImpl: CabysFetch =
    options.fetch ?? ((input, init) => fetch(input, init));

  return {
    async lookup(code) {
      // Guard before the request: a malformed code is a caller bug, and
      // sending it upstream would only produce a slower null.
      if (!CODE_PATTERN.test(code)) return null;

      // The signal tears the request itself down at the deadline; the race
      // below listens to that same signal, as a backstop for transports that
      // ignore it, so the caller is never answered without the abort.
      const timer = startAbortTimer(options.timeoutMs);
      let response: Response;
      try {
        response = await withTimeout(
          fetchImpl(`${options.baseUrl}?codigo=${code}`, {
            signal: timer.signal,
          }),
          timer.signal,
          options.timeoutMs,
        );
      } catch (error) {
        if (timer.timedOut) throw new CabysHttpTimeoutError(options.timeoutMs);
        throw error;
      } finally {
        timer.clear();
      }
      const details: CabysResponseDetails = {
        cabysCode: code,
        status: response.status,
        servedBy: response.headers.has("x-origin-app") ? "origin" : "edge",
      };
      if (!response.ok) {
        // 404 is Hacienda's definitive "no such code". Everything else --
        // 5xx, 429, a 400 from the edge (see the module docstring), a WAF
        // challenge -- is a transport failure, not an answer, and must throw.
        if (response.status === 404) return null;
        throw new CabysHttpResponseError(
          `CAByS catalog lookup failed with HTTP ${response.status}`,
          details,
        );
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        // Never echo the body, and never attach it as `cause` either: an
        // error page served with a 200 status could contain anything, and
        // some JSON parsers' SyntaxError messages quote a snippet of the
        // offending text -- so a `cause` here could leak exactly what this
        // is meant to guard against, even though the outer message never
        // does. Mirrors registry-client.ts's bare `catch` for the same
        // reason.
        throw new CabysHttpResponseError(
          "CAByS catalog lookup returned a non-JSON body for a 200 response",
          details,
        );
      }

      if (!Array.isArray(body)) {
        throw new CabysHttpResponseError(
          "CAByS catalog lookup response does not match the documented contract: expected a JSON array",
          details,
        );
      }
      // A bare empty array is the documented "no such code" shape -- the one
      // 200 response that IS a definitive answer.
      if (body.length === 0) return null;

      const entry = body[0] as RawCabysEntry;
      if (
        typeof entry.codigo !== "string" ||
        typeof entry.descripcion !== "string" ||
        typeof entry.impuesto !== "number" ||
        !Number.isFinite(entry.impuesto)
      ) {
        throw new CabysHttpResponseError(
          "CAByS catalog lookup response entry does not match the documented contract",
          details,
        );
      }

      return {
        code: entry.codigo,
        description: entry.descripcion,
        rate: entry.impuesto.toFixed(2),
      };
    },
  };
}
