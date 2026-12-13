/**
 * The failure driver.
 *
 *   docker compose -f compose.yaml -f compose.load.yaml up -d
 *   docker compose -f compose.yaml -f compose.load.yaml run --rm chaos
 *
 * ## What it is for
 *
 * The load driver asks "does numbering hold when many clients contend". This
 * one asks "does the pipeline hold when Hacienda misbehaves", which is a
 * different question with a different worst case. The worst case here is a
 * DUPLICATE FISCAL FILING: a submission whose fate is unknown, re-POSTed blind.
 *
 * `reception-client.ts` exists largely to prevent that, and its rule is subtle
 * enough to be worth attacking from the outside rather than only from its own
 * unit tests:
 *
 *   - a 5xx where Hacienda KEPT the document  → query finds it → never re-POST
 *   - a 5xx where Hacienda kept NOTHING       → query 404s    → exactly one re-POST
 *
 * The two are indistinguishable to the client at the moment of failure. The
 * stub can produce them separately (`submitErrorRate` vs `submitLostRate`), so
 * each scenario below pins the behaviour the client must show for its case, and
 * every scenario ends with the same fiscal invariant check the load run uses.
 *
 * ## Scenarios are isolated by numbering
 *
 * Each one gets its own branch and terminal, so a scenario's sequence gaps and
 * collisions are its own and cannot be blamed on its neighbours.
 *
 * ## On retry timing
 *
 * The scenarios that go through the worker's retry budget are slow: the default
 * backoff is 5 s base, exponential with jitter. That backoff is left ALONE —
 * shortening it would change the thing under test — so those scenarios simply
 * wait, bounded by `CHAOS_SETTLE_TIMEOUT_MS`. What is under test is the
 * CLASSIFICATION (which failures are retryable, which are terminal, and that
 * the budget is bounded), and that survives the wait unchanged.
 */

import { mkdir } from "node:fs/promises";

import { and, eq } from "drizzle-orm";

import { activateCabysVersion, ingestCabysSnapshot } from "../src/cabys/ingest";
import { parseCabysSnapshot } from "../src/cabys/snapshot";
import { createDatabase } from "../src/db/client";
import { branches, cabysCatalogVersions, electronicInvoices, sequences } from "../src/db/schema";
import {
  checkFiscalInvariants,
  type InvariantViolation,
  type LoadInvoiceRow,
} from "../src/loadtest/invariants";
import { generateLoadCertificate } from "../src/testing/load-certificate";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") throw new Error(`${name} is required`);
  return value;
}

