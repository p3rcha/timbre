import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createRedisConnection } from "../queue/client";
import {
  NotImplementedRegistryHttpClient,
  RegistryTimeoutError,
  createRegistryClient,
  type RegistryHttpClient,
  type RegistryHttpLookupResult,
} from "./registry-client";

/**
 * These tests exercise the cache against a REAL Redis instance (via the same
 * `createRedisConnection` used in production, see `queue/client.ts`) rather
 * than an in-memory fake -- TTL behavior is exactly the kind of thing an
 * in-memory stand-in tends to get subtly wrong, so real Redis is worth the
 * (still very fast) round trip. `REDIS_URL` is provided by the docker-compose
 * `api` service; it defaults to a local Redis for a bare `bun test` run.
 */
const redis = createRedisConnection(
  process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
  "gateway",
);

let identificationCounter = 0;
/** A fresh identification per test avoids cross-test cache collisions in the shared Redis instance. */
function freshIdentification(): string {
  identificationCounter += 1;
  return `test-receiver-${Date.now()}-${identificationCounter}`;
}

function fakeHttpClient(
  impl: (identification: string) => Promise<RegistryHttpLookupResult | null>,
): RegistryHttpClient {
  return { lookup: impl };
}

function neverResolves(): RegistryHttpClient {
  return { lookup: () => new Promise(() => {}) };
}

const originalConsoleError = console.error;
afterEach(() => {
  console.error = originalConsoleError;
});

afterAll(async () => {
  await redis.quit();
});

