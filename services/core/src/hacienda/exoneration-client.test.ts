import { describe, expect, test } from "bun:test";
import {
  createHaciendaExonerationClient,
  ExonerationAuthorizationFormatError,
  ExonerationHttpResponseError,
  ExonerationHttpTimeoutError,
  type ExonerationCacheClient,
  type ExonerationFetch,
} from "./exoneration-client";

const BASE_URL = "https://api.hacienda.go.cr/fe/ex";

/**
 * Both authorization numbers below are invented placeholders, spelled the way
 * the synthetic `AL-00000000-00` probe is spelled. No real authorization number
 * has been observed, so neither is a sample of Hacienda's numbering -- and a
 * real one is a piece of a customer's tax affairs that must never reach this
 * repository; the gated `exoneration-live.test.ts` reads one from the
 * environment instead.
 */
const AUTHORIZATION = "AL-12345678-90";
const UNKNOWN_AUTHORIZATION = "AL-00000000-00";

/**
 * The PROVISIONAL 200 body. Hacienda's `/fe/ex` success shape is NOT verified
 * (only its 404 is -- see `docs/fiscal/hacienda-public-apis.md`), so this
 * fixture is the contract this client was written against, not a transcript of
 * a real reply. When the live test finally runs against a real authorization,
 * whatever it observes wins: fix the client, this fixture and the API doc
 * together.
 */
const PROVISIONAL_200_BODY = {
  numeroDocumento: AUTHORIZATION,
  tipoDocumento: { codigo: "05", descripcion: "Autorizacion" },
  nombreInstitucion: { codigo: "02", descripcion: "Ministerio de Hacienda" },
  fechaEmision: "2026-01-15T00:00:00-06:00",
  fechaVencimiento: "2027-01-15T00:00:00-06:00",
  porcentajeExoneracion: 100,
  cabys: ["2312000000300", "8511000000000"],
};