function integer(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a number`);
  return Math.trunc(parsed);
}

const config = {
  apiBaseUrl: required("TIMBRE_API_BASE_URL"),
  apiKey: required("TIMBRE_API_KEY"),
  databaseUrl: required("DATABASE_URL"),
  stubBaseUrl: required("HACIENDA_STUB_BASE_URL"),
  reportDir: process.env.CHAOS_REPORT_DIR ?? "/app/load-runs",
  perScenario: integer("CHAOS_DOCUMENTS", 12),
  concurrency: integer("CHAOS_CONCURRENCY", 4),
  settleTimeoutMs: integer("CHAOS_SETTLE_TIMEOUT_MS", 300_000),
  issuerId: process.env.LOCAL_ISSUER_ID ?? "22222222-2222-4222-8222-222222222222",
  // Compose always sets the variable, empty when unset, so an empty string has
  // to mean "all" -- otherwise a default run asks for a scenario named "".
  onlyScenario:
    process.env.CHAOS_ONLY === undefined || process.env.CHAOS_ONLY.trim() === ""
      ? undefined
      : process.env.CHAOS_ONLY.trim(),
} as const;

const startedAt = new Date();
const runId = `chaos-${startedAt.toISOString().replace(/[:.]/g, "-")}`;

function log(message: string, context: Record<string, unknown> = {}): void {
  console.info(JSON.stringify({ at: new Date().toISOString(), message, ...context }));
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

/** Every knob the stub understands; a scenario sets the ones it needs. */
type StubPolicyPatch = Record<string, number | null>;

interface ScenarioOutcome {
  statusCounts: Record<string, number>;
  invoices: LoadInvoiceRow[];
  stubDelta: Record<string, number>;
  settled: boolean;
}

interface Scenario {
  name: string;
  /** One sentence for the report, saying what real failure this stands for. */
  premise: string;
  branchCode: string;
  terminalCode: string;
  /** Applied before the documents are issued. */
  policy: StubPolicyPatch;
  /**
   * Lift the fault once the stub has served this many submissions.
   *
   * A fault that never lifts can only prove the retry budget is bounded;
   * lifting it proves the pipeline comes back. Counted in SUBMISSIONS rather
   * than milliseconds because the create call returns at enqueue time, so any
   * wall-clock guess races the worker -- and losing that race means lifting the
   * fault before it ever fired.
   */
  liftAfterSubmissions?: number;
  /** Extra settling time after the lift, for faults that need a beat. */
  liftGraceMs?: number;
  /** What must be true afterwards, beyond the shared fiscal invariants. */
  expect(outcome: ScenarioOutcome): string[];
}

const ALL_TERMINAL = ["accepted", "rejected", "permanent_error"];

/**
 * Sentinel meaning "once every document in this scenario has been submitted
 * at least once". Resolved against `CHAOS_DOCUMENTS` at run time, so changing
 * the document count cannot leave a scenario waiting for submissions that will
 * never arrive.
 */
const LIFT_AFTER_ALL_SUBMITTED = -1;

function expectAll(
  outcome: ScenarioOutcome,
  status: string,
  total: number,
): string[] {
  const failures: string[] = [];
  const actual = outcome.statusCounts[status] ?? 0;
  if (actual !== total) {
    failures.push(
      `expected all ${total} documents to end \`${status}\`, got ${actual} ` +
        `(${JSON.stringify(outcome.statusCounts)})`,
    );
  }
  return failures;
}

