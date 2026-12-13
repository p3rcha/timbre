import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { createDatabase } from "./client";

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true"
    ? describe
    : describe.skip;

describeDatabase(
  "pdf representation tables (requires existing migrations to be applied)",
  () => {
    test("one render is owed per invoice, ever", async () => {
      const databaseUrl = process.env.DATABASE_URL;

      if (!databaseUrl) {
        throw new Error(
          "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
        );
      }

      const database = createDatabase(databaseUrl);
      const [row] = await database.db.execute(sql`
        SELECT indexdef FROM pg_indexes
        WHERE tablename = 'representation_renders'
          AND indexdef LIKE '%UNIQUE%invoice_id%'
      `);
      expect(row).toBeDefined();
    });

    test("branding is keyed by the issuer profile it belongs to", async () => {
      const databaseUrl = process.env.DATABASE_URL;

      if (!databaseUrl) {
        throw new Error(
          "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
        );
      }

      const database = createDatabase(databaseUrl);
      const [row] = await database.db.execute(sql`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'issuer_branding' AND column_name = 'issuer_profile_id'
      `);
      expect(row).toBeDefined();
    });
  },
);
