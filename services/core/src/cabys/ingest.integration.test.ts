import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createDatabase } from "../db/client";
import { cabysCatalogVersions, cabysCodes } from "../db/schema";
import { resetCabysCoupledTables } from "../testing/cabys-reset";
import { rejectionOf } from "../testing/expect-rejection";
import {
  activateCabysVersion,
  CabysIngestError,
  ingestCabysSnapshot,
  type IngestCabysResult,
} from "./ingest";
import { parseCabysSnapshot } from "./snapshot";
import type { CabysSourceRow } from "./types";

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" ? describe : describe.skip;

const JANUARY = parseCabysSnapshot(
  await Bun.file(
    new URL("../../test/fixtures/cabys/snapshot-2026-01-01.jsonl", import.meta.url),
  ).text(),
);

function input(overrides: Partial<Parameters<typeof ingestCabysSnapshot>[1]> = {}) {
  return {
    sourceUri: "fixture://2026-01-01",
    sourceSha256: "sha-january",
    effectiveFrom: "2026-01-01",
    rows: JANUARY,
    ...overrides,
  };
}

/**
 * Programmatically-built rows with distinct codes, for plausibility-check
 * tests where the real fixtures (5 codes) are too small to express a
 * meaningful "shrunk by more than half" comparison. `seed` keeps each
 * caller's codes distinct from the others' (not required by any uniqueness
 * constraint -- codes are only unique per version -- just for readability).
 */
function syntheticRows(count: number, seed: string): CabysSourceRow[] {
  return Array.from({ length: count }, (_, index) => ({
    code: `${seed}${index.toString().padStart(12, "0")}`,
    description: `Synthetic CAByS row ${seed}-${index}`,
    rate: "13.00",
    isService: false,
    status: "",
    categories: ["Synthetic"],
  }));
}

