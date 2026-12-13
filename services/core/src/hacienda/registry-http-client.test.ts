import { describe, expect, test } from "bun:test";

import {
  createHaciendaRegistryHttpClient,
  type RegistryFetch,
} from "./registry-client";

/**
 * The HTTP client for Hacienda's public taxpayer-registry endpoint
 * (`GET {baseUrl}?identificacion=…`).
 *
 * The contract asserted here was mapped against the live endpoint on
 * 2026-07-25 — 200 with a taxpayer body, 404 for an unknown identification,
 * 400 for a malformed one — and is re-checkable with
 * `RUN_HACIENDA_REGISTRY_LIVE=true bun test src/hacienda/registry-live.test.ts`.
 *
 * The rule that shapes every case below: this client may only ever return
 * "found" or "not found". Anything it is not certain about must THROW, because
 * `createRegistryClient` turns a rejection into a non-cached `unknown` while it
 * turns `null` into a cached `invalid` — and a cached `invalid` wrongly blocks a
 * real customer's invoices.
 */

const BASE_URL = "https://api.hacienda.go.cr/fe/ae";
const IDENTIFICATION = "3101123456";

const TAXPAYER_BODY = {
  nombre: "SOCIEDAD DE PRUEBA SOCIEDAD ANONIMA",
  tipoIdentificacion: "02",
  regimen: { codigo: 1, descripcion: "Régimen General" },
  situacion: {
    moroso: "NO",
    omiso: "NO",
    estado: "Inscrito",
    administracionTributaria: "San José",
  },
  actividades: [
    { estado: "A", tipo: "P", codigo: "6201.0", descripcion: "Programación" },
  ],
};

interface Recorded {
  url: string;
  headers: Record<string, string> | undefined;
}

function fetcher(
  responder: () => Promise<{ status: number; body?: unknown; text?: string }>,
): { fetch: RegistryFetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, headers: init?.headers });
      const { status, body, text } = await responder();
      return {
        status,
        text: async () => text ?? JSON.stringify(body ?? {}),
      };
    },
  };
}

function clientFor(
  responder: () => Promise<{ status: number; body?: unknown; text?: string }>,
) {
  const http = fetcher(responder);
  return {
    client: createHaciendaRegistryHttpClient({
      baseUrl: BASE_URL,
      fetch: http.fetch,
    }),
    calls: http.calls,
  };
}

describe("createHaciendaRegistryHttpClient", () => {
  test("queries the configured endpoint with the identification encoded", async () => {
    const { client, calls } = clientFor(async () => ({
      status: 200,
      body: TAXPAYER_BODY,
    }));

    await client.lookup(IDENTIFICATION);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "https://api.hacienda.go.cr/fe/ae?identificacion=3101123456",
    );
  });

  test("percent-encodes an identification rather than interpolating it raw", async () => {
    const { client, calls } = clientFor(async () => ({ status: 404 }));

    // 2026 rules allow alphanumeric legal ids; nothing may break the query.
    await client.lookup("3-101/123&456");

    expect(calls[0]!.url).toBe(
      "https://api.hacienda.go.cr/fe/ae?identificacion=3-101%2F123%26456",
    );
  });

  test("reports a registered taxpayer as active", async () => {
    const { client } = clientFor(async () => ({
      status: 200,
      body: TAXPAYER_BODY,
    }));

    expect(await client.lookup(IDENTIFICATION)).toEqual({ active: true });
  });

  test("reports a found-but-deregistered taxpayer as inactive", async () => {
    const { client } = clientFor(async () => ({
      status: 200,
      body: {
        ...TAXPAYER_BODY,
        situacion: { ...TAXPAYER_BODY.situacion, estado: "Desinscrito" },
      },
    }));

    expect(await client.lookup(IDENTIFICATION)).toEqual({ active: false });
  });

  test("treats the registered state case-insensitively", async () => {
    const { client } = clientFor(async () => ({
      status: 200,
      body: {
        ...TAXPAYER_BODY,
        situacion: { ...TAXPAYER_BODY.situacion, estado: "INSCRITO" },
      },
    }));

    expect(await client.lookup(IDENTIFICATION)).toEqual({ active: true });
  });

  test("a taxpayer who is moroso or omiso is still a valid receiver", async () => {
    // Being behind on filings is not the same as not existing; refusing to
    // invoice such a customer is not ours to decide.
    const { client } = clientFor(async () => ({
      status: 200,
      body: {
        ...TAXPAYER_BODY,
        situacion: { ...TAXPAYER_BODY.situacion, moroso: "SI", omiso: "SI" },
      },
    }));

    expect(await client.lookup(IDENTIFICATION)).toEqual({ active: true });
  });

  test("maps 404 to a definitive not-found", async () => {
    const { client } = clientFor(async () => ({
      status: 404,
      body: { code: 404, status: "Information no available on this system" },
    }));

    expect(await client.lookup(IDENTIFICATION)).toBeNull();
  });

  test("throws on 400, rather than calling a rejected format 'not found'", async () => {
    // A 400 means Hacienda would not evaluate the identification at all, so we
    // do not know whether the taxpayer exists — and must not cache 'invalid'.
    const { client } = clientFor(async () => ({
      status: 400,
      body: { code: 400, status: "Bad request" },
    }));

    await expect(client.lookup(IDENTIFICATION)).rejects.toThrow(/400/);
  });

  test("throws on 5xx, on a transport failure, and on an unparseable body", async () => {
    const server = clientFor(async () => ({ status: 503 }));
    await expect(server.client.lookup(IDENTIFICATION)).rejects.toThrow(/503/);

    const broken = createHaciendaRegistryHttpClient({
      baseUrl: BASE_URL,
      fetch: async () => {
        throw new Error("ECONNRESET");
      },
    });
    await expect(broken.lookup(IDENTIFICATION)).rejects.toThrow(/ECONNRESET/);

    const garbage = clientFor(async () => ({ status: 200, text: "<html>" }));
    await expect(garbage.client.lookup(IDENTIFICATION)).rejects.toThrow();
  });

  test("throws when a 200 body lacks the situación the contract promises", async () => {
    const { client } = clientFor(async () => ({
      status: 200,
      body: { nombre: "SOMEONE", tipoIdentificacion: "02" },
    }));

    await expect(client.lookup(IDENTIFICATION)).rejects.toThrow(/contract/i);
  });

  test("never puts the identification into an error message", async () => {
    // Errors reach logs; a taxpayer id is exactly what the redaction
    // discipline elsewhere in this module keeps out of them.
    const { client } = clientFor(async () => ({
      status: 500,
      text: `failed for ${IDENTIFICATION}`,
    }));

    await expect(client.lookup(IDENTIFICATION)).rejects.toThrow();
    try {
      await client.lookup(IDENTIFICATION);
    } catch (error) {
      expect(String(error)).not.toContain(IDENTIFICATION);
    }
  });

  test("tolerates a base URL that already carries a query string", async () => {
    const http = fetcher(async () => ({ status: 200, body: TAXPAYER_BODY }));
    const client = createHaciendaRegistryHttpClient({
      baseUrl: "https://api.hacienda.go.cr/fe/ae?v=1",
      fetch: http.fetch,
    });

    await client.lookup(IDENTIFICATION);

    expect(http.calls[0]!.url).toBe(
      "https://api.hacienda.go.cr/fe/ae?v=1&identificacion=3101123456",
    );
  });
});
