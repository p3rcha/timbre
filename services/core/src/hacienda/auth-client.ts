import { z } from "zod";
import { startAbortTimer } from "../lib/abort-timer";
import type { HaciendaAuthEndpoint, HaciendaEnvironment } from "./config";

/**
 * Authenticates against Hacienda's Keycloak-based identity provider
 * (resource-owner-password-credentials grant) and caches the resulting
 * access/refresh tokens per issuer/environment.
 *
 * Deliberately NOT in scope here (later tasks):
 * - Wiring to stored issuer credentials (`issuer_environment_credentials` in
 *   `db/schema.ts`) -- callers pass a plaintext {@link HaciendaCredentials}
 *   directly for now.
 * - Actual document submission/polling against Hacienda's reception API
 *   (see `reception-client.ts`). This module only produces bearer access tokens.
 *
 * Verified facts baked in here (Hacienda IdP guide -- hash-matched to its
 * manifest pin on 2026-08-22 -- plus the 21 June 2025 operational notice
 * "Cambio en la validacion del parametro scope"; confirmed by the project
 * owner, not yet vendored in `docs/fiscal/`):
 * - grant_type=password for the initial request, grant_type=refresh_token to
 *   refresh, both against the same per-environment token endpoint, both
 *   carrying client_id (the guide's own refresh example includes it).
 * - client_secret is always sent as an empty form field (the guide: libraries
 *   that require it should send it blank).
 * - As of the 2025-06-21 notice, Hacienda REJECTS a request that includes a
 *   `scope` field set to an empty string. The notice's own correct forms are
 *   "omit `scope` entirely" or "send it non-empty". This client implements
 *   the simplest correct form: `scope` is never sent at all.
 * - The 2026-08-22 audit found no further drift between this client and the
 *   guide (endpoint shape, form encoding, response fields).
 */

/** Credentials for one issuer's Hacienda environment (never persisted here). */
export interface HaciendaCredentials {
  username: string;
  password: string;
}

/** Minimal HTTP response shape this module needs -- a real `fetch` `Response` satisfies this. */
export interface HaciendaHttpResponse {
  status: number;
  text(): Promise<string>;
}

/**
 * Injected HTTP transport, mirroring the `RegistryHttpClient` DI convention in
 * `hacienda/registry-client.ts`. The default implementation delegates to the
 * global `fetch`; tests inject a fake to inspect the exact outgoing request.
 */
export type HaciendaFetch = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    /**
     * Aborted when the request passes its deadline. Passing it on to the real
     * `fetch` is what makes the timeout tear the connection down instead of
     * merely abandoning a promise -- see `lib/abort-timer.ts`.
     */
    signal?: AbortSignal;
  },
) => Promise<HaciendaHttpResponse>;

const defaultFetch: HaciendaFetch = (url, init) => fetch(url, init);

/**
 * How long one token request may take before it is torn down.
 *
 * Five seconds, matching `registry-client.ts` and `exoneration-client.ts`:
 * this request now sits inside a credential save that a person is watching,
 * and Hacienda's IdP is not reliable enough to be given an open-ended hold on
 * a browser. A healthy token grant answers well inside a second, so five
 * leaves generous room for a slow-but-working IdP while keeping the worst
 * case short enough that the save still feels like a save. A deadline says
 * nothing about whether the credentials are valid, so it surfaces as a
 * status-less {@link HaciendaAuthTimeoutError} and is classified as
 * "unreachable" by the preflight (`issuers/service.ts`).
 */
const DEFAULT_TIMEOUT_MS = 5_000;

/** Thrown for any failure obtaining/refreshing a Hacienda access token. Never carries raw credential values (see `redactSecrets`). */
export class HaciendaAuthError extends Error {
  readonly status: number | undefined;
  readonly haciendaErrorCode: string | undefined;

