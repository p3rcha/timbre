import { describe, expect, test } from "bun:test";
import {
  CabysHttpResponseError,
  CabysHttpTimeoutError,
  createHaciendaCabysHttpClient,
  type CabysFetch,
} from "./cabys-client";

const BASE_URL = "https://api.hacienda.go.cr/fe/cabys";

function client(fetchImpl: CabysFetch) {
  return createHaciendaCabysHttpClient({
    baseUrl: BASE_URL,
    timeoutMs: 1_000,
    fetch: fetchImpl,
  });
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("createHaciendaCabysHttpClient", () => {
  test("parses the bare-array envelope returned by ?codigo=", async () => {
    const result = await client(async () =>
      jsonResponse([
        {
          codigo: "2312000000300",
          descripcion: "Harina de arroz",
          impuesto: 13,
          categorias: ["Productos alimenticios"],
        },
      ]),
    ).lookup("2312000000300");

    expect(result).toEqual({
      code: "2312000000300",
      description: "Harina de arroz",
      rate: "13.00",
    });
  });

  test("requests the code as a query parameter", async () => {
    let requested = "";
    await client(async (input) => {
      requested = String(input);
      return jsonResponse([]);
    }).lookup("2312000000300");

    expect(requested).toBe(`${BASE_URL}?codigo=2312000000300`);
  });

  test("returns null for an empty array", async () => {
    expect(await client(async () => jsonResponse([])).lookup("9999999999999")).toBeNull();
  });

  test("returns null on a 404 -- Hacienda's definitive not-found", async () => {
    const result = await client(async () => new Response("", { status: 404 })).lookup(
      "9999999999999",
    );
    expect(result).toBeNull();
  });

  // The core of the fix: anything short of a confirmed answer must throw, not
  // return null, so the drift detector can never mistake "could not ask" for
  // "Hacienda says it's gone". See the module docstring for the full argument.
  test("throws on a 5xx, rather than reporting a false absence", async () => {
    await expect(
      client(async () => new Response("", { status: 503 })).lookup("2312000000300"),
    ).rejects.toThrow(CabysHttpResponseError);
  });

  test("throws on a non-404 non-2xx status, e.g. a rate limit", async () => {
    await expect(
      client(async () => new Response("", { status: 429 })).lookup("2312000000300"),
    ).rejects.toThrow(CabysHttpResponseError);
  });

  test("throws when the body is not JSON, rather than returning null", async () => {
    await expect(
      client(async () => new Response("<html>", { status: 200 })).lookup("2312000000300"),
    ).rejects.toThrow(CabysHttpResponseError);
  });

  test("throws when a 200 body is not a JSON array", async () => {
    await expect(
      client(async () => jsonResponse({ codigo: "2312000000300" })).lookup(
        "2312000000300",
      ),
    ).rejects.toThrow(CabysHttpResponseError);
  });

  test("throws when the response entry fails shape validation, rather than returning null", async () => {
    await expect(
      client(async () =>
        jsonResponse([{ codigo: "2312000000300", descripcion: "x", impuesto: "13" }]),
      ).lookup("2312000000300"),
    ).rejects.toThrow(CabysHttpResponseError);
  });

  test("never echoes the response body into the thrown error, including its cause chain", async () => {
    const secretLookingBody = "SECRET-INTERNAL-DETAIL-42";
    try {
      await client(async () => new Response(secretLookingBody, { status: 200 })).lookup(
        "2312000000300",
      );
      throw new Error("expected lookup to throw");
    } catch (error) {
      // String(error) alone would miss a leak reattached via `.cause`:
      // Error.prototype.toString() never surfaces it, which is exactly how
      // that regression slipped through before. The fix drops `cause`
      // entirely (see cabys-client.ts), so require it to be absent, and
      // also walk whatever chain does exist in case a future change nests
      // one deeper.
      expect((error as Error).cause).toBeUndefined();

      for (
        let current: unknown = error;
        current instanceof Error;
        current = current.cause
      ) {
        expect(String(current)).not.toContain(secretLookingBody);
      }
    }
  });

  test("times out rather than hanging", async () => {
    const hang = (async () =>
      new Promise<Response>(() => {})) as unknown as CabysFetch;
    await expect(
      createHaciendaCabysHttpClient({
        baseUrl: BASE_URL,
        timeoutMs: 10,
        fetch: hang,
      }).lookup("2312000000300"),
    ).rejects.toThrow(CabysHttpTimeoutError);
  });

  test("rejects a code that is not 13 digits without making a request", async () => {
    let called = false;
    const result = await client(async () => {
      called = true;
      return jsonResponse([]);
    }).lookup("123");

    expect(result).toBeNull();
    expect(called).toBe(false);
  });
});

// The caller must never be answered with the request still in flight: the
// abort is asserted the moment the rejection arrives, with no grace period,
// so a deadline that rejects the caller without aborting the signal fails.
describe("deadline aborts", () => {
  test("aborts the in-flight request when the deadline fires", async () => {
    let aborted = false;
    const fetchImpl: CabysFetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });

    const client = createHaciendaCabysHttpClient({
      baseUrl: "https://cabys.test",
      timeoutMs: 25,
      fetch: fetchImpl,
    });

    await expect(client.lookup("2312000000300")).rejects.toBeInstanceOf(
      CabysHttpTimeoutError,
    );
    expect(aborted).toBe(true);
  });

  test("aborts the signal even when the transport ignores it", async () => {
    let aborted = false;
    const fetchImpl: CabysFetch = (_input, init) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise<Response>(() => {});
    };

    const client = createHaciendaCabysHttpClient({
      baseUrl: "https://cabys.test",
      timeoutMs: 25,
      fetch: fetchImpl,
    });

    await expect(client.lookup("2312000000300")).rejects.toBeInstanceOf(
      CabysHttpTimeoutError,
    );
    expect(aborted).toBe(true);
  });
});

