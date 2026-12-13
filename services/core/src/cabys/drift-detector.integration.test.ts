import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  CabysHttpResponseError,
  CabysHttpTimeoutError,
  createHaciendaCabysHttpClient,
  type CabysFetch,
  type CabysHttpClient,
} from "../hacienda/cabys-client";
import { createDatabase } from "../db/client";
import {
  accounts,
  cabysCatalogVersions,
  cabysCodes,
  cabysDriftEvents,
  electronicInvoiceLines,
  electronicInvoices,
  issuerProfiles,
  projects,
} from "../db/schema";
import { detectCabysDrift } from "./drift-detector";
import { resetCabysCoupledTables } from "../testing/cabys-reset";
import { activateCabysVersion, ingestCabysSnapshot } from "./ingest";
import { parseCabysSnapshot } from "./snapshot";

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" ? describe : describe.skip;

const { db, close } = createDatabase(process.env.DATABASE_URL!);
afterAll(() => close());

const ROWS = parseCabysSnapshot(
  await Bun.file(
    new URL("../../test/fixtures/cabys/snapshot-2026-01-01.jsonl", import.meta.url),
  ).text(),
);

let versionId: string;

/**
 * Wipes the drift/catalog tables (children before parents, per the FK) and
 * ingests + activates one fresh version from the fixture. Called from a
 * `beforeEach` *inside* the `describeDatabase` block below -- not from a
 * module-level hook -- so it only ever runs when
 * RUN_DATABASE_INTEGRATION_TESTS is set. A module-level `beforeEach` would
 * belong to the file's implicit root suite and run even when every
 * `describe` under it is skipped (see `store.integration.test.ts`'s
 * `seedCatalog`, which hit the same trap in the issuer tests).
 */
async function seedVersion() {
  // Total reset: a Hacienda-gate run or another
  // suite leaves invoices pinning catalog versions, which would block a
  // catalog-only wipe with an FK error pointing nowhere near the cause.
  await resetCabysCoupledTables(db);

  const ingested = await ingestCabysSnapshot(db, {
    sourceUri: "fixture://drift",
    sourceSha256: `drift-${crypto.randomUUID()}`,
    effectiveFrom: "2026-01-01",
    rows: ROWS,
  });
  versionId = ingested.versionId;
  await activateCabysVersion(db, versionId);
}

/** Agrees with the snapshot on everything. */
const agreeing: CabysHttpClient = {
  lookup: async (code) => {
    const row = ROWS.find((r) => r.code === code);
    return row ? { code, description: row.description, rate: row.rate } : null;
  },
};

// Fixed ids for the minimal FK chain (account -> project -> issuer -> invoice
// -> line) the prioritisation test needs, to put one fixture code "on a real
// invoice". Not part of what `seedVersion` wipes, so this helper deletes its
// own rows before inserting -- otherwise re-running this file against the
// same database would collide with the fixed ids a previous run left behind.
const priorityAccountId = "88888888-0000-4000-8000-000000000001";
const priorityProjectId = "88888888-0000-4000-8000-000000000002";
const priorityIssuerId = "88888888-0000-4000-8000-000000000003";
const priorityInvoiceId = "88888888-0000-4000-8000-000000000004";

/** Deletes the fixed-id FK chain `seedBilledLine` creates, if present. */
async function clearPriorityRows() {
  await db
    .delete(electronicInvoiceLines)
    .where(eq(electronicInvoiceLines.invoiceId, priorityInvoiceId));
  await db.delete(electronicInvoices).where(eq(electronicInvoices.id, priorityInvoiceId));
  await db.delete(issuerProfiles).where(eq(issuerProfiles.id, priorityIssuerId));
  await db.delete(projects).where(eq(projects.id, priorityProjectId));
  await db.delete(accounts).where(eq(accounts.id, priorityAccountId));
}