  constructor(
    message: string,
    options?: {
      status?: number;
      haciendaErrorCode?: string | undefined;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "HaciendaAuthError";
    this.status = options?.status;
    this.haciendaErrorCode = options?.haciendaErrorCode;
  }
}

/**
 * A token request that passed its deadline. Deliberately status-less: a
 * timeout is a fact about the attempt, never about the credentials, and the
 * preflight's classifier reads the absent status as "unreachable" precisely
 * so a slow IdP can never be recorded as a rejection.
 */
export class HaciendaAuthTimeoutError extends HaciendaAuthError {
  constructor(timeoutMs: number) {
    super(`Hacienda token request timed out after ${timeoutMs}ms`);
    this.name = "HaciendaAuthTimeoutError";
  }
}

/**
 * Reject when `signal` aborts even if the transport ignores it. The signal is
 * the real teardown; this race is the backstop that guarantees the caller is
 * answered, which is what bounds the save the person is waiting on.
 *
 * The race listens to the SAME signal the transport was given rather than
 * running a timer of its own. Two timers for one deadline can fire in either
 * order: when the race's fired first, the caller was rejected, the `finally`
 * cleared the abort timer before it ran, and the request was abandoned with
 * its connection still open -- exactly what the signal exists to prevent. With
 * one timer, answering the caller and tearing the request down are the same
 * event, and by the time any listener runs the signal is already aborted.
 *
 * It also keeps the budget single: a token request awaits twice -- the
 * response, then its body -- and both awaits race the one signal, so a
 * transport that ignores it and then stalls on `text()` is still answered at
 * `timeoutMs`, not at 2x the configured bound.
 */
function withTimeout<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(new HaciendaAuthTimeoutError(timeoutMs));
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

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().min(1),
  expires_in: z.number().nonnegative(),
  refresh_token: z.string().min(1),
  refresh_expires_in: z.number().nonnegative(),
});

interface CachedToken {
  accessToken: string;
  tokenType: string;
  accessExpiresAt: Date;
  refreshToken: string;
  refreshExpiresAt: Date;
}

/**
 * Replace every occurrence of any (non-empty) secret value with a redaction
 * marker. Applied to response bodies / error text before they are ever
 * embedded in a thrown `HaciendaAuthError` or logged, so a pathological IdP
 * error response that echoes back the request (or a lower-level transport
 * error whose message happens to include it) can never leak a credential.
 */
function redactSecrets(text: string, secrets: readonly string[]): string {
  return secrets.reduce((redacted, secret) => {
    if (secret.length === 0) {
      return redacted;
    }
    return redacted.split(secret).join("[REDACTED]");
  }, text);
}

function buildTokenRequestBody(
  endpoint: HaciendaAuthEndpoint,
  fields: Record<string, string>,
): URLSearchParams {
  const body = new URLSearchParams();
  body.set("grant_type", fields.grant_type ?? "");
  body.set("client_id", endpoint.clientId);
  // Public client: client_secret is always sent as an empty field.
  body.set("client_secret", "");
  for (const [key, value] of Object.entries(fields)) {
    if (key === "grant_type") continue;
    body.set(key, value);
  }
  // Deliberately never call body.set("scope", ...) -- see the module-level
  // comment on the post-2025 scope rule. Omission, not an empty value.
  return body;
}

/**
 * One token request, bounded by `timeoutMs` in total.
 *
 * The deadline covers the body read as well as the connection: an IdP that
 * accepts the connection and then never finishes answering would otherwise
 * hold the caller open just as effectively as one that never accepts it. It
 * is one abort timer shared by both awaits, so the worst case is `timeoutMs`,
 * not `timeoutMs` per await.
 *
 * The bound is per REQUEST, not per {@link HaciendaAuthClient.getAccessToken}:
 * a cached refresh token that is still unexpired but no longer accepted makes
 * `obtainToken` spend a refresh grant and then fall back to a password grant,
 * so that call's worst case is `2 * timeoutMs`. The credential preflight in
 * `issuers/service.ts` never sees it -- it calls `invalidate` first, which
 * empties the cache and leaves exactly one grant to make -- but nothing in
 * this module enforces that, and any caller reasoning about how long
 * `getAccessToken` may hold them must budget for both.
 */