const SCENARIOS: Scenario[] = [
  {
    name: "submission-5xx-document-held",
    premise:
      "Hacienda received the document and then failed to say so. The client must query, find it, and NEVER re-POST -- a re-POST here is a duplicate fiscal filing.",
    branchCode: "920",
    terminalCode: "92001",
    // Deliberately never lifted. This fault is survivable indefinitely: the
    // client queries, finds the document Hacienda kept, and stops. If it needed
    // a calm Hacienda to finish, that would itself be the defect.
    policy: { submitErrorRate: 1 },
    expect(outcome) {
      const failures = expectAll(outcome, "accepted", config.perScenario);
      // The stub records every POST, so a second one for any clave is visible.
      if ((outcome.stubDelta.submitLost ?? 0) !== 0) {
        failures.push(
          `the stub reported losing ${outcome.stubDelta.submitLost} submission(s); this ` +
            `scenario is supposed to lose none, so the policy did not apply`,
        );
      }
      if ((outcome.stubDelta.submitErrored ?? 0) < config.perScenario) {
        failures.push(
          `expected at least ${config.perScenario} errored submissions, got ` +
            `${outcome.stubDelta.submitErrored ?? 0}: the fault never fired`,
        );
      }
      return failures;
    },
  },
  {
    name: "submission-lost",
    premise:
      "Hacienda never received the document. The query 404s, which is the ONLY definitive 'no record' answer, and exactly one confirmed-safe re-POST is correct.",
    branchCode: "921",
    terminalCode: "92101",
    // Lifted once every document has been POSTed and dropped at least once,
    // otherwise the worker just burns its retry budget against a Hacienda that
    // never keeps anything.
    policy: { submitLostRate: 1 },
    liftAfterSubmissions: LIFT_AFTER_ALL_SUBMITTED,
    expect(outcome) {
      const failures = expectAll(outcome, "accepted", config.perScenario);
      if ((outcome.stubDelta.submitLost ?? 0) < config.perScenario) {
        failures.push(
          `expected at least ${config.perScenario} lost submissions, got ` +
            `${outcome.stubDelta.submitLost ?? 0}: the fault never fired`,
        );
      }
      return failures;
    },
  },
  {
    name: "throttled-with-retry-after",
    premise:
      "Hacienda rate-limits the submission and says for how long. A 429 is retryable and must not consume the document's fiscal standing.",
    branchCode: "922",
    terminalCode: "92201",
    policy: { submitThrottleRate: 1, retryAfterSeconds: 1 },
    liftAfterSubmissions: LIFT_AFTER_ALL_SUBMITTED,
    expect: (outcome) => expectAll(outcome, "accepted", config.perScenario),
  },
  {
    name: "throttled-without-retry-after",
    premise:
      "The same, with no Retry-After header. Hacienda sends both shapes, and the client must back off on its own rather than hammering.",
    branchCode: "923",
    terminalCode: "92301",
    policy: { submitThrottleRate: 1, retryAfterSeconds: null },
    liftAfterSubmissions: LIFT_AFTER_ALL_SUBMITTED,
    expect: (outcome) => expectAll(outcome, "accepted", config.perScenario),
  },
  {
    name: "hacienda-rejects",
    premise:
      "Hacienda returns a `rechazado` verdict. That is a TERMINAL fiscal answer: the document must settle rejected and must never be resubmitted automatically.",
    branchCode: "924",
    terminalCode: "92401",
    policy: { rejectRate: 1 },
    expect(outcome) {
      const failures = expectAll(outcome, "rejected", config.perScenario);
      const submissions = outcome.stubDelta.submissions ?? 0;
      if (submissions > config.perScenario) {
        failures.push(
          `a rejection was retried: ${submissions} submissions for ${config.perScenario} ` +
            `documents. A terminal verdict must never be resubmitted.`,
        );
      }
      return failures;
    },
  },
  {
    name: "slow-query-then-recovery",
    premise:
      "Hacienda is up but answering the status query with 5xx. The document is filed; only our knowledge of its fate is delayed, so it must poll rather than resubmit.",
    branchCode: "925",
    terminalCode: "92501",
    policy: { queryErrorRate: 1, processingQueries: 1 },
    liftAfterSubmissions: LIFT_AFTER_ALL_SUBMITTED,
    liftGraceMs: 1_000,
    expect(outcome) {
      const failures = expectAll(outcome, "accepted", config.perScenario);
      const submissions = outcome.stubDelta.submissions ?? 0;
      if (submissions > config.perScenario) {
        failures.push(
          `a failing QUERY caused a resubmission: ${submissions} submissions for ` +
            `${config.perScenario} documents. A query says nothing about whether the ` +
            `document was received.`,
        );
      }
      return failures;
    },
  },
];

/** Everything back to a Hacienda that behaves, between scenarios. */
const CALM: StubPolicyPatch = {
  latencyMs: 0,
  submitThrottleRate: 0,
  submitLostRate: 0,
  submitErrorRate: 0,
  queryErrorRate: 0,
  registryUnknownRate: 0,
  registryErrorRate: 0,
  rejectRate: 0,
  processingQueries: 1,
  retryAfterSeconds: null,
};

// ---------------------------------------------------------------------------
// Plumbing
// ---------------------------------------------------------------------------