async function seedBilledLine(code: string) {
  await clearPriorityRows();

  await db.insert(accounts).values({ id: priorityAccountId, name: "Drift Detector IT" });
  await db.insert(projects).values({
    id: priorityProjectId,
    accountId: priorityAccountId,
    name: "Drift Detector IT project",
    webhookUrl: "https://example.test/hook",
    environment: "sandbox",
    rateLimit: 1000,
  });
  await db.insert(issuerProfiles).values({
    id: priorityIssuerId,
    accountId: priorityAccountId,
    identification: "3101123456",
    tradeName: "Drift Detector IT Issuer",
    certificateP12: new TextEncoder().encode("not-a-real-cert"),
    certificatePassword: "not-a-real-password",
    active: true,
  });
  await db.insert(electronicInvoices).values({
    id: priorityInvoiceId,
    projectId: priorityProjectId,
    issuerId: priorityIssuerId,
    environment: "sandbox",
    documentType: "FE",
    branchCode: "001",
    terminalCode: "00001",
  });
  await db.insert(electronicInvoiceLines).values({
    invoiceId: priorityInvoiceId,
    numeroLinea: 1,
    codigoCabys: code,
    detalle: "Drift detector prioritisation fixture line",
    kind: "test",
    status: "test",
    montoTotalLinea: "100.00000",
    lineSnapshot: {},
  });
}

