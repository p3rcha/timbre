import { describe, expect, test } from "bun:test";

import {
  createHaciendaStub,
  DEFAULT_STUB_POLICY,
  type HaciendaStubPolicy,
} from "./hacienda-stub";

/**
 * The HTTP stub of Hacienda that the load and chaos runs drive.
 *
 * These tests pin the stub against the SAME contracts `hacienda/auth-client.ts`
 * and `hacienda/reception-client.ts` were written from, because a stub that
 * drifts from the real contract turns a load run into a measurement of a
 * fiction. The assertions below are written from those clients' parsers, not
 * from the stub's own implementation.
 *
 * Everything is driven through the plain `Request`/`Response` handler rather
 * than a bound port: the load overlay wraps the same handler in `Bun.serve`, so
 * testing the handler tests what actually runs.
 */

const TOKEN_URL =
  "http://hacienda-stub:4000/auth/realms/rut-stag/protocol/openid-connect/token";
const RECEPTION_URL = "http://hacienda-stub:4000/recepcion/v1/recepcion/";
const CLAVE = "50622082600070270033900100001010000000007194293088";

function tokenRequest(grant: Record<string, string>): Request {
  return new Request(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(grant),
  });
}

function submitRequest(clave: string): Request {
  return new Request(RECEPTION_URL, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json" },
    body: JSON.stringify({
      clave,
      fecha: "2026-08-24T14:30:00-06:00",
      emisor: { tipoIdentificacion: "02", numeroIdentificacion: "3101123456" },
      comprobanteXml: btoa("<FacturaElectronica/>"),
    }),
  });
}

function queryRequest(clave: string): Request {
  return new Request(`${RECEPTION_URL}${clave}/`, {
    method: "GET",
    headers: { authorization: "Bearer t" },
  });
}

function policy(overrides: Partial<HaciendaStubPolicy>): HaciendaStubPolicy {
  return { ...DEFAULT_STUB_POLICY, ...overrides };
}

async function jsonBody(response: Response): Promise<Record<string, string>> {
  return (await response.json()) as Record<string, string>;
}