describe("createRegistryClient", () => {
  test("reports a fresh 'valid' result from the registry for an active taxpayer", async () => {
    const identification = freshIdentification();
    const client = createRegistryClient(
      fakeHttpClient(async () => ({ active: true })),
      redis,
    );

    const result = await client.lookup(identification);

    expect(result.status).toBe("valid");
    expect(result.source).toBe("registry");
    expect(() => new Date(result.checkedAt).toISOString()).not.toThrow();
  });

  test("reports a fresh 'invalid' result from the registry for an inactive taxpayer", async () => {
    const identification = freshIdentification();
    const client = createRegistryClient(
      fakeHttpClient(async () => ({ active: false })),
      redis,
    );

    const result = await client.lookup(identification);

    expect(result.status).toBe("invalid");
    expect(result.source).toBe("registry");
  });

  test("reports a fresh 'invalid' result when the registry has no record at all", async () => {
    const identification = freshIdentification();
    const client = createRegistryClient(
      fakeHttpClient(async () => null),
      redis,
    );

    const result = await client.lookup(identification);

    expect(result.status).toBe("invalid");
    expect(result.source).toBe("registry");
  });

  test("serves a positive result from cache on the second lookup without calling the registry again", async () => {
    const identification = freshIdentification();
    let calls = 0;
    const client = createRegistryClient(
      fakeHttpClient(async () => {
        calls += 1;
        return { active: true };
      }),
      redis,
    );

    const first = await client.lookup(identification);
    const second = await client.lookup(identification);

    expect(first.source).toBe("registry");
    expect(second.source).toBe("cache");
    expect(second.status).toBe("valid");
    expect(calls).toBe(1);
  });

  test("serves a negative result from cache on the second lookup without calling the registry again", async () => {
    const identification = freshIdentification();
    let calls = 0;
    const client = createRegistryClient(
      fakeHttpClient(async () => {
        calls += 1;
        return null;
      }),
      redis,
    );

    const first = await client.lookup(identification);
    const second = await client.lookup(identification);

    expect(first.source).toBe("registry");
    expect(second.source).toBe("cache");
    expect(second.status).toBe("invalid");
    expect(calls).toBe(1);
  });

  test("applies a longer TTL to a positive cache entry than to a negative one", async () => {
    const positiveIdentification = freshIdentification();
    const negativeIdentification = freshIdentification();
    const client = createRegistryClient(
      fakeHttpClient(async (identification) => ({
        active: identification === positiveIdentification,
      })),
      redis,
      { positiveTtlSeconds: 100, negativeTtlSeconds: 10 },
    );

    await client.lookup(positiveIdentification);
    await client.lookup(negativeIdentification);

    const positiveTtl = await redis.ttl(
      `hacienda:registry:v1:${await sha256Hex(positiveIdentification)}`,
    );
    const negativeTtl = await redis.ttl(
      `hacienda:registry:v1:${await sha256Hex(negativeIdentification)}`,
    );

    expect(positiveTtl).toBeGreaterThan(90);
    expect(positiveTtl).toBeLessThanOrEqual(100);
    expect(negativeTtl).toBeGreaterThan(0);
    expect(negativeTtl).toBeLessThanOrEqual(10);
    expect(positiveTtl).toBeGreaterThan(negativeTtl);
  });

  test("uses distinct default TTLs where the positive default outlives the negative default", async () => {
    const positiveIdentification = freshIdentification();
    const negativeIdentification = freshIdentification();
    const client = createRegistryClient(
      fakeHttpClient(async (identification) => ({
        active: identification === positiveIdentification,
      })),
      redis,
    );

    await client.lookup(positiveIdentification);
    await client.lookup(negativeIdentification);

    const positiveTtl = await redis.ttl(
      `hacienda:registry:v1:${await sha256Hex(positiveIdentification)}`,
    );
    const negativeTtl = await redis.ttl(
      `hacienda:registry:v1:${await sha256Hex(negativeIdentification)}`,
    );

    expect(positiveTtl).toBeGreaterThan(3_600);
    expect(negativeTtl).toBeLessThanOrEqual(3_600);
  });

  test("treats a slow registry call as a transient 'unknown' outcome, bounded by the configured timeout", async () => {
    console.error = () => {};
    const identification = freshIdentification();
    const client = createRegistryClient(neverResolves(), redis, {
      timeoutMs: 50,
    });

    const start = Date.now();
    const result = await client.lookup(identification);
    const elapsed = Date.now() - start;

    expect(result.status).toBe("unknown");
    expect(result.source).toBe("registry");
    expect(elapsed).toBeLessThan(1_000);
  });

  test("does not cache an 'unknown' (timed-out) outcome -- a later successful call still reaches the registry", async () => {
    console.error = () => {};
    const identification = freshIdentification();
    let secondCallHappened = false;
    const timeoutThenSuccess: RegistryHttpClient = {
      lookup: () => {
        if (!secondCallHappened) {
          secondCallHappened = true;
          return new Promise(() => {});
        }
        return Promise.resolve({ active: true });
      },
    };
    const client = createRegistryClient(timeoutThenSuccess, redis, {
      timeoutMs: 50,
    });

    const first = await client.lookup(identification);
    const second = await client.lookup(identification);

    expect(first.status).toBe("unknown");
    expect(second.status).toBe("valid");
    expect(second.source).toBe("registry");
  });

  test("treats a rejected (non-timeout) lookup the same way -- transient 'unknown', not 'invalid'", async () => {
    console.error = () => {};
    const identification = freshIdentification();
    const client = createRegistryClient(
      fakeHttpClient(async () => {
        throw new Error("ECONNRESET");
      }),
      redis,
    );

    const result = await client.lookup(identification);

    expect(result.status).toBe("unknown");
  });

  test("redacts the raw identification and any registry error detail from its failure log", async () => {
    const identification = "very-secret-identification-number-12345";
    const loggedCalls: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      loggedCalls.push(args);
    };

    const client = createRegistryClient(
      fakeHttpClient(async () => {
        throw new Error(
          `registry response body: {"identification":"${identification}","secret":"do-not-log"}`,
        );
      }),
      redis,
    );

    await client.lookup(identification);

    expect(loggedCalls.length).toBeGreaterThan(0);
    const serializedLog = JSON.stringify(loggedCalls);
    expect(serializedLog).not.toContain(identification);
    expect(serializedLog).not.toContain("do-not-log");
    expect(serializedLog).not.toContain("registry response body");
  });

  test("RegistryTimeoutError carries the configured timeout in its message", () => {
    const error = new RegistryTimeoutError(1_234);
    expect(error.name).toBe("RegistryTimeoutError");
    expect(error.message).toContain("1234");
  });

  test("the not-yet-implemented placeholder client always rejects rather than fabricating a result", async () => {
    await expect(new NotImplementedRegistryHttpClient().lookup()).rejects.toThrow();
  });

  test("composing the placeholder client with the cache degrades safely to 'unknown', never 'invalid'", async () => {
    console.error = () => {};
    const identification = freshIdentification();
    const client = createRegistryClient(
      new NotImplementedRegistryHttpClient(),
      redis,
    );

    const result = await client.lookup(identification);

    expect(result.status).toBe("unknown");
  });
});

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

describe("deadline aborts", () => {
  test("aborts the in-flight registry request when the deadline fires", async () => {
    let aborted = false;
    const httpClient: RegistryHttpClient = {
      lookup: (_identification, init) =>
        new Promise((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("The operation was aborted.", "AbortError"));
          });
        }),
    };
    const client = createRegistryClient(httpClient, redis, { timeoutMs: 25 });

    // A deadline is a transient failure: the outcome degrades to "unknown"
    // and is never cached as "invalid".
    const result = await client.lookup(freshIdentification());
    expect(result.status).toBe("unknown");
    // Asserted the moment the outcome arrives, with no grace period: the
    // caller must never be answered with the request still in flight.
    expect(aborted).toBe(true);
  });

  test("aborts the signal even when the transport ignores it, and logs a timeout", async () => {
    const loggedErrorNames: unknown[] = [];
    console.error = (_message: unknown, details?: { errorName?: unknown }) => {
      loggedErrorNames.push(details?.errorName);
    };
    let aborted = false;
    const httpClient: RegistryHttpClient = {
      lookup: (_identification, init) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise(() => {});
      },
    };
    const client = createRegistryClient(httpClient, redis, { timeoutMs: 25 });

    const result = await client.lookup(freshIdentification());
    expect(result.status).toBe("unknown");
    expect(aborted).toBe(true);
    expect(loggedErrorNames).toEqual(["RegistryTimeoutError"]);
  });
});