describeDatabase("detectCabysDrift", () => {
  if (!process.env.DATABASE_URL) {
    throw new Error(
      "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
    );
  }

  beforeEach(seedVersion);

  test("records nothing when the live catalog agrees", async () => {
    const report = await detectCabysDrift(db, agreeing, { versionId, limit: 10 });

    expect(report.checked).toBe(5);
    expect(report.drifted).toBe(0);
    expect(await db.select().from(cabysDriftEvents)).toHaveLength(0);
  });

  test("records a rate change", async () => {
    const drifting: CabysHttpClient = {
      lookup: async (code) =>
        code === "2312000000300"
          ? { code, description: "Harina de arroz", rate: "1.00" }
          : agreeing.lookup(code),
    };

    const report = await detectCabysDrift(db, drifting, { versionId, limit: 10 });
    expect(report.drifted).toBe(1);

    const [event] = await db.select().from(cabysDriftEvents);
    expect(event!.kind).toBe("rate_changed");
    expect(event!.code).toBe("2312000000300");
    expect(event!.snapshotRate).toBe("13.00");
    expect(event!.liveRate).toBe("1.00");
  });

  test("records a code that has vanished upstream", async () => {
    const missing: CabysHttpClient = {
      lookup: async (code) => (code === "2312000000300" ? null : agreeing.lookup(code)),
    };

    await detectCabysDrift(db, missing, { versionId, limit: 10 });

    const [event] = await db.select().from(cabysDriftEvents);
    expect(event!.kind).toBe("code_absent_upstream");
    expect(event!.liveRate).toBeNull();
  });

  // The load-bearing guarantee: drift is a signal, never a correction. An
  // automatic rewrite would silently change the tax on in-flight invoices.
  test("never mutates the snapshot", async () => {
    const drifting: CabysHttpClient = {
      lookup: async (code) =>
        code === "2312000000300"
          ? { code, description: "Something else entirely", rate: "1.00" }
          : agreeing.lookup(code),
    };

    await detectCabysDrift(db, drifting, { versionId, limit: 10 });

    const [row] = await db
      .select()
      .from(cabysCodes)
      .where(eq(cabysCodes.code, "2312000000300"));
    expect(row!.rate).toBe("13.00");
    expect(row!.description).toBe("Harina de arroz");
  });

  test("honours the limit so a sweep stays rate-limited", async () => {
    const report = await detectCabysDrift(db, agreeing, { versionId, limit: 2 });
    expect(report.checked).toBe(2);
  });

  test("does not re-record an unresolved finding on the next sweep", async () => {
    const drifting: CabysHttpClient = {
      lookup: async (code) =>
        code === "2312000000300"
          ? { code, description: "Harina de arroz", rate: "1.00" }
          : agreeing.lookup(code),
    };

    await detectCabysDrift(db, drifting, { versionId, limit: 10 });
    await detectCabysDrift(db, drifting, { versionId, limit: 10 });

    expect(await db.select().from(cabysDriftEvents)).toHaveLength(1);
  });

  // The dedupe key includes `kind` on purpose: an unresolved
  // code_absent_upstream (e.g. from a transient false report before the
  // client's throw-on-failure fix, or a code Hacienda genuinely dropped and
  // no one has resolved yet) must never hide a later, different fact --
  // that the same code's rate has also changed. Both are true and an
  // operator needs to see both, not just whichever was recorded first.
  test("a genuine rate_changed is not masked by an unresolved code_absent_upstream for the same code", async () => {
    const code = "2312000000300";

    const missing: CabysHttpClient = {
      lookup: async (c) => (c === code ? null : agreeing.lookup(c)),
    };
    await detectCabysDrift(db, missing, { versionId, limit: 10 });

    const afterFirstSweep = await db.select().from(cabysDriftEvents);
    expect(afterFirstSweep).toHaveLength(1);
    expect(afterFirstSweep[0]!.kind).toBe("code_absent_upstream");

    const driftingRate: CabysHttpClient = {
      lookup: async (c) =>
        c === code
          ? { code: c, description: "Harina de arroz", rate: "1.00" }
          : agreeing.lookup(c),
    };
    await detectCabysDrift(db, driftingRate, { versionId, limit: 10 });

    const events = await db.select().from(cabysDriftEvents);
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.kind).sort()).toEqual([
      "code_absent_upstream",
      "rate_changed",
    ]);
  });

  // Not in the brief's snippet -- added per the task's "Known soft spot":
  // prove the priority ordering actually does something, since every test
  // above would pass even under plain code-ascending order. "9312001000000"
  // sorts LAST among the fixture's five codes (highest leading digit), so
  // with limit=1 it is only the code checked if billed codes really do sort
  // before the rest.
  test("prioritises codes billed on real invoices over the long tail", async () => {
    const billedCode = "9312001000000";
    await seedBilledLine(billedCode);

    const queried: string[] = [];
    const spying: CabysHttpClient = {
      lookup: async (code) => {
        queried.push(code);
        return agreeing.lookup(code);
      },
    };

    const report = await detectCabysDrift(db, spying, { versionId, limit: 1 });

    expect(report.checked).toBe(1);
    expect(queried).toEqual([billedCode]);
  });

  // Without a cursor a bounded sweep re-checks the prioritized head forever
  // and the tail is never reached. Feeding
  // `nextTailAfter` back in must walk every unbilled code exactly once and
  // then signal exhaustion so the runner wraps around.
  test("walks the whole catalog across sweeps via the tail cursor", async () => {
    // A prioritisation test earlier in this file leaves a billed line behind;
    // this test needs the unbilled baseline.
    await clearPriorityRows();

    const queried: string[] = [];
    const spying: CabysHttpClient = {
      lookup: async (code) => {
        queried.push(code);
        return agreeing.lookup(code);
      },
    };

    const first = await detectCabysDrift(db, spying, { versionId, limit: 2 });
    expect(first.checked).toBe(2);
    expect(first.nextTailAfter).toBe("2312000000300");

    const second = await detectCabysDrift(db, spying, {
      versionId,
      limit: 2,
      tailAfter: first.nextTailAfter!,
    });
    expect(second.checked).toBe(2);
    expect(second.nextTailAfter).toBe("7331100000000");

    const third = await detectCabysDrift(db, spying, {
      versionId,
      limit: 2,
      tailAfter: second.nextTailAfter!,
    });
    expect(third.checked).toBe(1);
    expect(third.nextTailAfter).toBeNull();

    expect(queried.sort()).toEqual([
      "0111101000200",
      "2312000000300",
      "4233201000000",
      "7331100000000",
      "9312001000000",
    ]);
  });

  // The cursor only bounds the long tail. Billed codes are the urgent set:
  // they are re-checked even when the cursor already sits past them, because
  // a rate that moved under a code billed daily matters more than sweep
  // economy.
  test("checks billed codes even when the cursor sits past them", async () => {
    const billedCode = "9312001000000";
    await seedBilledLine(billedCode);

    const queried: string[] = [];
    const spying: CabysHttpClient = {
      lookup: async (code) => {
        queried.push(code);
        return agreeing.lookup(code);
      },
    };

    const report = await detectCabysDrift(db, spying, {
      versionId,
      limit: 5,
      tailAfter: billedCode,
    });

    expect(report.checked).toBe(1);
    expect(queried).toEqual([billedCode]);
    expect(report.nextTailAfter).toBeNull();
  });

  describe("through the real HTTP client", () => {
    /** The fixture's rows as Hacienda's origin serves them. */
    function originAnswer(code: string): Response {
      const row = ROWS.find((r) => r.code === code);
      const body = row
        ? [
            {
              codigo: code,
              descripcion: row.description,
              impuesto: Number(row.rate),
            },
          ]
        : [];
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-origin-app": "api.hacienda.go.cr",
        },
      });
    }

    /**
     * A client whose transport answers `failingCode` with `failure` and every
     * other code as the origin would, recording which codes were requested.
     */
    function clientFailingOn(
      failingCode: string,
      failure: () => Promise<Response>,
      timeoutMs = 1_000,
    ) {
      const requested: string[] = [];
      const fetchImpl: CabysFetch = async (input) => {
        const code = new URL(input).searchParams.get("codigo")!;
        requested.push(code);
        return code === failingCode ? failure() : originAnswer(code);
      };
      const client = createHaciendaCabysHttpClient({
        baseUrl: "https://api.hacienda.go.cr/fe/cabys",
        timeoutMs,
        fetch: fetchImpl,
      });
      return { client, requested };
    }

    const FAILING_CODE = "2312000000300";
    const CODES_IN_ORDER = [
      "0111101000200",
      "2312000000300",
      "4233201000000",
      "7331100000000",
      "9312001000000",
    ];

    test("a 404 still records code_absent_upstream", async () => {
      const { client } = clientFailingOn(FAILING_CODE, async () =>
        new Response("", { status: 404 }),
      );

      const report = await detectCabysDrift(db, client, { versionId, limit: 10 });

      expect(report.checked).toBe(5);
      expect(report.drifted).toBe(1);
      const events = await db.select().from(cabysDriftEvents);
      expect(events).toHaveLength(1);
      expect(events[0]!.code).toBe(FAILING_CODE);
      expect(events[0]!.kind).toBe("code_absent_upstream");
    });

    // TIMBRE-CORE-2. No code draws a 400 from Hacienda; the one that exists is
    // the edge refusing the request. Skipping the code would report a healthy
    // sweep over codes that were never checked, so the sweep stops, records
    // nothing for that code, and the error says which code and who answered.
    test("an edge 400 aborts the sweep and records no finding for the code", async () => {
      const { client, requested } = clientFailingOn(FAILING_CODE, async () =>
        new Response(
          JSON.stringify({
            code: 400,
            status: "Bad Request, please review your request and try again",
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
      );

      const failure = detectCabysDrift(db, client, { versionId, limit: 10 });

      await expect(failure).rejects.toBeInstanceOf(CabysHttpResponseError);
      await expect(failure).rejects.toMatchObject({
        cabysCode: FAILING_CODE,
        status: 400,
        servedBy: "edge",
      });
      expect(requested).toEqual(CODES_IN_ORDER.slice(0, 2));
      expect(await db.select().from(cabysDriftEvents)).toHaveLength(0);
    });

    test("a 5xx aborts the sweep instead of recording a false absence", async () => {
      const { client, requested } = clientFailingOn(FAILING_CODE, async () =>
        new Response("", {
          status: 503,
          headers: { "x-origin-app": "api.hacienda.go.cr" },
        }),
      );

      const failure = detectCabysDrift(db, client, { versionId, limit: 10 });

      await expect(failure).rejects.toMatchObject({
        cabysCode: FAILING_CODE,
        status: 503,
        servedBy: "origin",
      });
      expect(requested).toEqual(CODES_IN_ORDER.slice(0, 2));
      expect(await db.select().from(cabysDriftEvents)).toHaveLength(0);
    });

    test("a rate limit aborts the sweep", async () => {
      const { client, requested } = clientFailingOn(FAILING_CODE, async () =>
        new Response("", {
          status: 429,
          headers: { "x-origin-app": "api.hacienda.go.cr" },
        }),
      );

      await expect(
        detectCabysDrift(db, client, { versionId, limit: 10 }),
      ).rejects.toMatchObject({ status: 429 });
      expect(requested).toEqual(CODES_IN_ORDER.slice(0, 2));
      expect(await db.select().from(cabysDriftEvents)).toHaveLength(0);
    });

    test("a timeout aborts the sweep", async () => {
      const { client, requested } = clientFailingOn(
        FAILING_CODE,
        () => new Promise<Response>(() => {}),
        20,
      );

      await expect(
        detectCabysDrift(db, client, { versionId, limit: 10 }),
      ).rejects.toBeInstanceOf(CabysHttpTimeoutError);
      expect(requested).toEqual(CODES_IN_ORDER.slice(0, 2));
      expect(await db.select().from(cabysDriftEvents)).toHaveLength(0);
    });

    test("a non-JSON 200 aborts the sweep", async () => {
      const { client } = clientFailingOn(FAILING_CODE, async () =>
        new Response("<html>challenge</html>", { status: 200 }),
      );

      await expect(
        detectCabysDrift(db, client, { versionId, limit: 10 }),
      ).rejects.toMatchObject({ cabysCode: FAILING_CODE, status: 200 });
      expect(await db.select().from(cabysDriftEvents)).toHaveLength(0);
    });
  });
});