describeDatabase("ingestCabysSnapshot", () => {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
    );
  }
  const { db, close } = createDatabase(databaseUrl);
  afterAll(() => close());

  beforeEach(async () => {
    // Total reset: see testing/cabys-reset.
    await resetCabysCoupledTables(db);
  });

  test("writes a version and all its codes", async () => {
    const result = await ingestCabysSnapshot(db, input());

    expect(result.alreadyIngested).toBe(false);
    expect(result.codeCount).toBe(5);

    const codes = await db
      .select()
      .from(cabysCodes)
      .where(eq(cabysCodes.versionId, result.versionId));
    expect(codes).toHaveLength(5);
  });

  test("a new version is inactive until activated", async () => {
    const { versionId } = await ingestCabysSnapshot(db, input());

    const [before] = await db
      .select()
      .from(cabysCatalogVersions)
      .where(eq(cabysCatalogVersions.id, versionId));
    expect(before!.active).toBe(false);

    await activateCabysVersion(db, versionId);

    const [after] = await db
      .select()
      .from(cabysCatalogVersions)
      .where(eq(cabysCatalogVersions.id, versionId));
    expect(after!.active).toBe(true);
  });

  test("re-ingesting the same checksum is a no-op, not a duplicate", async () => {
    const first = await ingestCabysSnapshot(db, input());
    const second = await ingestCabysSnapshot(db, input());

    expect(second.alreadyIngested).toBe(true);
    expect(second.versionId).toBe(first.versionId);
    expect(await db.select().from(cabysCodes)).toHaveLength(5);
  });

  test("the result carries the STORED effectiveFrom, for both a fresh ingest and a replay", async () => {
    const first = await ingestCabysSnapshot(db, input({ effectiveFrom: "2026-01-01" }));
    expect(first.effectiveFrom).toBe("2026-01-01");

    const replay = await ingestCabysSnapshot(db, input({ effectiveFrom: "2026-01-01" }));
    expect(replay.effectiveFrom).toBe("2026-01-01");
  });

  // The exact scenario from the finding: an operator re-runs the ingest CLI
  // with a different --effective-from against a file already ingested under
  // a different date. Silently reporting "activated ... effective <whatever
  // was requested>" would be the worst possible wrong answer for a command
  // that decides what tax every future invoice derives -- refuse instead.
  test("refuses to re-ingest the same checksum under a different effective date", async () => {
    await ingestCabysSnapshot(db, input({ effectiveFrom: "2026-01-01" }));

    // `rejectionOf` rather than `.rejects.toThrow()`: the successful ingest
    // above already ran a real `db.transaction()` against this connection,
    // and that leaves `.rejects` unable to settle for the rest of this test.
    // See `testing/expect-rejection.ts`.
    expect(
      await rejectionOf(
        ingestCabysSnapshot(db, input({ effectiveFrom: "2026-09-01" })),
      ),
    ).toBeInstanceOf(CabysIngestError);

    // Refusing to proceed must not have touched the stored version.
    const [stored] = await db
      .select()
      .from(cabysCatalogVersions)
      .where(eq(cabysCatalogVersions.sourceSha256, "sha-january"));
    expect(stored!.effectiveFrom).toBe("2026-01-01");
  });

  test("the same mismatch refusal applies to the losing side of a concurrent race", async () => {
    const sharedSha = "sha-concurrent-mismatch";

    // Whichever call's insert wins, the other's requested effectiveFrom
    // differs from what actually got stored -- so exactly one of the two
    // must be refused, regardless of which branch (the early
    // already-exists check, or the unique-violation recovery path) it hits.
    const results = await Promise.allSettled([
      ingestCabysSnapshot(
        db,
        input({ sourceSha256: sharedSha, effectiveFrom: "2026-01-01" }),
      ),
      ingestCabysSnapshot(
        db,
        input({ sourceSha256: sharedSha, effectiveFrom: "2026-09-01" }),
      ),
    ]);

    const fulfilled = results.filter(
      (result) => result.status === "fulfilled",
    ) as PromiseFulfilledResult<IngestCabysResult>[];
    const rejected = results.filter((result) => result.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      CabysIngestError,
    );
    expect(fulfilled[0]!.value.effectiveFrom).toMatch(/^2026-(01|09)-01$/);

    const versions = await db
      .select()
      .from(cabysCatalogVersions)
      .where(eq(cabysCatalogVersions.sourceSha256, sharedSha));
    expect(versions).toHaveLength(1);
    expect(versions[0]!.effectiveFrom).toBe(fulfilled[0]!.value.effectiveFrom);
  });

  test("two concurrent ingests of the same new checksum resolve to one version, not a raw error", async () => {
    const sharedInput = input({ sourceSha256: "sha-concurrent" });

    // Both calls race against a real Postgres connection pool: neither
    // `await`s before the other starts, so both pass the pre-transaction
    // "does this checksum already exist" check before either has committed.
    // The loser must hit the unique index on `source_sha256`, not silently
    // duplicate the version.
    const [first, second] = await Promise.all([
      ingestCabysSnapshot(db, sharedInput),
      ingestCabysSnapshot(db, sharedInput),
    ]);

    expect(first.versionId).toBe(second.versionId);
    // Exactly one call won the insert race; the other must resolve to the
    // same replay outcome a sequential re-ingest would get.
    expect([first.alreadyIngested, second.alreadyIngested].sort()).toEqual([
      false,
      true,
    ]);

    const versions = await db
      .select()
      .from(cabysCatalogVersions)
      .where(eq(cabysCatalogVersions.sourceSha256, "sha-concurrent"));
    expect(versions).toHaveLength(1);

    const codes = await db
      .select()
      .from(cabysCodes)
      .where(eq(cabysCodes.versionId, first.versionId));
    expect(codes).toHaveLength(5);
  });

  test("refuses a snapshot that collapses against the previous version", async () => {
    await ingestCabysSnapshot(db, input());

    // `rejectionOf` rather than `.rejects.toThrow()`: the successful ingest
    // above already ran a real `db.transaction()`. See
    // `testing/expect-rejection.ts`.
    expect(
      await rejectionOf(
        ingestCabysSnapshot(
          db,
          input({
            sourceSha256: "sha-truncated",
            effectiveFrom: "2026-06-01",
            rows: JANUARY.slice(0, 1),
          }),
        ),
      ),
    ).toBeInstanceOf(CabysIngestError);
  });

  test("a smaller-but-plausible backfill is measured against its true chronological predecessor, not the latest version", async () => {
    // A (earliest) has 400 codes; C (latest) has 5000. Backfilling B, dated
    // between them, with 450 codes is plausible against its real predecessor
    // A (450 > 400 * 0.5) but would look like a truncated download against
    // the globally-latest version C (450 < 5000 * 0.5).
    await ingestCabysSnapshot(
      db,
      input({
        sourceUri: "fixture://synthetic-a",
        sourceSha256: "sha-synthetic-a",
        effectiveFrom: "2025-01-01",
        rows: syntheticRows(400, "1"),
      }),
    );
    await ingestCabysSnapshot(
      db,
      input({
        sourceUri: "fixture://synthetic-c",
        sourceSha256: "sha-synthetic-c",
        effectiveFrom: "2026-01-01",
        rows: syntheticRows(5000, "3"),
      }),
    );

    const backfilled = await ingestCabysSnapshot(
      db,
      input({
        sourceUri: "fixture://synthetic-b",
        sourceSha256: "sha-synthetic-b",
        effectiveFrom: "2025-06-01",
        rows: syntheticRows(450, "2"),
      }),
    );

    expect(backfilled.alreadyIngested).toBe(false);
    expect(backfilled.codeCount).toBe(450);
  });

  test("refuses an empty snapshot", async () => {
    await expect(
      ingestCabysSnapshot(db, input({ sourceSha256: "sha-empty", rows: [] })),
    ).rejects.toThrow(CabysIngestError);
  });

  test("a failed write leaves no partial version behind", async () => {
    const duplicated = [...JANUARY, JANUARY[0]!];
    // `rejectionOf` rather than `.rejects.toThrow()`: the duplicated code
    // trips a real unique-index violation inside the transaction, and that
    // matcher never settles against a real `PostgresError`. See
    // `testing/expect-rejection.ts`.
    expect(
      await rejectionOf(
        ingestCabysSnapshot(db, input({ sourceSha256: "sha-dup", rows: duplicated })),
      ),
    ).toBeInstanceOf(Error);

    expect(await db.select().from(cabysCatalogVersions)).toHaveLength(0);
    expect(await db.select().from(cabysCodes)).toHaveLength(0);
  });

  test("activating an unknown version is an error", async () => {
    await expect(
      activateCabysVersion(db, "00000000-0000-4000-8000-000000000000"),
    ).rejects.toThrow(CabysIngestError);
  });
});