async function api(path: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${config.apiBaseUrl}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${config.apiKey}`,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    /* the raw text is the diagnostic */
  }
  return { status: response.status, body };
}

async function setPolicy(patch: StubPolicyPatch): Promise<void> {
  const response = await fetch(`${config.stubBaseUrl}/__control`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!response.ok) {
    // A control call the stub refused means the fault was never injected, and
    // a scenario that reports success on an uninjected fault is worse than no
    // scenario at all.
    throw new Error(
      `stub refused the policy ${JSON.stringify(patch)}: ${response.status} ${await response.text()}`,
    );
  }
}

async function stubStats(): Promise<Record<string, number>> {
  const response = await fetch(`${config.stubBaseUrl}/__stats`);
  return (await response.json()) as Record<string, number>;
}

/**
 * The per-clave POST/lost ledger the resubmission invariant is adjudicated on.
 *
 * Throws rather than degrading. This function once parsed a 404 body straight
 * into a "ledger", which made the single most important check in the suite --
 * did we file anything twice -- pass over no data at all. An invariant that
 * could not be evaluated must fail the run, never quietly hold.
 */
async function stubLedger(): Promise<Record<string, { posts: number; lost: number; refused: number }>> {
  const response = await fetch(`${config.stubBaseUrl}/__submissions`);
  if (!response.ok) {
    throw new Error(
      `the stub could not supply the submission ledger (HTTP ${response.status}): ` +
        `the no-duplicate-filing invariant cannot be evaluated, so this run proves nothing`,
    );
  }
  return (await response.json()) as Record<string, { posts: number; lost: number; refused: number }>;
}

/**
 * Waits until the stub has actually served `count` submissions beyond `baseline`.
 *
 * Lifting a fault on a timer was wrong and silently so: the create call returns
 * as soon as the invoice is enqueued, so a `liftAfterMs` of anything short
 * restored a calm Hacienda BEFORE the worker ever submitted, and the scenario
 * reported success over a fault that never fired. Waiting on the stub's own
 * counter makes the fault window depend on what happened, not on a guess about
 * how fast the worker is.
 */
async function waitForSubmissions(baseline: number, count: number): Promise<boolean> {
  const deadline = Date.now() + config.settleTimeoutMs;
  for (;;) {
    const now = await stubStats();
    if ((now.submissions ?? 0) - baseline >= count) return true;
    if (Date.now() > deadline) return false;
    await Bun.sleep(500);
  }
}

const EMISOR = {
  nombre: "Timbre Soluciones Fiscales SA",
  identificacion: { tipo: "02", numero: "3101123456" },
  ubicacion: { provincia: "1", canton: "01", distrito: "01", otrasSenas: "Avenida central" },
  correoElectronico: ["facturas@timbrecr.com"],
};

const RECEPTOR = {
  nombre: "Comercializadora El Sol SA",
  identificacion: { tipo: "02", numero: "3101987654" },
  ubicacion: { provincia: "1", canton: "02", distrito: "03", otrasSenas: "Del parque" },
  correoElectronico: "pagos@elsol.cr",
};

function invoiceBody(scenario: Scenario, index: number): unknown {
  return {
    issuerId: config.issuerId,
    branchCode: scenario.branchCode,
    terminalCode: scenario.terminalCode,
    documentType: "FE",
    finalize: true,
    invoice: {
      proveedorSistemas: "3101123456",
      codigoActividadEmisor: "620100",
      emisor: EMISOR,
      receptor: RECEPTOR,
      condicionVenta: "01",
      lines: [
        {
          lineNumber: 1,
          cabys: "2312000000300",
          detail: `Harina de arroz (${scenario.name} ${index})`,
          quantity: "1.000",
          unitOfMeasure: "Unid",
          unitPrice: "5000.00000",
        },
      ],
    },
  };
}

/** The branch row this run already created on an earlier pass, if any. */
async function findBranchId(
  db: ReturnType<typeof createDatabase>["db"],
  code: string,
): Promise<string | undefined> {
  const [row] = await db
    .select({ id: branches.id })
    .from(branches)
    .where(and(eq(branches.issuerId, config.issuerId), eq(branches.code, code)));
  return row?.id;
}

async function ensureNumbering(
  db: ReturnType<typeof createDatabase>["db"],
  scenario: Scenario,
): Promise<void> {
  const branch = await api("/core/v1/issuers/branches", {
    method: "POST",
    body: JSON.stringify({ code: scenario.branchCode, name: `Chaos ${scenario.name}` }),
  });
  let branchId: string | undefined;
  if (branch.status === 201) branchId = (branch.body as { id: string }).id;
  else if (branch.status === 409) {
    // There is no list-branches endpoint, so a re-run reads the id it already
    // created straight from the table. Registration itself still goes through
    // the API, because provisioning the sequences is what is being relied on.
    branchId = await findBranchId(db, scenario.branchCode);
  }
  if (branchId === undefined) {
    throw new Error(
      `could not resolve branch ${scenario.branchCode}: create returned ${branch.status} ` +
        `and no row with that code exists`,
    );
  }
  const terminal = await api(`/core/v1/issuers/branches/${branchId}/terminals`, {
    method: "POST",
    body: JSON.stringify({ code: scenario.terminalCode, name: `Chaos ${scenario.name}` }),
  });
  if (terminal.status !== 201 && terminal.status !== 409) {
    throw new Error(`could not register terminal ${scenario.terminalCode}: ${terminal.status}`);
  }
}

async function settle(
  db: ReturnType<typeof createDatabase>["db"],
  scenario: Scenario,
): Promise<boolean> {
  const began = Date.now();
  for (;;) {
    const rows = await db
      .select({ status: electronicInvoices.status })
      .from(electronicInvoices)
      .where(eq(electronicInvoices.branchCode, scenario.branchCode));
    const pending = rows.filter((row) => !ALL_TERMINAL.includes(row.status)).length;
    if (pending === 0 && rows.length > 0) return true;
    if (Date.now() - began > config.settleTimeoutMs) {
      log("scenario did not settle", { scenario: scenario.name, pending });
      return false;
    }
    await Bun.sleep(2000);
  }
}

// ---------------------------------------------------------------------------
// One scenario
// ---------------------------------------------------------------------------

interface ScenarioReport {
  name: string;
  premise: string;
  policy: StubPolicyPatch;
  documentsIssued: number;
  createRefusals: number;
  statusCounts: Record<string, number>;
  stubDelta: Record<string, number>;
  settled: boolean;
  expectationFailures: string[];
  violations: InvariantViolation[];
  passed: boolean;
}

async function runScenario(
  db: ReturnType<typeof createDatabase>["db"],
  scenario: Scenario,
): Promise<ScenarioReport> {
  log("scenario starting", { scenario: scenario.name, policy: scenario.policy });

  await ensureNumbering(db, scenario);
  await setPolicy(CALM);
  await setPolicy(scenario.policy);

  const before = await stubStats();

  // Rows a previous run of this scenario left on the same branch. The fiscal
  // invariants are still checked over ALL of them -- a gap or a collision
  // spanning two runs is just as real, and the sequence counter covers both --
  // but the scenario's own expectations ("all 12 accepted") are counted over
  // this run's rows only.
  const preexisting = new Set(
    (
      await db
        .select({ id: electronicInvoices.id })
        .from(electronicInvoices)
        .where(eq(electronicInvoices.branchCode, scenario.branchCode))
    ).map((row) => row.id),
  );

  // Issue under the fault.
  let refusals = 0;
  let issued = 0;
  let next = 0;
  await Promise.all(
    Array.from({ length: config.concurrency }, async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= config.perScenario) return;
        const result = await api("/core/v1/invoices", {
          method: "POST",
          body: JSON.stringify(invoiceBody(scenario, index)),
        });
        if (result.status >= 200 && result.status < 300) issued += 1;
        else {
          refusals += 1;
          log("create refused during chaos", {
            scenario: scenario.name,
            status: result.status,
            body: result.body,
          });
        }
      }
    }),
  );

  if (scenario.liftAfterSubmissions !== undefined) {
    const target =
      scenario.liftAfterSubmissions === LIFT_AFTER_ALL_SUBMITTED
        ? config.perScenario
        : scenario.liftAfterSubmissions;
    const fired = await waitForSubmissions(before.submissions ?? 0, target);
    if (!fired) {
      log("the fault never reached the submission count before the timeout", {
        scenario: scenario.name,
        expected: target,
      });
    }
    if (scenario.liftGraceMs !== undefined) await Bun.sleep(scenario.liftGraceMs);
    log("lifting the fault", { scenario: scenario.name });
    await setPolicy(CALM);
  }

  const settled = await settle(db, scenario);

  const invoices = await db
    .select({
      id: electronicInvoices.id,
      documentType: electronicInvoices.documentType,
      environment: electronicInvoices.environment,
      branchCode: electronicInvoices.branchCode,
      terminalCode: electronicInvoices.terminalCode,
      consecutive: electronicInvoices.consecutive,
      numeroConsecutivo: electronicInvoices.numeroConsecutivo,
      clave: electronicInvoices.clave,
      status: electronicInvoices.status,
    })
    .from(electronicInvoices)
    .where(eq(electronicInvoices.branchCode, scenario.branchCode));

  const sequenceRows = await db
    .select({
      environment: sequences.environment,
      branchCode: sequences.branchCode,
      terminalCode: sequences.terminalCode,
      documentType: sequences.documentType,
      nextConsecutiveNumber: sequences.nextConsecutiveNumber,
    })
    .from(sequences)
    .where(eq(sequences.branchCode, scenario.branchCode));

  const after = await stubStats();
  const stubDelta = Object.fromEntries(
    Object.entries(after).map(([key, value]) => [key, value - (before[key] ?? 0)]),
  );

  // Scoped to THIS scenario's claves, so a neighbour's resubmissions cannot be
  // charged to it.
  const ledger = await stubLedger();
  const ourClaves = new Set(
    invoices.map((row) => row.clave).filter((c): c is string => c !== null),
  );
  const submissionsByClave: Record<string, number> = {};
  const lostByClave: Record<string, number> = {};
  const refusedByClave: Record<string, number> = {};
  for (const [clave, record] of Object.entries(ledger)) {
    if (!ourClaves.has(clave)) continue;
    submissionsByClave[clave] = record.posts;
    lostByClave[clave] = record.lost;
    refusedByClave[clave] = record.refused;
  }

  const fresh = invoices.filter((row) => !preexisting.has(row.id));
  const statusCounts: Record<string, number> = {};
  for (const row of fresh) statusCounts[row.status] = (statusCounts[row.status] ?? 0) + 1;

  const outcome: ScenarioOutcome = { statusCounts, invoices: fresh, stubDelta, settled };

  const violations = checkFiscalInvariants({
    invoices,
    sequences: sequenceRows,
    drained: settled,
    submissionsByClave,
    lostByClave,
    refusedByClave,
  });
  const expectationFailures = scenario.expect(outcome);

  const report: ScenarioReport = {
    name: scenario.name,
    premise: scenario.premise,
    policy: scenario.policy,
    documentsIssued: issued,
    createRefusals: refusals,
    statusCounts,
    stubDelta,
    settled,
    expectationFailures,
    violations,
    passed: violations.length === 0 && expectationFailures.length === 0 && settled,
  };

  log("scenario finished", {
    scenario: scenario.name,
    passed: report.passed,
    statusCounts,
    violations: violations.length,
    expectationFailures: expectationFailures.length,
  });

  return report;
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function renderChaosReport(reports: ScenarioReport[]): string {
  const passed = reports.every((report) => report.passed);
  const lines: string[] = [];

  lines.push(`# Chaos run ${runId}`);
  lines.push(
    passed
      ? `**PASSED.** Every injected Hacienda failure was survived without a fiscal invariant breaking and without a duplicate filing.`
      : `**FAILED.** ${reports.filter((r) => !r.passed).length} of ${reports.length} scenarios did not hold.`,
  );

  lines.push(`## Scenarios\n`);
  lines.push(`| scenario | verdict | documents | outcome |`);
  lines.push(`| --- | --- | --- | --- |`);
  for (const report of reports) {
    const outcome = Object.entries(report.statusCounts)
      .map(([status, count]) => `${count} ${status}`)
      .join(", ");
    lines.push(
      `| \`${report.name}\` | ${report.passed ? "pass" : "**FAIL**"} | ${report.documentsIssued} | ${outcome || "-"} |`,
    );
  }

  for (const report of reports) {
    lines.push(`\n## ${report.name}\n`);
    lines.push(`${report.premise}\n`);
    lines.push(`Stub policy: \`${JSON.stringify(report.policy)}\`\n`);

    if (report.violations.length > 0) {
      lines.push(`### Fiscal invariants violated\n`);
      for (const violation of report.violations) {
        lines.push(`- **${violation.invariant}** — ${violation.detail}`);
      }
      lines.push("");
    }
    if (report.expectationFailures.length > 0) {
      lines.push(`### Scenario expectations not met\n`);
      for (const failure of report.expectationFailures) lines.push(`- ${failure}`);
      lines.push("");
    }
    if (!report.settled) {
      lines.push(`### Did not settle\n\nDocuments were still non-terminal at the timeout.\n`);
    }

    lines.push(`What the stub served for this scenario:\n`);
    lines.push("```json");
    lines.push(JSON.stringify(report.stubDelta, null, 2));
    lines.push("```");
  }

  lines.push(
    `\n---\n\nEvery failure above was injected by Timbre's own stub. Nothing in this run reached Hacienda.`,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

const CATALOG_EFFECTIVE_FROM = "2026-01-01";

async function ensureCatalog(db: ReturnType<typeof createDatabase>["db"]): Promise<void> {
  const [active] = await db
    .select({ id: cabysCatalogVersions.id })
    .from(cabysCatalogVersions)
    .where(
      and(
        eq(cabysCatalogVersions.active, true),
        eq(cabysCatalogVersions.effectiveFrom, CATALOG_EFFECTIVE_FROM),
      ),
    );
  if (active !== undefined) return;

  const rows = parseCabysSnapshot(
    await Bun.file(
      new URL("../test/fixtures/cabys/snapshot-2026-01-01.jsonl", import.meta.url),
    ).text(),
  );
  const ingested = await ingestCabysSnapshot(db, {
    sourceUri: "fixture://load-test",
    sourceSha256: "load-test-fixture-2026-01-01",
    effectiveFrom: CATALOG_EFFECTIVE_FROM,
    rows,
  });
  await activateCabysVersion(db, ingested.versionId);
}

async function ensureSigningCertificate(): Promise<void> {
  // See `src/testing/load-certificate.ts`: generated in-process, never on disk.
  const { pkcs12, password } = generateLoadCertificate();
  const response = await api("/core/v1/issuers/certificate", {
    method: "PUT",
    body: JSON.stringify({
      certificateBase64: Buffer.from(pkcs12).toString("base64"),
      certificatePassword: password,
    }),
  });
  if (response.status !== 200 && response.status !== 201) {
    throw new Error(`could not install the chaos signing certificate: ${response.status}`);
  }
}

async function main(): Promise<number> {
  log("chaos run starting", { runId, ...config, apiKey: "[redacted]" });

  const { db, close } = createDatabase(config.databaseUrl);
  try {
    await ensureCatalog(db);
    await ensureSigningCertificate();

    const chosen =
      config.onlyScenario === undefined
        ? SCENARIOS
        : SCENARIOS.filter((scenario) => scenario.name === config.onlyScenario);
    if (chosen.length === 0) {
      throw new Error(`no scenario named ${JSON.stringify(config.onlyScenario)}`);
    }

    const reports: ScenarioReport[] = [];
    for (const scenario of chosen) {
      reports.push(await runScenario(db, scenario));
    }

    // Leave Hacienda behaving, whatever happened: a stub left throttling would
    // break the next run for reasons that have nothing to do with it.
    await setPolicy(CALM);

    const markdown = renderChaosReport(reports);
    await mkdir(config.reportDir, { recursive: true });
    await Bun.write(
      `${config.reportDir}/${runId}.json`,
      JSON.stringify({ runId, startedAt: startedAt.toISOString(), reports }, null, 2),
    );
    await Bun.write(`${config.reportDir}/${runId}.md`, markdown);
    console.info(markdown);

    return reports.every((report) => report.passed) ? 0 : 1;
  } finally {
    await close();
  }
}

process.exit(await main());