function client(fetchImpl: ExonerationFetch, cache?: ExonerationCacheClient) {
  return createHaciendaExonerationClient({
    baseUrl: BASE_URL,
    timeoutMs: 1_000,
    fetch: fetchImpl,
    // Spread rather than `cache` -- under `exactOptionalPropertyTypes` an
    // explicit `undefined` is not the same as an absent optional property.
    ...(cache ? { cache } : {}),
  });
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Captures everything the client wrote to the console during `run`. */
async function captureConsole(run: () => Promise<unknown>): Promise<string> {
  const written: string[] = [];
  const record = (...args: unknown[]) => {
    written.push(args.map((arg) => JSON.stringify(arg) ?? String(arg)).join(" "));
  };
  const originalError = console.error;
  const originalWarn = console.warn;
  const originalLog = console.log;
  console.error = record;
  console.warn = record;
  console.log = record;
  try {
    await run().catch(() => undefined);
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
    console.log = originalLog;
  }
  return written.join("\n");
}

describe("createHaciendaExonerationClient", () => {
  test("parses the provisional 200 body into an ExonerationGrant", async () => {
    const grant = await client(async () =>
      jsonResponse(PROVISIONAL_200_BODY),
    ).lookup(AUTHORIZATION);

    expect(grant).toEqual({
      authorizationNumber: AUTHORIZATION,
      tipoDocumentoEX1: "05",
      nombreInstitucion: "02",
      fechaEmisionEX: "2026-01-15T00:00:00-06:00",
      validFrom: "2026-01-15T00:00:00-06:00",
      validUntil: "2027-01-15T00:00:00-06:00",
      percentage: "100.00",
      coveredCabys: ["2312000000300", "8511000000000"],
    });
  });

  test("reports the percentage as a decimal string, never a number", async () => {
    const grant = await client(async () =>
      jsonResponse({ ...PROVISIONAL_200_BODY, porcentajeExoneracion: 13.5 }),
    ).lookup(AUTHORIZATION);

    expect(grant?.percentage).toBe("13.50");
  });

  test("prefers an explicit fechaRige over the emission date for validFrom", async () => {
    const grant = await client(async () =>
      jsonResponse({
        ...PROVISIONAL_200_BODY,
        fechaRige: "2026-02-01T00:00:00-06:00",
      }),
    ).lookup(AUTHORIZATION);

    expect(grant?.validFrom).toBe("2026-02-01T00:00:00-06:00");
    expect(grant?.fechaEmisionEX).toBe("2026-01-15T00:00:00-06:00");
  });

  test("sends the authorization as ?autorizacion=", async () => {
    let requested = "";
    await client(async (url) => {
      requested = url;
      return jsonResponse(PROVISIONAL_200_BODY);
    }).lookup(AUTHORIZATION);

    expect(requested).toBe(`${BASE_URL}?autorizacion=${AUTHORIZATION}`);
  });

  // --- The null path: exactly one, and it is a 404 -------------------------

  test("returns null on a 404 -- Hacienda's definitive not-found", async () => {
    const grant = await client(async () =>
      jsonResponse(
        {
          code: 404,
          status:
            "Information no available on this system, please try again with new values",
        },
        404,
      ),
    ).lookup(UNKNOWN_AUTHORIZATION);

    expect(grant).toBeNull();
  });

  // --- Everything else throws ----------------------------------------------
  // `null` will mean "this buyer holds no exoneration". A 5xx, a WAF page or a
  // shape change is not that answer, and must never be reported as one.

  test("throws on a 5xx rather than reporting a false absence", async () => {
    await expect(
      client(async () => new Response("", { status: 500 })).lookup(AUTHORIZATION),
    ).rejects.toThrow(ExonerationHttpResponseError);
  });

  test("throws on a non-404 non-2xx status, e.g. a rate limit", async () => {
    await expect(
      client(async () => new Response("", { status: 429 })).lookup(AUTHORIZATION),
    ).rejects.toThrow(ExonerationHttpResponseError);
  });

  test("throws on a 400 -- Hacienda did not evaluate the authorization", async () => {
    await expect(
      client(async () => jsonResponse({ code: 400, status: "Bad request" }, 400)).lookup(
        AUTHORIZATION,
      ),
    ).rejects.toThrow(ExonerationHttpResponseError);
  });

  test("throws when a 200 body is not JSON", async () => {
    await expect(
      client(async () => new Response("<html>maintenance</html>", { status: 200 })).lookup(
        AUTHORIZATION,
      ),
    ).rejects.toThrow(ExonerationHttpResponseError);
  });

  test("throws when a 200 body is JSON but not an object", async () => {
    await expect(
      client(async () => jsonResponse(["nope"])).lookup(AUTHORIZATION),
    ).rejects.toThrow(ExonerationHttpResponseError);
  });

  test.each([
    ["the validity window is missing", { fechaVencimiento: undefined }],
    ["the percentage is missing", { porcentajeExoneracion: undefined }],
    ["the percentage is out of range", { porcentajeExoneracion: 250 }],
    ["the covered CAByS list is missing", { cabys: undefined }],
    ["the covered CAByS list is not an array", { cabys: "2312000000300" }],
    ["a covered CAByS entry is not a code", { cabys: [42] }],
    ["the exoneration type is not a known code", { tipoDocumento: { codigo: "77" } }],
    ["the institution is not a known code", { nombreInstitucion: { codigo: "77" } }],
    ["the emission date is not a date", { fechaEmision: "not-a-date" }],
  ])("throws when a 200 body fails shape validation: %s", async (_label, patch) => {
    await expect(
      client(async () => jsonResponse({ ...PROVISIONAL_200_BODY, ...patch })).lookup(
        AUTHORIZATION,
      ),
    ).rejects.toThrow(ExonerationHttpResponseError);
  });

  test("times out rather than hanging", async () => {
    const hang: ExonerationFetch = () => new Promise<Response>(() => {});

    await expect(
      createHaciendaExonerationClient({
        baseUrl: BASE_URL,
        timeoutMs: 10,
        fetch: hang,
      }).lookup(AUTHORIZATION),
    ).rejects.toThrow(ExonerationHttpTimeoutError);
  });

  // The deadline must TEAR THE REQUEST DOWN, not merely abandon it: a
  // timed-out lookup whose connection stays open stacks one abandoned request
  // per retried issuance against the same host. This is
  // the client on the issuance path, so this property is load-bearing.
  test("aborts the in-flight request when the deadline fires", async () => {
    let aborted = false;
    const abortable: ExonerationFetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });

    const client = createHaciendaExonerationClient({
      baseUrl: BASE_URL,
      timeoutMs: 25,
      fetch: abortable,
    });

    await expect(client.lookup(AUTHORIZATION)).rejects.toThrow(
      ExonerationHttpTimeoutError,
    );
    // Asserted the moment the rejection arrives, with no grace period: the
    // caller must never be answered with the request still in flight.
    expect(aborted).toBe(true);
  });

  test("aborts the signal even when the transport ignores it", async () => {
    let aborted = false;
    const ignoring: ExonerationFetch = (_url, init) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise<Response>(() => {});
    };

    const client = createHaciendaExonerationClient({
      baseUrl: BASE_URL,
      timeoutMs: 25,
      fetch: ignoring,
    });

    await expect(client.lookup(AUTHORIZATION)).rejects.toThrow(
      ExonerationHttpTimeoutError,
    );
    expect(aborted).toBe(true);
  });

  // --- Input guard ---------------------------------------------------------
  // The guard rejects only what cannot be an authorization number. It does not
  // know the numbering -- no real number has been observed, and `AL-00000000-00`
  // is a synthetic probe -- so an unfamiliar spelling must reach Hacienda and be
  // answered by its 404, not refused here.

  test.each([
    ["the FE v4.4 schema tests' own short sample", "AB-123"],
    ["the calculator tests' own year-based sample", "EX-2026-000123"],
    ["one with no hyphens at all", "AL00000000000"],
    ["one with a different digit grouping", "AL-123456-7890"],
    ["one with a three-letter prefix", "EXO-12345678-90"],
    ["one exactly at the 3-character floor", "A-1"],
    ["one exactly at the 40-character ceiling", "A".repeat(40)],
  ])(
    "sends an authorization number that is merely unfamiliar: %s",
    async (_label, authorization) => {
      let requested = "";
      const grant = await client(async (url) => {
        requested = url;
        return jsonResponse(PROVISIONAL_200_BODY);
      }).lookup(authorization);

      expect(requested).toBe(`${BASE_URL}?autorizacion=${authorization}`);
      expect(grant?.authorizationNumber).toBe(authorization);
    },
  );

  test.each([
    ["it is empty", ""],
    ["it is whitespace only", "   "],
    ["it is shorter than the XSD's 3 characters", "AL"],
    ["it is longer than the XSD's 40 characters", "A".repeat(41)],
    ["it contains a space", "AL-1234 5678"],
    ["it contains a query separator", "AL-1&foo=bar"],
    ["it contains a percent escape", "AL-12%2F34"],
    ["it contains a path or fragment character", "AL-1234#frag"],
  ])(
    "refuses before making a request what cannot be an authorization number: %s",
    async (_label, authorization) => {
      let called = false;
      const lookup = client(async () => {
        called = true;
        return jsonResponse(PROVISIONAL_200_BODY);
      }).lookup(authorization);

      await expect(lookup).rejects.toThrow(ExonerationAuthorizationFormatError);
      expect(called).toBe(false);
    },
  );

  test("does not resolve an impossible authorization number to null", async () => {
    // An impossible number is a caller defect, not Hacienda saying "no such
    // authorization". Returning null here would quietly downgrade a bug into
    // "this buyer is not exonerated".
    const result = await client(async () => jsonResponse(PROVISIONAL_200_BODY))
      .lookup("not an authorization")
      .catch((error: unknown) => error);

    expect(result).toBeInstanceOf(ExonerationAuthorizationFormatError);
  });

  test("never quotes the offending value in the format error", async () => {
    const error = (await client(async () => jsonResponse(PROVISIONAL_200_BODY))
      .lookup("AL-1&foo=bar")
      .catch((thrown: unknown) => thrown)) as Error;

    expect(error).toBeInstanceOf(ExonerationAuthorizationFormatError);
    expect(error.message).not.toContain("foo=bar");
  });

  // --- Secrecy -------------------------------------------------------------

  test("never writes the authorization number to the console", async () => {
    const written = await captureConsole(() =>
      client(async () => new Response("", { status: 500 })).lookup(AUTHORIZATION),
    );

    expect(written).not.toContain(AUTHORIZATION);
    expect(written).not.toContain("12345678");
  });

  test("never echoes the authorization number or the response body into a thrown error", async () => {
    const secretLookingBody = "SECRET-INTERNAL-DETAIL-42";
    const error = (await client(async () =>
      new Response(secretLookingBody, { status: 200 }),
    )
      .lookup(AUTHORIZATION)
      .catch((thrown: unknown) => thrown)) as Error;

    expect(error).toBeInstanceOf(ExonerationHttpResponseError);
    expect(error.cause).toBeUndefined();
    for (
      let current: unknown = error;
      current instanceof Error;
      current = current.cause
    ) {
      expect(String(current)).not.toContain(secretLookingBody);
      expect(String(current)).not.toContain(AUTHORIZATION);
    }
  });

  // --- Caching -------------------------------------------------------------

  function fakeCache() {
    const entries = new Map<string, { value: string; ttlSeconds: number }>();
    const cache: ExonerationCacheClient = {
      async get(key) {
        return entries.get(key)?.value ?? null;
      },
      async set(key, value, _mode, seconds) {
        entries.set(key, { value, ttlSeconds: seconds });
        return "OK";
      },
    };
    return { cache, entries };
  }

  test("serves a cached grant without a second request", async () => {
    const { cache } = fakeCache();
    let calls = 0;
    const fetchImpl: ExonerationFetch = async () => {
      calls += 1;
      return jsonResponse(PROVISIONAL_200_BODY);
    };

    const first = await client(fetchImpl, cache).lookup(AUTHORIZATION);
    const second = await client(fetchImpl, cache).lookup(AUTHORIZATION);

    expect(calls).toBe(1);
    expect(second).toEqual(first!);
  });

  test("caches a 404 under the shorter negative TTL", async () => {
    const { cache, entries } = fakeCache();
    await createHaciendaExonerationClient({
      baseUrl: BASE_URL,
      timeoutMs: 1_000,
      cache,
      positiveTtlSeconds: 3_600,
      negativeTtlSeconds: 60,
      fetch: async () => new Response("", { status: 404 }),
    }).lookup(UNKNOWN_AUTHORIZATION);

    const [entry] = [...entries.values()];
    expect(entry?.ttlSeconds).toBe(60);
  });

  test("never caches a transport failure", async () => {
    const { cache, entries } = fakeCache();
    await client(async () => new Response("", { status: 503 }), cache)
      .lookup(AUTHORIZATION)
      .catch(() => undefined);

    expect(entries.size).toBe(0);
  });

  test("keeps the authorization number out of the cache key", async () => {
    const { cache, entries } = fakeCache();
    await client(async () => jsonResponse(PROVISIONAL_200_BODY), cache).lookup(
      AUTHORIZATION,
    );

    const [key] = [...entries.keys()];
    expect(key).toBeDefined();
    expect(key).not.toContain(AUTHORIZATION);
    expect(key).not.toContain("12345678");
  });

  test("falls back to a live lookup when the cache read fails", async () => {
    const brokenCache: ExonerationCacheClient = {
      async get() {
        throw new Error("redis down");
      },
      async set() {
        throw new Error("redis down");
      },
    };

    const grant = await client(
      async () => jsonResponse(PROVISIONAL_200_BODY),
      brokenCache,
    ).lookup(AUTHORIZATION);

    expect(grant?.authorizationNumber).toBe(AUTHORIZATION);
  });

  test("ignores an unreadable cache entry instead of trusting it", async () => {
    const poisoned: ExonerationCacheClient = {
      async get() {
        return "{not json";
      },
      async set() {
        return "OK";
      },
    };

    const grant = await client(
      async () => jsonResponse(PROVISIONAL_200_BODY),
      poisoned,
    ).lookup(AUTHORIZATION);

    expect(grant?.percentage).toBe("100.00");
  });
});
