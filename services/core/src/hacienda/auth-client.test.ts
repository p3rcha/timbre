import { describe, expect, test } from "bun:test";
import {
  HaciendaAuthError,
  HaciendaAuthTimeoutError,
  createHaciendaAuthClient,
  type HaciendaFetch,
  type HaciendaHttpResponse,
} from "./auth-client";
import type { HaciendaAuthEndpoint, HaciendaEnvironment } from "./config";

const SANDBOX_ENDPOINT: HaciendaAuthEndpoint = {
  tokenUrl: "https://fake-idp.test/auth/realms/rut-stag/protocol/openid-connect/token",
  clientId: "api-stag",
};

const PRODUCTION_ENDPOINT: HaciendaAuthEndpoint = {
  tokenUrl: "https://fake-idp.test/auth/realms/rut/protocol/openid-connect/token",
  clientId: "api-prod",
};

const ENDPOINTS: Record<HaciendaEnvironment, HaciendaAuthEndpoint> = {
  sandbox: SANDBOX_ENDPOINT,
  production: PRODUCTION_ENDPOINT,
};

interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

interface FakeResponse {
  status: number;
  body: string;
}

function tokenResponse(
  overrides: Partial<{
    access_token: string;
    token_type: string;
    expires_in: number;
    refresh_token: string;
    refresh_expires_in: number;
  }> = {},
): string {
  return JSON.stringify({
    access_token: "access-token-1",
    token_type: "Bearer",
    expires_in: 300,
    refresh_token: "refresh-token-1",
    refresh_expires_in: 1_800,
    ...overrides,
  });
}

function createFakeFetch(
  handler: (request: RecordedRequest, callIndex: number) => FakeResponse,
): { fetch: HaciendaFetch; calls: RecordedRequest[] } {
  const calls: RecordedRequest[] = [];
  const fetchImpl: HaciendaFetch = async (url, init) => {
    const record: RecordedRequest = { url, headers: init.headers, body: init.body };
    const index = calls.length;
    calls.push(record);
    const result = handler(record, index);
    const response: HaciendaHttpResponse = {
      status: result.status,
      text: async () => result.body,
    };
    return response;
  };
  return { fetch: fetchImpl, calls };
}

function createClock(startIso: string) {
  let current = new Date(startIso);
  return {
    clock: () => current,
    advanceSeconds(seconds: number) {
      current = new Date(current.getTime() + seconds * 1_000);
    },
  };
}

