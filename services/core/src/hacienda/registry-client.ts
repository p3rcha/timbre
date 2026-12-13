import { createHash } from "node:crypto";
import { startAbortTimer } from "../lib/abort-timer";

/**
 * Cached lookups against Hacienda's live taxpayer registry.
 *
 * IMPORTANT -- what this module deliberately does NOT do: it does not assume
 * or hardcode Hacienda's taxpayer-registry lookup endpoint. Unlike the FE v4.4
 * XSDs and reception API (vendored and hash-verified -- see
 * `docs/fiscal/hacienda-v4.4-source-manifest.md`), we have no vendored source
 * for the registry-lookup API's URL, request shape, or response fields. Every
 * network detail is pushed behind the injected {@link RegistryHttpClient}
 * interface below so this module (and its tests) never depends on a guessed
 * contract. A concrete, production `RegistryHttpClient` must be supplied by
 * the caller once that contract is confirmed against Hacienda's official
 * registry API documentation.
 */

/** What the registry told us about one identification, decoupled from HTTP wire details. */
export interface RegistryHttpLookupResult {
  /** True when Hacienda considers this taxpayer active/in good standing. */
  active: boolean;
}

export interface RegistryHttpClient {
  /**
   * Look up a single identification number.
   *
   * Resolves to `null` when the registry has no record at all for this
   * identification (a definitive "not found"). Resolves to a result object
   * when a record was found. Must REJECT (throw) on any transport-level
   * failure (network error, non-2xx/404 status, malformed body, etc.) -- the
   * caller treats a rejection as a transient "unknown" outcome, never as a
   * hard "invalid" result.
   */
  lookup(
    identification: string,
    init?: { signal?: AbortSignal },
  ): Promise<RegistryHttpLookupResult | null>;
}

/** Minimal subset of the ioredis client this module needs -- keeps the DI boundary narrow and fake-able. */
export interface RegistryCacheClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "EX", seconds: number): Promise<unknown>;
}

export type RegistryCheckStatus = "valid" | "invalid" | "unknown";
export type RegistryCheckSource = "cache" | "registry";

export interface RegistryCheckResult {
  status: RegistryCheckStatus;
  source: RegistryCheckSource;
  checkedAt: string;
}

export interface RegistryClientOptions {
  /**
   * TTL for a confirmed-active receiver. Default 24h: a taxpayer confirmed
   * active today is very unlikely to change status within the same day, so a
   * fairly long positive cache is safe and saves a registry round trip on
   * every document.
   */
  positiveTtlSeconds?: number;
  /**
   * TTL for a confirmed-inactive/not-found receiver. Default 1h: a receiver
   * who does not exist today might legitimately register tomorrow (or even
   * later today), so negative results are cached for a much shorter window
   * than positive ones -- caching "not found" for as long as "found" would
   * risk blocking a newly-registered taxpayer long after they became valid.
   */
  negativeTtlSeconds?: number;
  /**
   * Upper bound on the injected HTTP client call. Default 5s: long enough for
   * a real external registry call, short enough that a single receiver
   * validation never stalls document issuance for an unreasonable time. A
   * timeout is a transient failure (source "registry", status "unknown"), not
   * evidence the receiver is invalid.
   */
  timeoutMs?: number;
}

const DEFAULT_POSITIVE_TTL_SECONDS = 86_400;
const DEFAULT_NEGATIVE_TTL_SECONDS = 3_600;
const DEFAULT_TIMEOUT_MS = 5_000;

const CACHE_KEY_PREFIX = "hacienda:registry:v1:";
const CACHE_VALUE_VALID = "1";
const CACHE_VALUE_INVALID = "0";

