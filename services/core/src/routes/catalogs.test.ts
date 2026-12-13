import { describe, expect, test } from "bun:test";
import type { CabysFact } from "../cabys/types";
import { CatalogUnavailableError } from "../cabys/store";
import { createCatalogRoutes } from "./catalogs";

const FACT: CabysFact = {
  code: "2312000000300",
  description: "Harina de arroz",
  rate: "13.00",
  isService: false,
  status: "",
  catalogVersionId: "11111111-1111-4111-8111-111111111111",
};

function routes(overrides: Partial<Parameters<typeof createCatalogRoutes>[0]> = {}) {
  return createCatalogRoutes({
    searchCabys: async () => [FACT],
    resolveCabysVersion: async () => ({
      id: FACT.catalogVersionId,
      effectiveFrom: "2026-01-01",
    }),
    ...overrides,
  });
}

describe("GET /cabys", () => {
  test("returns matches and the resolved catalog version", async () => {
    const response = await routes().request("/cabys?q=arroz");
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.catalogVersion).toEqual({
      id: FACT.catalogVersionId,
      effectiveFrom: "2026-01-01",
    });
    expect(body.results).toEqual([FACT]);
  });

  test("passes the caller's asOf and limit through", async () => {
    let seen: unknown[] = [];
    await routes({
      searchCabys: async (...args) => {
        seen = args;
        return [];
      },
    }).request("/cabys?q=arroz&asOf=2026-06-01&limit=5");

    expect(seen).toEqual(["arroz", "2026-06-01", 5]);
  });

  test("rejects a query shorter than two characters", async () => {
    const response = await routes().request("/cabys?q=a");
    expect(response.status).toBe(400);
  });

  test("rejects a malformed asOf", async () => {
    const response = await routes().request("/cabys?q=arroz&asOf=01-06-2026");
    expect(response.status).toBe(400);
  });

  // A well-formed-but-impossible date (month 13, day 45) must read as the
  // caller's typo it is, not as a catalog outage. Without calendar
  // validation the store's date cast throws in Postgres and the generic
  // error handler turns that into a 503 -- the same status a genuine outage
  // uses, which hides the difference between "you made a mistake" and
  // "the service is down" from the caller.
  test("rejects a well-formed but impossible asOf with 400, not 503", async () => {
    const response = await routes().request("/cabys?q=arroz&asOf=2026-13-45");
    expect(response.status).toBe(400);
  });

  test("defaults asOf to the Costa Rica date, not UTC today", async () => {
    let seen: unknown[] = [];
    const response = await routes({
      // 04:00 UTC on 2026-06-01 is still 2026-05-31 in Costa Rica (UTC-6).
      // Defaulting to UTC-today would resolve one version too late.
      now: () => new Date("2026-06-01T04:00:00Z"),
      searchCabys: async (...args) => {
        seen = args;
        return [];
      },
    }).request("/cabys?q=arroz");

    expect(response.status).toBe(200);
    expect(seen).toEqual(["arroz", "2026-05-31", 25]);
  });

  test("does not shift the date when the instant is well inside the Costa Rica day", async () => {
    let seen: unknown[] = [];
    await routes({
      now: () => new Date("2026-06-01T18:00:00Z"),
      searchCabys: async (...args) => {
        seen = args;
        return [];
      },
    }).request("/cabys?q=arroz");

    expect(seen).toEqual(["arroz", "2026-06-01", 25]);
  });

  test("reports an unavailable catalog as 503, not as an empty result", async () => {
    const response = await routes({
      resolveCabysVersion: async () => {
        throw new CatalogUnavailableError("2020-01-01");
      },
    }).request("/cabys?q=arroz&asOf=2020-01-01");

    expect(response.status).toBe(503);
    expect((await response.json()).error).toBe("catalog_unavailable");
  });
});