/** The lookup's rejection, so a test can assert on its fields. */
async function rejectionOf(
  fetchImpl: CabysFetch,
  code = "2312000000300",
): Promise<CabysHttpResponseError> {
  try {
    await client(fetchImpl).lookup(code);
  } catch (error) {
    if (error instanceof CabysHttpResponseError) return error;
    throw error;
  }
  throw new Error("expected lookup to throw");
}

/** What Hacienda's application sends: only the origin sets `x-origin-app`. */
const ORIGIN_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "x-origin-app": "api.hacienda.go.cr",
  "x-origin-route": "GET /fe/cabys",
};

describe("what a failed lookup reports", () => {
  // The shape Akamai's edge actually returned for a request with no usable
  // parameter on 2026-09-30: a static JSON body and no origin headers.
  test("names the code, the status and the edge for an edge 400", async () => {
    const error = await rejectionOf(
      async () =>
        new Response(
          JSON.stringify({
            code: 400,
            status: "Bad Request, please review your request and try again",
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
      "0161001010000",
    );

    expect(error.cabysCode).toBe("0161001010000");
    expect(error.status).toBe(400);
    expect(error.servedBy).toBe("edge");
    expect(error.message).toBe(
      "CAByS catalog lookup failed with HTTP 400 (code 0161001010000, HTTP 400, served by edge)",
    );
  });

  test("attributes a failure carrying Hacienda's origin headers to the origin", async () => {
    const error = await rejectionOf(
      async () => new Response("", { status: 503, headers: ORIGIN_HEADERS }),
    );

    expect(error.status).toBe(503);
    expect(error.servedBy).toBe("origin");
    expect(error.message).toContain("code 2312000000300");
    expect(error.message).toContain("HTTP 503");
  });

  test("names the code on a 200 whose body breaks the contract", async () => {
    const error = await rejectionOf(
      async () =>
        new Response(JSON.stringify({ codigo: "2312000000300" }), {
          status: 200,
          headers: ORIGIN_HEADERS,
        }),
    );

    expect(error.cabysCode).toBe("2312000000300");
    expect(error.status).toBe(200);
    expect(error.servedBy).toBe("origin");
  });

  test("names the code on a 200 whose body is not JSON", async () => {
    const error = await rejectionOf(
      async () => new Response("<html>", { status: 200 }),
    );

    expect(error.cabysCode).toBe("2312000000300");
    expect(error.status).toBe(200);
    expect(error.servedBy).toBe("edge");
  });

  test("keeps the error's own identifier distinct from the CAByS code", async () => {
    const error = await rejectionOf(
      async () => new Response("", { status: 429, headers: ORIGIN_HEADERS }),
    );

    expect(error.code).toBe("CABYS_HTTP_RESPONSE_INVALID");
    expect(error.cabysCode).toBe("2312000000300");
    expect(error.status).toBe(429);
  });
});