async function performTokenRequest(
  endpoint: HaciendaAuthEndpoint,
  body: URLSearchParams,
  fetchImpl: HaciendaFetch,
  clock: () => Date,
  secrets: readonly string[],
  timeoutMs: number,
): Promise<CachedToken> {
  let response: HaciendaHttpResponse;
  let rawBody: string;
  // One timer, shared by both awaits below: the connection and the body read
  // spend the SAME budget, and the deadline that answers the caller is the
  // one that aborts the request.
  const timer = startAbortTimer(timeoutMs);
  try {
    response = await withTimeout(
      fetchImpl(endpoint.tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: timer.signal,
      }),
      timer.signal,
      timeoutMs,
    );
    rawBody = await withTimeout(response.text(), timer.signal, timeoutMs);
  } catch (error) {
    // A transport that honours the signal rejects with its own abort error;
    // normalise that to the same status-less timeout the race produces, so
    // the deadline has exactly one shape for the classifier to read.
    if (error instanceof HaciendaAuthTimeoutError) {
      throw error;
    }
    if (timer.timedOut) {
      throw new HaciendaAuthTimeoutError(timeoutMs);
    }
    const rawMessage = error instanceof Error ? error.message : "unknown transport error";
    throw new HaciendaAuthError(
      `Hacienda token request failed: ${redactSecrets(rawMessage, secrets)}`,
      { cause: error },
    );
  } finally {
    timer.clear();
  }

  if (response.status < 200 || response.status >= 300) {
    let haciendaErrorCode: string | undefined;
    try {
      const parsed = JSON.parse(rawBody) as { error?: unknown };
      if (typeof parsed.error === "string") {
        haciendaErrorCode = parsed.error;
      }
    } catch {
      // Non-JSON error body -- fall through with no error code.
    }

    throw new HaciendaAuthError(
      `Hacienda token request failed with status ${response.status}` +
        (haciendaErrorCode ? ` (${haciendaErrorCode})` : "") +
        `: ${redactSecrets(rawBody, secrets)}`,
      { status: response.status, haciendaErrorCode },
    );
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch {
    throw new HaciendaAuthError("Hacienda token response was not valid JSON");
  }

  const parseResult = tokenResponseSchema.safeParse(parsedBody);
  if (!parseResult.success) {
    throw new HaciendaAuthError(
      "Hacienda token response is missing required fields",
    );
  }

  const data = parseResult.data;
  const now = clock();
  return {
    accessToken: data.access_token,
    tokenType: data.token_type,
    accessExpiresAt: new Date(now.getTime() + data.expires_in * 1000),
    refreshToken: data.refresh_token,
    refreshExpiresAt: new Date(now.getTime() + data.refresh_expires_in * 1000),
  };
}

function requestPasswordGrant(
  endpoint: HaciendaAuthEndpoint,
  credentials: HaciendaCredentials,
  fetchImpl: HaciendaFetch,
  clock: () => Date,
  timeoutMs: number,
): Promise<CachedToken> {
  const body = buildTokenRequestBody(endpoint, {
    grant_type: "password",
    username: credentials.username,
    password: credentials.password,
  });
  return performTokenRequest(
    endpoint,
    body,
    fetchImpl,
    clock,
    [credentials.username, credentials.password],
    timeoutMs,
  );
}

