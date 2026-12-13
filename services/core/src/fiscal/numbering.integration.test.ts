import { beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import { createDatabase } from "../db/client";
import { accounts, issuerProfiles, sequences } from "../db/schema";
import type { AllocationKey } from "./numbering";
import { allocateNumbering } from "./numbering";

/**
 * Real-Postgres concurrency test for `allocateNumbering`. Gated behind
 * RUN_DATABASE_INTEGRATION_TESTS like the other DB integration tests. It proves
 * two things that a sequential / mocked test cannot:
 *
 *   1. 100 truly-concurrent allocations against the SAME sequence row produce
 *      exactly 100 distinct, gap-free, correctly-ordered consecutives — the
 *      `SELECT ... FOR UPDATE` row lock serializes them.
 *   2. A caller transaction that rolls back does NOT consume its consecutive:
 *      the next real allocation reuses it (the "rollback boundary").
 */

const accountId = "9a9a9a9a-0000-4000-8000-000000000001";
const issuerId = "9a9a9a9a-0000-4000-8000-000000000002";

// One sequence for the concurrency test, another (different terminal) for the
// rollback test, so the two never interfere.
const CONCURRENCY_KEY: AllocationKey = {
  issuerId,
  environment: "sandbox",
  branchCode: "001",
  terminalCode: "00001",
  documentType: "FE",
};
const ROLLBACK_KEY: AllocationKey = {
  issuerId,
  environment: "sandbox",
  branchCode: "001",
  terminalCode: "00002",
  documentType: "FE",
};

const IDENTIFICATION = "3101123456";
const EMISSION_DATE = new Date("2026-07-22T12:00:00Z");
// Deterministic security code so the test never depends on the CSPRNG.
const fixedSecurityCode = () => "00000000";

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true"
    ? describe
    : describe.skip;

describeDatabase(
  "fiscal numbering allocation database integration (requires migrations applied)",
  () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error(
        "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
      );
    }
    const database = createDatabase(databaseUrl);
    const db = database.db;

    const seedSequences = async () => {
      await db
        .delete(sequences)
        .where(eq(sequences.issuerId, issuerId));
      await db.insert(sequences).values([
        { ...CONCURRENCY_KEY, nextConsecutiveNumber: 1 },
        { ...ROLLBACK_KEY, nextConsecutiveNumber: 1 },
      ]);
    };

    beforeAll(async () => {
      // Fresh account + issuer the sequence rows can reference.
      await db.delete(sequences).where(eq(sequences.issuerId, issuerId));
      await db.delete(issuerProfiles).where(eq(issuerProfiles.id, issuerId));
      await db.delete(accounts).where(inArray(accounts.id, [accountId]));

      await db
        .insert(accounts)
        .values({ id: accountId, name: "Numbering Integration Account" });
      await db.insert(issuerProfiles).values({
        id: issuerId,
        accountId,
        identification: IDENTIFICATION,
        tradeName: "Numbering Integration Issuer",
        certificateP12: new TextEncoder().encode("not-a-real-cert"),
        certificatePassword: "not-a-real-password",
        active: true,
      });
    });

    test("100 concurrent allocations yield 100 distinct, gap-free, ordered consecutives", async () => {
      await seedSequences();

      const results = await Promise.all(
        Array.from({ length: 100 }, () =>
          db.transaction((tx) =>
            allocateNumbering(tx, {
              key: CONCURRENCY_KEY,
              identification: IDENTIFICATION,
              emissionDate: EMISSION_DATE,
              randomSecurityCode: fixedSecurityCode,
            }),
          ),
        ),
      );

      const consecutives = results.map((r) => r.consecutive);
      const distinct = new Set(consecutives);
      // Exactly 100 distinct values, and they are precisely 1..100 (gap-free).
      expect(distinct.size).toBe(100);
      expect([...distinct].sort((a, b) => a - b)).toEqual(
        Array.from({ length: 100 }, (_, i) => i + 1),
      );

      // No duplicate NumeroConsecutivo / Clave strings either.
      expect(new Set(results.map((r) => r.numeroConsecutivo)).size).toBe(100);
      expect(new Set(results.map((r) => r.clave)).size).toBe(100);

      // Every string is well-formed and the Clave embeds its NumeroConsecutivo.
      for (const r of results) {
        expect(r.numeroConsecutivo).toMatch(/^\d{20}$/);
        expect(r.clave).toMatch(/^\d{50}$/);
        expect(r.clave.slice(21, 41)).toBe(r.numeroConsecutivo);
      }

      // The sequence has advanced to exactly 101 (100 committed increments).
      const [row] = await db
        .select({ next: sequences.nextConsecutiveNumber })
        .from(sequences)
        .where(
          and(
            eq(sequences.issuerId, CONCURRENCY_KEY.issuerId),
            eq(sequences.environment, CONCURRENCY_KEY.environment),
            eq(sequences.branchCode, CONCURRENCY_KEY.branchCode),
            eq(sequences.terminalCode, CONCURRENCY_KEY.terminalCode),
            eq(sequences.documentType, CONCURRENCY_KEY.documentType),
          ),
        );
      expect(row?.next).toBe(101);
    });

    test("a rolled-back allocation does not consume the consecutive (rollback boundary)", async () => {
      await seedSequences();

      // Allocate inside a transaction that then throws -> the whole tx rolls
      // back, including the sequence increment.
      let allocatedInRolledBackTx: number | undefined;
      await expect(
        db.transaction(async (tx) => {
          const allocation = await allocateNumbering(tx, {
            key: ROLLBACK_KEY,
            identification: IDENTIFICATION,
            emissionDate: EMISSION_DATE,
            randomSecurityCode: fixedSecurityCode,
          });
          allocatedInRolledBackTx = allocation.consecutive;
          throw new Error("simulated snapshot-freeze failure after numbering");
        }),
      ).rejects.toThrow("simulated snapshot-freeze failure after numbering");

      expect(allocatedInRolledBackTx).toBe(1);

      // The sequence never advanced: still pointing at 1.
      const [afterRollback] = await db
        .select({ next: sequences.nextConsecutiveNumber })
        .from(sequences)
        .where(
          and(
            eq(sequences.issuerId, ROLLBACK_KEY.issuerId),
            eq(sequences.environment, ROLLBACK_KEY.environment),
            eq(sequences.branchCode, ROLLBACK_KEY.branchCode),
            eq(sequences.terminalCode, ROLLBACK_KEY.terminalCode),
            eq(sequences.documentType, ROLLBACK_KEY.documentType),
          ),
        );
      expect(afterRollback?.next).toBe(1);

      // The next committed allocation REUSES consecutive 1 rather than skipping.
      const reallocated = await db.transaction((tx) =>
        allocateNumbering(tx, {
          key: ROLLBACK_KEY,
          identification: IDENTIFICATION,
          emissionDate: EMISSION_DATE,
          randomSecurityCode: fixedSecurityCode,
        }),
      );
      expect(reallocated.consecutive).toBe(1);
      expect(reallocated.numeroConsecutivo).toBe("00100002010000000001");

      const [afterCommit] = await db
        .select({ next: sequences.nextConsecutiveNumber })
        .from(sequences)
        .where(
          and(
            eq(sequences.issuerId, ROLLBACK_KEY.issuerId),
            eq(sequences.environment, ROLLBACK_KEY.environment),
            eq(sequences.branchCode, ROLLBACK_KEY.branchCode),
            eq(sequences.terminalCode, ROLLBACK_KEY.terminalCode),
            eq(sequences.documentType, ROLLBACK_KEY.documentType),
          ),
        );
      expect(afterCommit?.next).toBe(2);
    });
  },
);