/** Timeout marker so callers can tell a timeout apart from other lookup failures if they ever need to (currently both map to "unknown"). */
export class RegistryTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Hacienda registry lookup timed out after ${timeoutMs}ms`);
    this.name = "RegistryTimeoutError";
  }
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
      reject(new RegistryTimeoutError(timeoutMs));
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
 * A stable, non-reversible cache-key/log-correlation token for an
 * identification number. Using a hash (rather than the raw value) for the
 * Redis key and for any diagnostic logging means a Redis `KEYS`/`MONITOR`
 * inspection or a log line never directly exposes a taxpayer identification.
 */
function fingerprint(identification: string): string {
  return createHash("sha256").update(identification).digest("hex");
}

/**
 * Redacted failure log: only the error's name and a short, non-reversible
 * fingerprint of the identification are recorded -- never the raw
 * identification number, and never the registry response body (which we
 * don't even parse on failure, since `RegistryHttpClient.lookup` rejects
 * before this module sees any body). Mirrors the `errorName`-only logging
 * convention already used in `worker.ts` / `server.ts`.
 */
function logRegistryLookupFailure(identification: string, error: unknown): void {
  console.error("Hacienda registry lookup failed", {
    errorName: error instanceof Error ? error.name : "UnknownError",
    identificationFingerprint: fingerprint(identification).slice(0, 16),
  });
}

export interface RegistryClient {
  lookup(identification: string): Promise<RegistryCheckResult>;
}

export function createRegistryClient(
  httpClient: RegistryHttpClient,
  cache: RegistryCacheClient,
  options: RegistryClientOptions = {},
): RegistryClient {
  const positiveTtlSeconds =
    options.positiveTtlSeconds ?? DEFAULT_POSITIVE_TTL_SECONDS;
  const negativeTtlSeconds =
    options.negativeTtlSeconds ?? DEFAULT_NEGATIVE_TTL_SECONDS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function lookup(identification: string): Promise<RegistryCheckResult> {
    const cacheKey = CACHE_KEY_PREFIX + fingerprint(identification);

    const cached = await cache.get(cacheKey).catch(() => null);
    if (cached === CACHE_VALUE_VALID || cached === CACHE_VALUE_INVALID) {
      return {
        status: cached === CACHE_VALUE_VALID ? "valid" : "invalid",
        source: "cache",
        checkedAt: new Date().toISOString(),
      };
    }

    let lookupResult: RegistryHttpLookupResult | null;
    // The signal tears the request itself down at the deadline; the race
    // below listens to that same signal, as a backstop for transports that
    // ignore it, so the caller is never answered without the abort.
    const timer = startAbortTimer(timeoutMs);
    try {
      lookupResult = await withTimeout(
        httpClient.lookup(identification, { signal: timer.signal }),
        timer.signal,
        timeoutMs,
      );
    } catch (error) {
      // Transient failure (timeout, network error, non-2xx, ...): never
      // cached, and never reported as "invalid" -- we simply don't know.
      logRegistryLookupFailure(identification, error);
      return {
        status: "unknown",
        source: "registry",
        checkedAt: new Date().toISOString(),
      };
    } finally {
      timer.clear();
    }

    const checkedAt = new Date().toISOString();

    if (lookupResult === null) {
      await cache
        .set(cacheKey, CACHE_VALUE_INVALID, "EX", negativeTtlSeconds)
        .catch(() => undefined);
      return { status: "invalid", source: "registry", checkedAt };
    }

    const status: RegistryCheckStatus = lookupResult.active
      ? "valid"
      : "invalid";
    const ttlSeconds = lookupResult.active
      ? positiveTtlSeconds
      : negativeTtlSeconds;
    await cache
      .set(
        cacheKey,
        status === "valid" ? CACHE_VALUE_VALID : CACHE_VALUE_INVALID,
        "EX",
        ttlSeconds,
      )
      .catch(() => undefined);

    return { status, source: "registry", checkedAt };
  }

  return { lookup };
}

/**
 * Placeholder `RegistryHttpClient` used until a verified implementation is
 * wired in (see `config.ts`'s `HACIENDA_REGISTRY_BASE_URL` and the note in
 * `server.ts`). It never fabricates a result -- every call rejects, which
 * `createRegistryClient` turns into a safe, non-cached "unknown" outcome.
 */
export class NotImplementedRegistryHttpClient implements RegistryHttpClient {
  lookup(): Promise<RegistryHttpLookupResult | null> {
    return Promise.reject(
      new Error(
        "Hacienda registry HTTP client is not yet implemented -- the taxpayer-registry lookup API's endpoint/response contract has not been confirmed against Hacienda's official documentation. Supply a verified RegistryHttpClient before relying on this in production.",
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// The real client
// ---------------------------------------------------------------------------

/** Minimal response shape this module needs; a real `fetch` `Response` satisfies it. */
export interface RegistryHttpResponse {
  status: number;
  text(): Promise<string>;
}

/** Injected transport, mirroring the other Hacienda clients' DI convention. */
export type RegistryFetch = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<RegistryHttpResponse>;

export interface HaciendaRegistryHttpClientOptions {
  /** Endpoint base, e.g. `https://api.hacienda.go.cr/fe/ae` (see `config.ts`). */
  baseUrl: string;
  fetch?: RegistryFetch;
}