describe("createHaciendaAuthClient", () => {
  describe("issuer credentials per sandbox/production environment", () => {
    test("sends the exact issuer username/password supplied for the sandbox environment", async () => {
      const { fetch, calls } = createFakeFetch(() => ({
        status: 200,
        body: tokenResponse(),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch });

      await client.getAccessToken("sandbox", {
        username: "cpj-3101123456",
        password: "sandbox-secret-1",
      });

      expect(calls).toHaveLength(1);
      const body = new URLSearchParams(calls[0]?.body ?? "");
      expect(body.get("username")).toBe("cpj-3101123456");
      expect(body.get("password")).toBe("sandbox-secret-1");
      expect(calls[0]?.url).toBe(SANDBOX_ENDPOINT.tokenUrl);
    });

    test("sends the exact issuer username/password supplied for the production environment", async () => {
      const { fetch, calls } = createFakeFetch(() => ({
        status: 200,
        body: tokenResponse(),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch });

      await client.getAccessToken("production", {
        username: "cpj-3101999999",
        password: "production-secret-1",
      });

      expect(calls).toHaveLength(1);
      const body = new URLSearchParams(calls[0]?.body ?? "");
      expect(body.get("username")).toBe("cpj-3101999999");
      expect(body.get("password")).toBe("production-secret-1");
      expect(calls[0]?.url).toBe(PRODUCTION_ENDPOINT.tokenUrl);
    });

    test("caches tokens separately per environment for the same username", async () => {
      const { fetch, calls } = createFakeFetch((_request, callIndex) => ({
        status: 200,
        body: tokenResponse({ access_token: `access-${callIndex}` }),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch });
      const credentials = { username: "same-user", password: "same-password" };

      const sandboxToken = await client.getAccessToken("sandbox", credentials);
      const productionToken = await client.getAccessToken("production", credentials);

      expect(calls).toHaveLength(2);
      expect(sandboxToken).not.toBe(productionToken);
      expect(calls[0]?.url).toBe(SANDBOX_ENDPOINT.tokenUrl);
      expect(calls[1]?.url).toBe(PRODUCTION_ENDPOINT.tokenUrl);
    });

    test("caches tokens separately per username within the same environment", async () => {
      const { fetch, calls } = createFakeFetch((_request, callIndex) => ({
        status: 200,
        body: tokenResponse({ access_token: `access-${callIndex}` }),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch });

      await client.getAccessToken("sandbox", { username: "issuer-a", password: "pw-a" });
      await client.getAccessToken("sandbox", { username: "issuer-b", password: "pw-b" });
      // Repeat issuer-a: should be served from cache, no third network call.
      await client.getAccessToken("sandbox", { username: "issuer-a", password: "pw-a" });

      expect(calls).toHaveLength(2);
    });
  });

  describe("current Hacienda client ids", () => {
    test("uses the sandbox client id from the resolved endpoint", async () => {
      const { fetch, calls } = createFakeFetch(() => ({
        status: 200,
        body: tokenResponse(),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch });

      await client.getAccessToken("sandbox", { username: "u", password: "p" });

      const body = new URLSearchParams(calls[0]?.body ?? "");
      expect(body.get("client_id")).toBe("api-stag");
    });

    test("uses the production client id from the resolved endpoint", async () => {
      const { fetch, calls } = createFakeFetch(() => ({
        status: 200,
        body: tokenResponse(),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch });

      await client.getAccessToken("production", { username: "u", password: "p" });

      const body = new URLSearchParams(calls[0]?.body ?? "");
      expect(body.get("client_id")).toBe("api-prod");
    });
  });

  describe("form encoding", () => {
    test("posts application/x-www-form-urlencoded with the password grant fields", async () => {
      const { fetch, calls } = createFakeFetch(() => ({
        status: 200,
        body: tokenResponse(),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch });

      await client.getAccessToken("sandbox", { username: "u", password: "p" });

      const request = calls[0];
      expect(request?.headers["content-type"]).toBe(
        "application/x-www-form-urlencoded",
      );
      const body = new URLSearchParams(request?.body ?? "");
      expect(body.get("grant_type")).toBe("password");
      expect(body.get("client_id")).toBe("api-stag");
      expect(body.get("client_secret")).toBe("");
      expect(body.get("username")).toBe("u");
      expect(body.get("password")).toBe("p");
    });

    test("percent-encodes special characters in the username/password correctly", async () => {
      const { fetch, calls } = createFakeFetch(() => ({
        status: 200,
        body: tokenResponse(),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch });

      await client.getAccessToken("sandbox", {
        username: "user+name@example.test",
        password: "p@ss w/ord=&stuff",
      });

      const body = new URLSearchParams(calls[0]?.body ?? "");
      expect(body.get("username")).toBe("user+name@example.test");
      expect(body.get("password")).toBe("p@ss w/ord=&stuff");
    });

    test("posts the refresh_token grant fields when refreshing", async () => {
      const clock = createClock("2026-01-01T00:00:00.000Z");
      const { fetch, calls } = createFakeFetch((_request, callIndex) => ({
        status: 200,
        body:
          callIndex === 0
            ? tokenResponse({ expires_in: 60, refresh_expires_in: 1_800 })
            : tokenResponse({ access_token: "access-token-2" }),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, {
        fetch,
        clock: clock.clock,
        earlyRefreshSeconds: 30,
      });

      await client.getAccessToken("sandbox", { username: "u", password: "p" });
      clock.advanceSeconds(45); // past accessExpiresAt(60) - earlyRefresh(30) = 30s
      await client.getAccessToken("sandbox", { username: "u", password: "p" });

      expect(calls).toHaveLength(2);
      const refreshBody = new URLSearchParams(calls[1]?.body ?? "");
      expect(refreshBody.get("grant_type")).toBe("refresh_token");
      expect(refreshBody.get("refresh_token")).toBe("refresh-token-1");
      expect(refreshBody.get("client_id")).toBe("api-stag");
      expect(refreshBody.get("client_secret")).toBe("");
    });
  });

  describe("post-2025 scope rule", () => {
    test("never includes a scope field on the password grant request", async () => {
      const { fetch, calls } = createFakeFetch(() => ({
        status: 200,
        body: tokenResponse(),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch });

      await client.getAccessToken("sandbox", { username: "u", password: "p" });

      const rawBody = calls[0]?.body ?? "";
      expect(rawBody).not.toContain("scope=");
      const body = new URLSearchParams(rawBody);
      expect(body.has("scope")).toBe(false);
    });

    test("never includes a scope field on the refresh_token grant request", async () => {
      const clock = createClock("2026-01-01T00:00:00.000Z");
      const { fetch, calls } = createFakeFetch((_request, callIndex) => ({
        status: 200,
        body:
          callIndex === 0
            ? tokenResponse({ expires_in: 60, refresh_expires_in: 1_800 })
            : tokenResponse({ access_token: "access-token-2" }),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, {
        fetch,
        clock: clock.clock,
        earlyRefreshSeconds: 30,
      });

      await client.getAccessToken("sandbox", { username: "u", password: "p" });
      clock.advanceSeconds(45);
      await client.getAccessToken("sandbox", { username: "u", password: "p" });

      const rawBody = calls[1]?.body ?? "";
      expect(rawBody).not.toContain("scope=");
      const body = new URLSearchParams(rawBody);
      expect(body.has("scope")).toBe(false);
    });
  });

  describe("access/refresh expiry and early refresh", () => {
    test("serves the cached access token without a network call while it is fresh", async () => {
      const clock = createClock("2026-01-01T00:00:00.000Z");
      const { fetch, calls } = createFakeFetch(() => ({
        status: 200,
        body: tokenResponse({ expires_in: 300, refresh_expires_in: 1_800 }),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, {
        fetch,
        clock: clock.clock,
        earlyRefreshSeconds: 30,
      });

      await client.getAccessToken("sandbox", { username: "u", password: "p" });
      clock.advanceSeconds(100); // well within the 300s expiry minus 30s buffer
      const token = await client.getAccessToken("sandbox", { username: "u", password: "p" });

      expect(calls).toHaveLength(1);
      expect(token).toBe("access-token-1");
    });

    test("proactively refreshes before the access token actually expires (early refresh window)", async () => {
      const clock = createClock("2026-01-01T00:00:00.000Z");
      const { fetch, calls } = createFakeFetch((_request, callIndex) => ({
        status: 200,
        body:
          callIndex === 0
            ? tokenResponse({ expires_in: 60, refresh_expires_in: 1_800 })
            : tokenResponse({ access_token: "access-token-refreshed" }),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, {
        fetch,
        clock: clock.clock,
        earlyRefreshSeconds: 30,
      });

      await client.getAccessToken("sandbox", { username: "u", password: "p" });
      clock.advanceSeconds(35); // 35 > 60 - 30, so it must refresh, even though 35 < 60
      const token = await client.getAccessToken("sandbox", { username: "u", password: "p" });

      expect(calls).toHaveLength(2);
      const secondBody = new URLSearchParams(calls[1]?.body ?? "");
      expect(secondBody.get("grant_type")).toBe("refresh_token");
      expect(token).toBe("access-token-refreshed");
    });

    test("falls back to a full password grant once the refresh token itself has expired", async () => {
      const clock = createClock("2026-01-01T00:00:00.000Z");
      const { fetch, calls } = createFakeFetch((_request, callIndex) => ({
        status: 200,
        body:
          callIndex === 0
            ? tokenResponse({ expires_in: 60, refresh_expires_in: 90 })
            : tokenResponse({ access_token: "access-token-fresh-login" }),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, {
        fetch,
        clock: clock.clock,
        earlyRefreshSeconds: 30,
      });

      await client.getAccessToken("sandbox", { username: "u", password: "p" });
      clock.advanceSeconds(120); // past both accessExpiresAt and refreshExpiresAt buffers
      const token = await client.getAccessToken("sandbox", { username: "u", password: "p" });

      expect(calls).toHaveLength(2);
      const secondBody = new URLSearchParams(calls[1]?.body ?? "");
      expect(secondBody.get("grant_type")).toBe("password");
      expect(token).toBe("access-token-fresh-login");
    });

    test("falls back to a password grant when the refresh request itself is rejected", async () => {
      const clock = createClock("2026-01-01T00:00:00.000Z");
      const { fetch, calls } = createFakeFetch((_request, callIndex) => {
        if (callIndex === 0) {
          return { status: 200, body: tokenResponse({ expires_in: 60, refresh_expires_in: 1_800 }) };
        }
        if (callIndex === 1) {
          return { status: 400, body: JSON.stringify({ error: "invalid_grant" }) };
        }
        return { status: 200, body: tokenResponse({ access_token: "access-after-fallback" }) };
      });
      const client = createHaciendaAuthClient(ENDPOINTS, {
        fetch, clock: clock.clock, earlyRefreshSeconds: 30,
      });

      await client.getAccessToken("sandbox", { username: "u", password: "p" });
      clock.advanceSeconds(35); // refresh token still "fresh" by bookkeeping
      const token = await client.getAccessToken("sandbox", { username: "u", password: "p" });

      expect(calls).toHaveLength(3);
      expect(new URLSearchParams(calls[1]?.body ?? "").get("grant_type")).toBe("refresh_token");
      expect(new URLSearchParams(calls[2]?.body ?? "").get("grant_type")).toBe("password");
      expect(token).toBe("access-after-fallback");
    });
  });

  describe("single-flight refresh", () => {
    test("de-duplicates concurrent calls for the same issuer/environment into one network call", async () => {
      let callCount = 0;
      const fetchImpl: HaciendaFetch = async () => {
        callCount += 1;
        return {
          status: 200,
          text: async () => tokenResponse(),
        };
      };
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch: fetchImpl });

      const [tokenA, tokenB] = await Promise.all([
        client.getAccessToken("sandbox", { username: "u", password: "p" }),
        client.getAccessToken("sandbox", { username: "u", password: "p" }),
      ]);

      expect(callCount).toBe(1);
      expect(tokenA).toBe(tokenB);
    });

    test("issues a fresh network call once the in-flight refresh has settled", async () => {
      const { fetch, calls } = createFakeFetch((_request, callIndex) => ({
        status: 200,
        body: tokenResponse({ access_token: `access-${callIndex}` }),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch });

      await Promise.all([
        client.getAccessToken("sandbox", { username: "u", password: "p" }),
        client.getAccessToken("sandbox", { username: "u", password: "p" }),
      ]);
      // Cached now -- this third call should be served from cache, not the network.
      await client.getAccessToken("sandbox", { username: "u", password: "p" });

      expect(calls).toHaveLength(1);
    });
  });

  describe("401 recovery", () => {
    test("invalidate() forces a fresh authentication on the next getAccessToken call", async () => {
      const { fetch, calls } = createFakeFetch((_request, callIndex) => ({
        status: 200,
        body: tokenResponse({ access_token: `access-${callIndex}` }),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch });

      const firstToken = await client.getAccessToken("sandbox", {
        username: "u",
        password: "p",
      });

      // Caller's submission call got HTTP 401 from Hacienda despite this
      // cached, apparently-fresh token (e.g. server-side revocation).
      client.invalidate("sandbox", "u");

      const secondToken = await client.getAccessToken("sandbox", {
        username: "u",
        password: "p",
      });

      expect(calls).toHaveLength(2);
      expect(firstToken).not.toBe(secondToken);
      const secondBody = new URLSearchParams(calls[1]?.body ?? "");
      expect(secondBody.get("grant_type")).toBe("password");
    });

    test("invalidate() on an unknown issuer/environment is a harmless no-op", () => {
      const client = createHaciendaAuthClient(ENDPOINTS, {
        fetch: createFakeFetch(() => ({ status: 200, body: tokenResponse() })).fetch,
      });

      expect(() => client.invalidate("production", "never-authenticated")).not.toThrow();
    });
  });

  describe("secret redaction", () => {
    test("never exposes the raw password in a thrown error, even if Hacienda's error response echoes it", async () => {
      const password = "super-secret-password-xyz";
      const { fetch } = createFakeFetch(() => ({
        status: 400,
        body: JSON.stringify({
          error: "invalid_grant",
          error_description: `Invalid user credentials for password ${password}`,
        }),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch });

      let caught: unknown;
      try {
        await client.getAccessToken("sandbox", { username: "u", password });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(HaciendaAuthError);
      const message = (caught as HaciendaAuthError).message;
      expect(message).not.toContain(password);
      expect(message).toContain("invalid_grant");
      expect((caught as HaciendaAuthError).status).toBe(400);
      expect((caught as HaciendaAuthError).haciendaErrorCode).toBe("invalid_grant");
    });

    test("never exposes the raw username in a thrown error", async () => {
      const username = "very-identifiable-username-123";
      const { fetch } = createFakeFetch(() => ({
        status: 401,
        body: JSON.stringify({
          error: "unauthorized",
          error_description: `User ${username} is disabled`,
        }),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch });

      let caught: unknown;
      try {
        await client.getAccessToken("sandbox", { username, password: "irrelevant" });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(HaciendaAuthError);
      expect((caught as HaciendaAuthError).message).not.toContain(username);
    });

    test("redacts secrets from a lower-level transport failure's message", async () => {
      const password = "transport-secret-abc";
      const fetchImpl: HaciendaFetch = async () => {
        throw new Error(`network failure while sending password=${password}`);
      };
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch: fetchImpl });

      let caught: unknown;
      try {
        await client.getAccessToken("sandbox", { username: "u", password });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(HaciendaAuthError);
      expect((caught as HaciendaAuthError).message).not.toContain(password);
    });
  });

  describe("failure handling", () => {
    test("throws a HaciendaAuthError with status/code when the IdP rejects the request", async () => {
      const { fetch } = createFakeFetch(() => ({
        status: 401,
        body: JSON.stringify({ error: "invalid_grant", error_description: "bad login" }),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch });

      await expect(
        client.getAccessToken("sandbox", { username: "u", password: "wrong" }),
      ).rejects.toThrow(HaciendaAuthError);
    });

    test("throws when the token response is missing required fields", async () => {
      const { fetch } = createFakeFetch(() => ({
        status: 200,
        body: JSON.stringify({ access_token: "only-this-field" }),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch });

      await expect(
        client.getAccessToken("sandbox", { username: "u", password: "p" }),
      ).rejects.toThrow(HaciendaAuthError);
    });
  });

  describe("the request deadline", () => {
    /**
     * A transport that never answers, exactly like an IdP that accepts the
     * connection and then goes quiet. Without a deadline this hangs the
     * caller forever; the fake resolves only if the request is aborted, so
     * the test also proves the abort signal is actually passed through
     * rather than the promise merely being abandoned.
     */
    function aHangingFetch(): { fetch: HaciendaFetch; aborted: () => boolean } {
      let sawAbort = false;
      const fetchImpl: HaciendaFetch = (_url, init) =>
        new Promise<HaciendaHttpResponse>(() => {
          init.signal?.addEventListener("abort", () => {
            sawAbort = true;
          });
        });
      return { fetch: fetchImpl, aborted: () => sawAbort };
    }

    test("a token request that never answers rejects at the deadline", async () => {
      const { fetch } = aHangingFetch();
      const client = createHaciendaAuthClient(ENDPOINTS, {
        fetch,
        timeoutMs: 20,
      });

      await expect(
        client.getAccessToken("sandbox", { username: "u", password: "p" }),
      ).rejects.toThrow(HaciendaAuthTimeoutError);
    });

    test("the deadline carries no status, so it can never read as a rejection", async () => {
      const { fetch } = aHangingFetch();
      const client = createHaciendaAuthClient(ENDPOINTS, {
        fetch,
        timeoutMs: 20,
      });

      const error = await client
        .getAccessToken("sandbox", { username: "u", password: "p" })
        .then(
          () => null,
          (thrown: unknown) => thrown,
        );

      // `issuers/service.ts` reads an absent status as "unreachable". A
      // status here would let a slow IdP be recorded as a rejection of
      // credentials it never actually judged.
      expect(error).toBeInstanceOf(HaciendaAuthError);
      expect((error as HaciendaAuthError).status).toBeUndefined();
      expect((error as HaciendaAuthError).haciendaErrorCode).toBeUndefined();
    });

    test("the deadline tears the request down instead of abandoning it", async () => {
      const { fetch, aborted } = aHangingFetch();
      const client = createHaciendaAuthClient(ENDPOINTS, {
        fetch,
        timeoutMs: 20,
      });

      await client
        .getAccessToken("sandbox", { username: "u", password: "p" })
        .catch(() => undefined);

      // Racing a timer alone would leave the connection, its TLS session and
      // its unread body alive until Hacienda eventually answered.
      expect(aborted()).toBe(true);
    });

    test("a response that arrives inside the deadline is not disturbed", async () => {
      const { fetch } = createFakeFetch(() => ({
        status: 200,
        body: tokenResponse({ access_token: "prompt-token" }),
      }));
      const client = createHaciendaAuthClient(ENDPOINTS, {
        fetch,
        timeoutMs: 20,
      });

      expect(
        await client.getAccessToken("sandbox", { username: "u", password: "p" }),
      ).toBe("prompt-token");
    });
  });

  describe("invalidate and the in-flight request", () => {
    test("a request already in flight is not handed to the next caller", async () => {
      const bodies: string[] = [];
      let release: (() => void) | undefined;
      const fetchImpl: HaciendaFetch = async (_url, init) => {
        bodies.push(init.body);
        // The first call parks here until the test releases it, so the
        // second call arrives while it is genuinely still in flight.
        if (bodies.length === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return {
          status: 200,
          text: async () => tokenResponse({ access_token: `t-${bodies.length}` }),
        };
      };
      const client = createHaciendaAuthClient(ENDPOINTS, { fetch: fetchImpl });

      const first = client.getAccessToken("sandbox", {
        username: "u",
        password: "the-old-password",
      });
      // Yield so the first request has actually reached the transport.
      await Promise.resolve();

      client.invalidate("sandbox", "u");

      const second = client.getAccessToken("sandbox", {
        username: "u",
        password: "the-new-password",
      });
      release?.();
      await Promise.all([first, second]);

      // Without clearing `inflight`, the second caller joins the first's
      // promise: one request, and the new password is verified with a token
      // minted for the old one. That failure direction is a stale
      // "accepted", which is the one verdict the preflight must never give.
      expect(bodies).toHaveLength(2);
      expect(
        new URLSearchParams(bodies[1] as string).get("password"),
      ).toBe("the-new-password");
    });
  });

  describe("the deadline is one budget, not one per await", () => {
    test("a transport that ignores the signal and then stalls on the body is still answered at the deadline", async () => {
      const TIMEOUT_MS = 250;
      // Deliberately ignores `init.signal`: this is the only case where the
      // race, rather than the abort, decides. The response arrives having
      // spent most of the budget, then the body never arrives at all.
      const fetchImpl: HaciendaFetch = async () => {
        await new Promise((resolve) => setTimeout(resolve, TIMEOUT_MS * 0.8));
        return {
          status: 200,
          text: () => new Promise<string>(() => {}),
        };
      };
      const client = createHaciendaAuthClient(ENDPOINTS, {
        fetch: fetchImpl,
        timeoutMs: TIMEOUT_MS,
      });

      const startedAt = Date.now();
      await expect(
        client.getAccessToken("sandbox", { username: "u", password: "p" }),
      ).rejects.toThrow(HaciendaAuthTimeoutError);
      const elapsed = Date.now() - startedAt;

      // Sharing one deadline answers at ~250ms. Giving each await its own
      // fresh `timeoutMs` would answer at ~450ms (0.8x on the response, then
      // a full 1x on the body), so the bound below sits between the two with
      // room for a loaded machine on either side.
      expect(elapsed).toBeLessThan(TIMEOUT_MS * 1.5);
    });
  });
});
