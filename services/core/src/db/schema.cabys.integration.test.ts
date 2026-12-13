import { afterAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { createDatabase } from "./client";
import { cabysCatalogVersions, cabysCodes } from "./schema";
import { rejectionOf } from "../testing/expect-rejection";

const { db, close } = createDatabase(process.env.DATABASE_URL!);
afterAll(() => close());

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" ? describe : describe.skip;

describeDatabase("cabys catalog schema", () => {
  if (!process.env.DATABASE_URL) {
    throw new Error(
      "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
    );
  }

  test("a version and its codes round-trip", async () => {
    const [version] = await db
      .insert(cabysCatalogVersions)
      .values({
        sourceUri: "fixture://schema-test",
        sourceSha256: `sha-${crypto.randomUUID()}`,
        effectiveFrom: "2026-01-01",
        codeCount: 1,
      })
      .returning();

    expect(version!.active).toBe(false);

    const [code] = await db
      .insert(cabysCodes)
      .values({
        versionId: version!.id,
        code: "2312000000300",
        description: "Harina de arroz",
        rate: "13.00",
        isService: false,
        categories: ["Productos alimenticios", "Productos de molinería"],
      })
      .returning();

    expect(code!.rate).toBe("13.00");
    expect(code!.status).toBe("");
    expect(code!.categories).toEqual([
      "Productos alimenticios",
      "Productos de molinería",
    ]);
  });

  test("the same source checksum cannot be ingested twice", async () => {
    const sha = `sha-${crypto.randomUUID()}`;
    const values = {
      sourceUri: "fixture://dup",
      sourceSha256: sha,
      effectiveFrom: "2026-01-01",
      codeCount: 1,
    };
    await db.insert(cabysCatalogVersions).values(values);
    expect(
      await rejectionOf(db.insert(cabysCatalogVersions).values(values)),
    ).toBeInstanceOf(Error);
  });

  test("two active versions cannot claim the same effective date", async () => {
    const base = {
      sourceUri: "fixture://active",
      effectiveFrom: "2026-02-01",
      codeCount: 1,
      active: true,
    };
    const [first] = await db
      .insert(cabysCatalogVersions)
      .values({
        ...base,
        sourceSha256: `sha-${crypto.randomUUID()}`,
      })
      .returning();

    try {
      expect(
        await rejectionOf(
          db.insert(cabysCatalogVersions).values({
            ...base,
            sourceSha256: `sha-${crypto.randomUUID()}`,
          }),
        ),
      ).toBeInstanceOf(Error);
    } finally {
      // `first` fixes `effectiveFrom` while `active: true`, so it would
      // collide with itself on a repeat run against this same database.
      // Clean it up so the test is idempotent across runs.
      await db
        .delete(cabysCatalogVersions)
        .where(eq(cabysCatalogVersions.id, first!.id));
    }
  });

  test("the catalog pin is covered by the snapshot immutability trigger", async () => {
    const rows = await db.execute(sql`
      SELECT pg_get_functiondef(oid) AS def
      FROM pg_proc
      WHERE proname = 'enforce_electronic_invoice_snapshot_immutable'
    `);
    expect(String((rows as unknown as { def: string }[])[0]!.def)).toContain(
      "cabys_catalog_version_id",
    );
  });
});
