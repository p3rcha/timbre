import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createDatabase } from "../db/client";
import { resetCabysCoupledTables } from "../testing/cabys-reset";
import { cabysCatalogVersions, cabysCodes } from "../db/schema";
import { activateCabysVersion, ingestCabysSnapshot } from "./ingest";
import { parseCabysSnapshot } from "./snapshot";
import { CatalogUnavailableError, createCabysStore } from "./store";

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" ? describe : describe.skip;

const { db, close } = createDatabase(process.env.DATABASE_URL!);
afterAll(() => close());

const store = createCabysStore(db);

async function fixture(name: string) {
  return parseCabysSnapshot(
    await Bun.file(
      new URL(`../../test/fixtures/cabys/${name}`, import.meta.url),
    ).text(),
  );
}

/**
 * Wipes both catalog tables (codes before versions, per the FK) and reseeds
 * January + June. Called from a `beforeAll` nested inside each gated describe
 * below -- not from a module-level hook -- so it only ever runs when
 * `RUN_DATABASE_INTEGRATION_TESTS` is set; a sibling test file leaves stray
 * catalog rows behind, so each suite re-establishes a clean, known state
 * rather than assuming one.
 */
async function seedCatalog() {
  // Total reset: gate runs leave invoices pinning
  // versions; a catalog-only wipe dies on that FK instead of the real cause.
  await resetCabysCoupledTables(db);

  const january = await ingestCabysSnapshot(db, {
    sourceUri: "fixture://2026-01-01",
    sourceSha256: "store-january",
    effectiveFrom: "2026-01-01",
    rows: await fixture("snapshot-2026-01-01.jsonl"),
  });
  await activateCabysVersion(db, january.versionId);

  const june = await ingestCabysSnapshot(db, {
    sourceUri: "fixture://2026-06-01",
    sourceSha256: "store-june",
    effectiveFrom: "2026-06-01",
    rows: await fixture("snapshot-2026-06-01.jsonl"),
  });
  await activateCabysVersion(db, june.versionId);
}

describeDatabase("CabysStore.lookup", () => {
  if (!process.env.DATABASE_URL) {
    throw new Error(
      "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
    );
  }

  beforeAll(seedCatalog);

  test("resolves a code against the version in force on that date", async () => {
    const fact = await store.lookup("2312000000300", "2026-03-15");
    expect(fact!.rate).toBe("13.00");
    expect(fact!.description).toBe("Harina de arroz");
    expect(fact!.isService).toBe(false);
  });

  // The property the whole design exists for: the same code, two dates,
  // two answers. Harina de arroz drops 13% -> 1% on 2026-06-01.
  test("the same code resolves differently either side of a revision", async () => {
    const before = await store.lookup("2312000000300", "2026-05-31");
    const after = await store.lookup("2312000000300", "2026-06-01");

    expect(before!.rate).toBe("13.00");
    expect(after!.rate).toBe("1.00");
    expect(after!.catalogVersionId).not.toBe(before!.catalogVersionId);
  });

  test("carries the catalog version that produced it", async () => {
    const fact = await store.lookup("2312000000300", "2026-03-15");
    const version = await store.resolveVersion("2026-03-15");
    expect(fact!.catalogVersionId).toBe(version.id);
  });

  test("returns null for a code absent from that version", async () => {
    expect(await store.lookup("9999999999999", "2026-03-15")).toBeNull();
  });

  test("throws catalog_unavailable before the earliest version", async () => {
    await expect(store.lookup("2312000000300", "2025-12-31")).rejects.toThrow(
      CatalogUnavailableError,
    );
  });
});

describeDatabase("CabysStore.search", () => {
  if (!process.env.DATABASE_URL) {
    throw new Error(
      "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
    );
  }

  beforeAll(seedCatalog);

  test("matches a numeric query as a code prefix", async () => {
    const results = await store.search("23120", "2026-03-15", 25);
    expect(results.map((r) => r.code)).toEqual(["2312000000300"]);
  });

  test("matches a text query against the description, case-insensitively", async () => {
    const results = await store.search("ARROZ", "2026-03-15", 25);
    expect(results.map((r) => r.code).sort()).toEqual([
      "0111101000200",
      "2312000000300",
    ]);
  });

  test("honours the limit", async () => {
    expect(await store.search("s", "2026-03-15", 2)).toHaveLength(2);
  });

  test("searches the version in force on the given date", async () => {
    const [june] = await store.search("23120", "2026-07-01", 25);
    expect(june!.rate).toBe("1.00");
  });

  // None of the fixture descriptions contain a literal `%` or `_`, so an
  // unescaped pattern would match every row in the version -- the bug this
  // guards against is exactly "a query of a bare wildcard matches
  // everything".
  test("treats a literal % or _ in the query as a literal character, not a wildcard", async () => {
    expect(await store.search("%", "2026-03-15", 25)).toEqual([]);
    expect(await store.search("_", "2026-03-15", 25)).toEqual([]);
  });
});