describe("Hacienda stub - IdP token endpoint", () => {
  test("a password grant returns every field auth-client's schema requires", async () => {
    const stub = createHaciendaStub();

    const response = await stub.handle(
      tokenRequest({
        grant_type: "password",
        client_id: "api-stag",
        username: "u",
        password: "p",
      }),
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    // Exactly the five fields `haciendaTokenResponseSchema` demands.
    expect(typeof body.access_token).toBe("string");
    expect(body.access_token).not.toBe("");
    expect(typeof body.token_type).toBe("string");
    expect(typeof body.expires_in).toBe("number");
    expect(typeof body.refresh_token).toBe("string");
    expect(typeof body.refresh_expires_in).toBe("number");
  });

  test("a refresh grant is accepted and issues a different access token", async () => {
    const stub = createHaciendaStub();

    const first = (await (
      await stub.handle(
        tokenRequest({ grant_type: "password", username: "u", password: "p" }),
      )
    ).json()) as { access_token: string; refresh_token: string };
    const second = (await (
      await stub.handle(
        tokenRequest({
          grant_type: "refresh_token",
          refresh_token: first.refresh_token,
        }),
      )
    ).json()) as { access_token: string };

    expect(second.access_token).not.toBe(first.access_token);
  });

  test("an unsupported grant is refused rather than silently issuing a token", async () => {
    const stub = createHaciendaStub();

    const response = await stub.handle(
      tokenRequest({ grant_type: "client_credentials" }),
    );

    expect(response.status).toBe(400);
  });
});

describe("Hacienda stub - submission", () => {
  test("a submission is answered 201 with a Location the client can follow", async () => {
    const stub = createHaciendaStub();

    const response = await stub.handle(submitRequest(CLAVE));

    expect(response.status).toBe(201);
    expect(response.headers.get("location")).toBe(`${RECEPTION_URL}${CLAVE}/`);
  });

  test("a submission is recorded once per POST, so a duplicate is visible", async () => {
    const stub = createHaciendaStub();

    await stub.handle(submitRequest(CLAVE));
    await stub.handle(submitRequest(CLAVE));

    expect(stub.submissionsFor(CLAVE)).toBe(2);
  });

  test("submitErrorRate 1 answers 500 but STILL holds the document", async () => {
    // The ambiguous-failure case where a re-POST would be a duplicate filing:
    // the client must query, find it, and never POST again.
    const stub = createHaciendaStub({ policy: policy({ submitErrorRate: 1 }) });

    const submitted = await stub.handle(submitRequest(CLAVE));
    expect(submitted.status).toBe(500);

    const queried = await stub.handle(queryRequest(CLAVE));
    expect(queried.status).toBe(200);
  });

  test("submitLostRate 1 answers 500 and does NOT hold the document", async () => {
    // The other ambiguous case: Hacienda never received it, the query 404s, and
    // exactly one confirmed-safe re-POST is correct.
    const stub = createHaciendaStub({ policy: policy({ submitLostRate: 1 }) });

    const submitted = await stub.handle(submitRequest(CLAVE));
    expect(submitted.status).toBe(500);

    const queried = await stub.handle(queryRequest(CLAVE));
    expect(queried.status).toBe(404);
  });

  test("submitThrottleRate 1 answers 429 and carries Retry-After when configured", async () => {
    const stub = createHaciendaStub({
      policy: policy({ submitThrottleRate: 1, retryAfterSeconds: 7 }),
    });

    const response = await stub.handle(submitRequest(CLAVE));

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("7");
  });

  test("a 429 without Retry-After is producible, because Hacienda sends both shapes", async () => {
    const stub = createHaciendaStub({
      policy: policy({ submitThrottleRate: 1, retryAfterSeconds: undefined }),
    });

    const response = await stub.handle(submitRequest(CLAVE));

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBeNull();
  });
});

describe("Hacienda stub - query by key", () => {
  test("an unknown clave is 404, the only definitive 'never received' answer", async () => {
    const stub = createHaciendaStub();

    const response = await stub.handle(queryRequest(CLAVE));

    expect(response.status).toBe(404);
  });

  test("a settled document reports aceptado with a base64 respuesta-xml", async () => {
    const stub = createHaciendaStub();
    await stub.handle(submitRequest(CLAVE));

    const body = await jsonBody(await stub.handle(queryRequest(CLAVE)));

    expect(body["ind-estado"]).toBe("aceptado");
    expect(body.clave).toBe(CLAVE);
    // The client base64-decodes this and stores the bytes as an artifact.
    expect(atob(body["respuesta-xml"] ?? "")).toContain("MensajeHacienda");
  });

  test("processingQueries holds a document non-terminal for exactly that many reads", async () => {
    const stub = createHaciendaStub({ policy: policy({ processingQueries: 2 }) });
    await stub.handle(submitRequest(CLAVE));

    const states: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const body = await jsonBody(await stub.handle(queryRequest(CLAVE)));
      states.push(body["ind-estado"] ?? "");
    }

    expect(states).toEqual(["procesando", "procesando", "aceptado"]);
  });

  test("rejectRate 1 settles every document as rechazado", async () => {
    const stub = createHaciendaStub({ policy: policy({ rejectRate: 1 }) });
    await stub.handle(submitRequest(CLAVE));

    const body = await jsonBody(await stub.handle(queryRequest(CLAVE)));

    expect(body["ind-estado"]).toBe("rechazado");
  });

  test("a verdict is stable across repeated queries once settled", async () => {
    // A document that reads `aceptado` then `rechazado` would be a stub bug
    // indistinguishable from a Timbre bug in the run's report.
    const stub = createHaciendaStub({
      policy: policy({ rejectRate: 0.5 }),
      seed: 99,
    });
    await stub.handle(submitRequest(CLAVE));

    const first = await jsonBody(await stub.handle(queryRequest(CLAVE)));
    const second = await jsonBody(await stub.handle(queryRequest(CLAVE)));

    expect(second["ind-estado"]).toBe(first["ind-estado"] ?? "");
  });
});