/** Hacienda reports registration state here; anything else means not registered. */
const REGISTERED_STATE = "inscrito";

/**
 * Hacienda's public taxpayer-registry lookup.
 *
 * `GET {baseUrl}?identificacion=…` needs no credentials. Its contract, mapped
 * against the live endpoint on 2026-07-25:
 *
 * - **200** — a taxpayer record: `nombre`, `tipoIdentificacion`, `regimen`,
 *   `situacion` and `actividades`. `situacion.estado` carries the registration
 *   state (`"Inscrito"` when registered).
 * - **404** — `{"code":404,"status":"Information no available on this system…"}`.
 *   A definitive "no such taxpayer".
 * - **400** — `{"code":400,"status":"Bad request"}` for a malformed
 *   identification. Hacienda did not evaluate it, so we do NOT know whether the
 *   taxpayer exists.
 *
 * The distinction that matters: only a 404 may resolve to `null`. Everything
 * else throws, because `createRegistryClient` caches `null` as `invalid` (which
 * would block a real customer's invoices) while a rejection degrades to a
 * non-cached `unknown`. Being `moroso` or `omiso` does not make a receiver
 * invalid — that is a matter between the taxpayer and Hacienda, not a reason for
 * us to refuse to invoice them.
 *
 * Errors carry the HTTP status only. The identification never reaches an error
 * message, matching the fingerprint-only logging this module already uses.
 */
export function createHaciendaRegistryHttpClient(
  options: HaciendaRegistryHttpClientOptions,
): RegistryHttpClient {
  const doFetch: RegistryFetch =
    options.fetch ?? ((url, init) => fetch(url, init));

  return {
    async lookup(
      identification: string,
      init?: { signal?: AbortSignal },
    ): Promise<RegistryHttpLookupResult | null> {
      const separator = options.baseUrl.includes("?") ? "&" : "?";
      const url = `${options.baseUrl}${separator}identificacion=${encodeURIComponent(identification)}`;

      const response = await doFetch(url, {
        headers: { Accept: "application/json" },
        ...(init?.signal ? { signal: init.signal } : {}),
      });

      if (response.status === 404) {
        return null;
      }
      if (response.status !== 200) {
        throw new Error(
          `Hacienda registry lookup failed with HTTP ${response.status}`,
        );
      }

      const raw = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        // Never echo the body: it is Hacienda's, and on an error path it may
        // quote the request.
        throw new Error(
          "Hacienda registry returned a non-JSON body for a 200 response",
        );
      }

      const estado = (body as { situacion?: { estado?: unknown } })?.situacion
        ?.estado;
      if (typeof estado !== "string") {
        throw new Error(
          "Hacienda registry response does not match the documented contract: situacion.estado is missing",
        );
      }

      return { active: estado.trim().toLowerCase() === REGISTERED_STATE };
    },
  };
}