function requestRefreshGrant(
  endpoint: HaciendaAuthEndpoint,
  refreshToken: string,
  fetchImpl: HaciendaFetch,
  clock: () => Date,
  additionalSecrets: readonly string[],
  timeoutMs: number,
): Promise<CachedToken> {
  const body = buildTokenRequestBody(endpoint, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  return performTokenRequest(
    endpoint,
    body,
    fetchImpl,
    clock,
    [refreshToken, ...additionalSecrets],
    timeoutMs,
  );
}

export interface HaciendaAuthClientOptions {
  /** Injected HTTP transport; defaults to the global `fetch`. */
  fetch?: HaciendaFetch;
  /** Injected clock so expiry math is deterministic in tests; defaults to `() => new Date()`. */
  clock?: () => Date;
  /**
   * Treat a cached token as stale this many seconds before its real expiry,
   * so a token is never handed to a caller (or used for a refresh) moments
   * before Hacienda would reject it. Default 30s.
   */
  earlyRefreshSeconds?: number;
  /**
   * How long one token request may take before it is aborted and reported as
   * a timeout. Defaults to {@link DEFAULT_TIMEOUT_MS}; `server.ts` and
   * `worker.ts` pass `config.haciendaAuthTimeoutMs`. The default exists so a
   * construction site that forgets the option is still bounded -- an
   * unbounded token request inside a credential save is the failure this
   * guards.
   */
  timeoutMs?: number;
}

export interface HaciendaAuthClient {
  /**
   * Return a valid bearer access token for this issuer/environment,
   * reusing a cached token when it is still fresh, transparently refreshing
   * it when it is near expiry (or falling back to a full password grant when
   * the refresh token itself is no longer usable), and de-duplicating
   * concurrent requests for the same issuer/environment into a single
   * network call.
   */
  getAccessToken(
    environment: HaciendaEnvironment,
    credentials: HaciendaCredentials,
  ): Promise<string>;

  /**
   * Drop any cached token for this issuer/environment, and any in-flight
   * request for it. Callers should invoke this after Hacienda's reception API
   * rejects a request with 401 despite a cached token appearing fresh (e.g.
   * server-side revocation, clock drift), and the credential preflight calls
   * it before every token request -- the next `getAccessToken` call then
   * re-authenticates from scratch rather than being answered by a token
   * minted for an earlier caller's password.
   */
  invalidate(environment: HaciendaEnvironment, username: string): void;
}

const DEFAULT_EARLY_REFRESH_SECONDS = 30;

export function createHaciendaAuthClient(
  endpoints: Record<HaciendaEnvironment, HaciendaAuthEndpoint>,
  options: HaciendaAuthClientOptions = {},
): HaciendaAuthClient {
  const fetchImpl = options.fetch ?? defaultFetch;
  const clock = options.clock ?? (() => new Date());
  const earlyRefreshMs =
    (options.earlyRefreshSeconds ?? DEFAULT_EARLY_REFRESH_SECONDS) * 1000;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const cache = new Map<string, CachedToken>();
  const inflight = new Map<string, Promise<CachedToken>>();

  function cacheKey(environment: HaciendaEnvironment, username: string): string {
    return `${environment}:${username}`;
  }

  function isFresh(expiresAt: Date): boolean {
    return clock().getTime() < expiresAt.getTime() - earlyRefreshMs;
  }

  function obtainToken(
    key: string,
    environment: HaciendaEnvironment,
    credentials: HaciendaCredentials,
  ): Promise<CachedToken> {
    const existing = inflight.get(key);
    if (existing) {
      return existing;
    }

    const endpoint = endpoints[environment];
    const cached = cache.get(key);

    const promise = (async () => {
      if (cached && isFresh(cached.refreshExpiresAt)) {
        try {
          const refreshed = await requestRefreshGrant(
            endpoint,
            cached.refreshToken,
            fetchImpl,
            clock,
            [credentials.username, credentials.password],
            timeoutMs,
          );
          cache.set(key, refreshed);
          return refreshed;
        } catch {
          // The refresh token was rejected despite our bookkeeping thinking
          // it was still valid (e.g. revoked server-side). Fall back to a
          // full password grant rather than surfacing this as a hard error.
        }
      }

      const fresh = await requestPasswordGrant(
        endpoint,
        credentials,
        fetchImpl,
        clock,
        timeoutMs,
      );
      cache.set(key, fresh);
      return fresh;
    })();

    inflight.set(key, promise);
    return promise.finally(() => {
      // Only retire OUR entry. `invalidate` can drop this key mid-flight and
      // a later caller can already have registered a fresh promise under it;
      // an unconditional delete here would evict that newer request's join
      // point and silently un-de-duplicate it.
      if (inflight.get(key) === promise) {
        inflight.delete(key);
      }
    });
  }

  async function getAccessToken(
    environment: HaciendaEnvironment,
    credentials: HaciendaCredentials,
  ): Promise<string> {
    const key = cacheKey(environment, credentials.username);
    const cached = cache.get(key);

    if (cached && isFresh(cached.accessExpiresAt)) {
      return cached.accessToken;
    }

    const token = await obtainToken(key, environment, credentials);
    return token.accessToken;
  }

  /**
   * Drop both the cached token AND any in-flight request for this
   * environment/username.
   *
   * The `inflight` entry matters as much as the cache: `obtainToken`
   * de-duplicates concurrent callers onto one promise, which was minted for
   * the FIRST caller's password. Two saves racing for the same username would
   * otherwise have the second answered by the first's token -- and the
   * dangerous direction is that a save of wrong credentials, joining a
   * successful one, reports "accepted". A stale acceptance is the single
   * verdict this feature must never produce, so `invalidate` clears the join
   * point too and the next caller starts its own request.
   */
  function invalidate(environment: HaciendaEnvironment, username: string): void {
    const key = cacheKey(environment, username);
    cache.delete(key);
    inflight.delete(key);
  }

  return { getAccessToken, invalidate };
}