describe("Hacienda stub - taxpayer registry", () => {
  const REGISTRY_URL = "http://hacienda-stub:4000/fe/ae";

  function registryRequest(identification: string): Request {
    return new Request(
      `${REGISTRY_URL}?identificacion=${encodeURIComponent(identification)}`,
    );
  }

  test("a known taxpayer is 200 with the situacion.estado the client reads", async () => {
    const stub = createHaciendaStub();

    const response = await stub.handle(registryRequest("3101123456"));

    expect(response.status).toBe(200);
    const body = (await response.json()) as { situacion?: { estado?: string } };
    // `registry-http-client.ts` reads exactly this field and compares it,
    // lowercased, against "inscrito".
    expect(body.situacion?.estado).toBe("Inscrito");
  });

  test("registryUnknownRate 1 answers 404, the only result that may cache as invalid", async () => {
    const stub = createHaciendaStub({ policy: policy({ registryUnknownRate: 1 }) });

    const response = await stub.handle(registryRequest("3101123456"));

    expect(response.status).toBe(404);
  });

  test("registryErrorRate 1 answers 500, which must degrade to unknown and NOT cache", async () => {
    const stub = createHaciendaStub({ policy: policy({ registryErrorRate: 1 }) });

    const response = await stub.handle(registryRequest("3101123456"));

    expect(response.status).toBe(500);
  });

  test("the same identification gets the same answer, so caching is observable", async () => {
    // A registry that flip-flops per call would make the receiver cache's
    // hit rate unmeasurable and its correctness unassertable.
    const stub = createHaciendaStub({
      policy: policy({ registryUnknownRate: 0.5 }),
      seed: 7,
    });

    const first = await stub.handle(registryRequest("3101123456"));
    const second = await stub.handle(registryRequest("3101123456"));

    expect(second.status).toBe(first.status);
  });

  test("a registry lookup is not mistaken for a reception query", async () => {
    const stub = createHaciendaStub();

    const stats = (await (
      await stub.handle(new Request("http://hacienda-stub:4000/__stats"))
    ).json()) as Record<string, number>;
    expect(stats.registryLookups).toBe(0);

    await stub.handle(registryRequest("3101123456"));

    const after = (await (
      await stub.handle(new Request("http://hacienda-stub:4000/__stats"))
    ).json()) as Record<string, number>;
    expect(after.registryLookups).toBe(1);
    expect(after.queries).toBe(0);
  });
});

describe("Hacienda stub - determinism and control", () => {
  async function verdictSequence(count: number, seed: number): Promise<string[]> {
    const stub = createHaciendaStub({ policy: policy({ rejectRate: 0.5 }), seed });
    const verdicts: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const clave = `${i}`.padStart(50, "0");
      await stub.handle(submitRequest(clave));
      const body = await jsonBody(await stub.handle(queryRequest(clave)));
      verdicts.push(body["ind-estado"] ?? "");
    }
    return verdicts;
  }

  test("the same seed produces the same verdict sequence", async () => {
    expect(await verdictSequence(20, 4242)).toEqual(
      await verdictSequence(20, 4242),
    );
  });

  test("a seeded 0.5 reject rate actually splits, so the seed is not degenerate", async () => {
    const verdicts = await verdictSequence(40, 4242);

    expect(verdicts).toContain("aceptado");
    expect(verdicts).toContain("rechazado");
  });

  test("the control endpoint swaps behaviour mid-run without a restart", async () => {
    const stub = createHaciendaStub();
    expect((await stub.handle(submitRequest(CLAVE))).status).toBe(201);

    const control = await stub.handle(
      new Request("http://hacienda-stub:4000/__control", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ submitErrorRate: 1 }),
      }),
    );
    expect(control.status).toBe(200);

    const other = `${1}`.padStart(50, "0");
    expect((await stub.handle(submitRequest(other))).status).toBe(500);
  });

  test("the control endpoint refuses an unknown field instead of ignoring it", async () => {
    // A typo'd knob that silently does nothing would make a chaos phase report
    // a fault it never injected.
    const stub = createHaciendaStub();

    const response = await stub.handle(
      new Request("http://hacienda-stub:4000/__control", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ submitErrorRatio: 1 }),
      }),
    );

    expect(response.status).toBe(400);
  });

  test("stats report what the stub actually served", async () => {
    const stub = createHaciendaStub();
    await stub.handle(submitRequest(CLAVE));
    await stub.handle(queryRequest(CLAVE));

    const stats = (await (
      await stub.handle(new Request("http://hacienda-stub:4000/__stats"))
    ).json()) as Record<string, number>;

    expect(stats.submissions).toBe(1);
    expect(stats.queries).toBe(1);
    expect(stats.documents).toBe(1);
  });

  test("an unmapped path is 404 rather than a cheerful 200", async () => {
    const stub = createHaciendaStub();

    const response = await stub.handle(
      new Request("http://hacienda-stub:4000/nope"),
    );

    expect(response.status).toBe(404);
  });
});
