/**
 * The load driver.
 *
 * Runs inside the load overlay:
 *
 *   docker compose -f compose.yaml -f compose.load.yaml up -d
 *   docker compose -f compose.yaml -f compose.load.yaml run --rm loadgen
 *
 * ## What it is actually measuring
 *
 * Throughput and latency are the secondary output. The primary output is
 * `src/loadtest/invariants.ts`: a run that is fast and violates one of those
 * has FAILED, and the process exits non-zero. The reason to drive load at all
 * is that the contended resource on the issuance path is a single `sequences`
 * row taken under `SELECT ... FOR UPDATE`, there is no unique index behind it,
 * and one process cannot contend with itself.
 *
 * ## Why a share of the requests are deliberately invalid
 *
 * `LOAD_REFUSAL_RATIO` mixes in creates that must be refused. They are not
 * noise: the codebase's central fiscal rule is that every refusal fires BEFORE
 * a consecutive is consumed, and the only way to catch that rule breaking under
 * concurrency is to be refusing things while the sequence is contended.
 *
 * ## What it does not do
 *
 * It does not tune anything. Worker concurrency, pool sizes and backoff
 * defaults are left exactly as the default topology has them, because a number
 * produced by a run that has never been done before is evidence, not yet a
 * reason to change a default.
 */

import { mkdir } from "node:fs/promises";

import { and, eq } from "drizzle-orm";

import { activateCabysVersion, ingestCabysSnapshot } from "../src/cabys/ingest";
import { parseCabysSnapshot } from "../src/cabys/snapshot";
import { createDatabase } from "../src/db/client";
import {
  branches,
  cabysCatalogVersions,
  electronicInvoices,
  projects,
  sequences,
} from "../src/db/schema";
import {
  checkFiscalInvariants,
  type LoadInvoiceRow,
  type LoadSequenceRow,
} from "../src/loadtest/invariants";
import { summarize, type LoadSample } from "../src/loadtest/metrics";
import { ensureCabysCodesAreInForce } from "../src/testing/catalog-in-force";
import { toCostaRicaDateString } from "../src/lib/costa-rica-time";

/** Stable id so a repeated run reuses one row rather than stacking versions. */
const LOAD_CATALOG_VERSION_ID = "f0f0f0f0-0000-4000-8000-0000000000aa";
import { generateLoadCertificate } from "../src/testing/load-certificate";
import { renderMarkdownReport, type LoadRunReport } from "../src/loadtest/report";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is required`);
  }
  return value;
}

function integer(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a number`);
  return Math.trunc(parsed);
}

function ratio(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new Error(`${name} must be between 0 and 1`);
  }
  return parsed;
}

const config = {
  apiBaseUrl: required("TIMBRE_API_BASE_URL"),
  apiKey: required("TIMBRE_API_KEY"),
  databaseUrl: required("DATABASE_URL"),
  stubBaseUrl: process.env.HACIENDA_STUB_BASE_URL,
  reportDir: process.env.LOAD_REPORT_DIR ?? "/app/load-runs",
  concurrency: integer("LOAD_CONCURRENCY", 16),
  total: integer("LOAD_TOTAL", 500),
  warmup: integer("LOAD_WARMUP", 20),
  refusalRatio: ratio("LOAD_REFUSAL_RATIO", 0.1),
  drainTimeoutMs: integer("LOAD_DRAIN_TIMEOUT_MS", 600_000),
  documentTypes: (process.env.LOAD_DOCUMENT_TYPES ?? "FE")
    .split(",")
    .map((value) => value.trim().toUpperCase())
    .filter((value) => value !== ""),
  branchCode: process.env.LOAD_BRANCH_CODE ?? "900",
  terminalCode: process.env.LOAD_TERMINAL_CODE ?? "90001",
  issuerId: process.env.LOCAL_ISSUER_ID ?? "22222222-2222-4222-8222-222222222222",
  projectId: process.env.LOCAL_PROJECT_ID ?? "11111111-1111-4111-8111-111111111111",
  /**
   * How many `permanent_error` invoices this run tolerates before it calls
   * itself broken. Defaults to zero: against a stub that accepts everything,
   * any permanent failure is a defect, and letting a few through is how a run
   * where NOTHING was filed still reports PASSED.
   */
  maxPermanentErrors: integer("LOAD_MAX_PERMANENT_ERRORS", 0),
  /**
   * Raise the project's `rate_limit` to this for the duration of the run, and
   * put the fact in the report.
   *
   * Off by default. The seeded limit is 1000 per 60 s window (~17 req/s), so a
   * phase pushing past that measures the LIMITER rather than the database or
   * the row lock -- fine to measure once, a waste of an overnight soak.
   * Opt-in and never silent: a run that quietly changed the configuration it
   * was measuring would be reporting on a system that does not exist.
   */
  raiseRateLimitTo: integer("LOAD_RAISE_RATE_LIMIT", 0),
  /**
   * A stub policy patch, as JSON, applied through the stub's control endpoint
   * at the start of the run -- e.g. `{"submitLostRate":0.05}`.
   *
   * The driver owns fault injection because the alternative did not work:
   * setting `STUB_*` variables on THIS container does nothing, since the stub
   * reads its own environment at its own startup. A phase configured that way
   * ran against a perfectly behaved Hacienda and reported PASSED.
   *
   * Every rate set here is VERIFIED to have fired before the run can pass; see
   * `assertRequestedFaultsFired`.
   */
  stubPolicy: process.env.LOAD_STUB_POLICY,
  /**
   * How many distinct receivers the run invoices.
   *
   * At 1 (the default) the receiver-registry lookup is answered from the Redis
   * cache after the very first request, and the run reports zero registry
   * lookups — realistic for a POS billing one account, but it leaves the
   * registry client and its cache almost untested. Raising this forces a real
   * lookup per new identification while still exercising the cache on repeats,
   * which is the mix worth measuring.
   */
  distinctReceivers: integer("LOAD_DISTINCT_RECEIVERS", 1),
} as const;

const startedAt = new Date();
const runId = `load-${startedAt.toISOString().replace(/[:.]/g, "-")}`;

function log(message: string, context: Record<string, unknown> = {}): void {
  console.info(JSON.stringify({ at: new Date().toISOString(), message, ...context }));
}

// ---------------------------------------------------------------------------
// The sale being issued
// ---------------------------------------------------------------------------

/**
 * Codes from `test/fixtures/cabys/snapshot-2026-01-01.jsonl`. Two rates and
 * both line kinds, so the run exercises the goods/services split and more than
 * one tariff rule rather than the single cheapest path through the calculator.
 */
const HARINA = "2312000000300"; // 13%, goods
const CONSULTORIA = "7331100000000"; // 13%, service
const ARROZ = "0111101000200"; // 1%, goods

const EMISOR = {
  nombre: "Timbre Soluciones Fiscales SA",
  identificacion: { tipo: "02", numero: "3101123456" },
  nombreComercial: "Timbre",
  ubicacion: {
    provincia: "1",
    canton: "01",
    distrito: "01",
    barrio: "Carmen",
    otrasSenas: "Avenida central, edificio 10, piso 3",
  },
  telefono: { codigoPais: "506", numTelefono: "22001100" },
  correoElectronico: ["facturas@timbrecr.com"],
} as const;

const RECEPTOR = {
  nombre: "Comercializadora El Sol SA",
  identificacion: { tipo: "02", numero: "3101987654" },
  nombreComercial: "El Sol",
  ubicacion: {
    provincia: "1",
    canton: "02",
    distrito: "03",
    otrasSenas: "Del parque central 200 metros sur",
  },
  // Singular on the receptor, plural on the emisor: `receptorSchema` takes one
  // address and `emisorSchema` takes a list. Not a typo.
  correoElectronico: "pagos@elsol.cr",
} as const;

/**
 * One of `LOAD_DISTINCT_RECEIVERS` buyers, cycled by request index. The
 * identification stays a well-formed cedula juridica (3-101-xxxxxx) because the
 * registry client validates the shape before it looks anything up.
 */
function receptorFor(index: number): Record<string, unknown> {
  if (config.distinctReceivers <= 1) return { ...RECEPTOR };

  const slot = index % config.distinctReceivers;
  const numero = `3101${String(900000 + slot).padStart(6, "0")}`;
  return {
    ...RECEPTOR,
    nombre: `Comprador de carga ${slot}`,
    identificacion: { tipo: "02", numero },
  };
}

/** A 50-character clave for the notes to reference. Never filed; only cited. */
const REFERENCED_CLAVE = "50601012600031011234560000100001010000000001199999";

interface BuiltRequest {
  body: unknown;
  /** True when this request is SUPPOSED to be refused. */
  expectRefusal: boolean;
}

function saleLines(index: number): unknown[] {
  return [
    {
      lineNumber: 1,
      cabys: HARINA,
      detail: `Harina de arroz, saco de 25 kg (load ${index})`,
      quantity: "2.000",
      unitOfMeasure: "Unid",
      unitPrice: "5000.00000",
    },
    {
      lineNumber: 2,
      cabys: CONSULTORIA,
      detail: "Servicios de consultoria en gestion, hora profesional",
      quantity: "1.000",
      unitOfMeasure: "Unid",
      unitPrice: "4000.00000",
    },
    {
      lineNumber: 3,
      cabys: ARROZ,
      detail: "Arroz descascarillado, saco de 50 kg",
      quantity: "4.000",
      unitOfMeasure: "Unid",
      unitPrice: "1500.00000",
    },
  ];
}

function buildRequest(index: number): BuiltRequest {
  const documentType = config.documentTypes[index % config.documentTypes.length] ?? "FE";

  // The refusal cadence counts CYCLES of the type rotation, not raw indices.
  // Taking `index % 10` directly correlates with `index % types.length` when
  // the two share a factor, and with four types it meant FE and NC absorbed
  // every refusal while TE and ND never saw one under contention.
  const cycle = Math.floor(index / config.documentTypes.length);
  const refuse =
    config.refusalRatio > 0 && cycle % Math.round(1 / config.refusalRatio) === 0;

  const sale: Record<string, unknown> = {
    proveedorSistemas: "3101123456",
    codigoActividadEmisor: "620100",
    emisor: EMISOR,
    condicionVenta: "01",
    lines: saleLines(index),
  };

  // Only FE requires a receptor; a tiquete to an unidentified buyer is the
  // normal case and deliberately exercises the no-registry-lookup path.
  if (documentType !== "TE") sale.receptor = receptorFor(index);
  if (documentType === "NC" || documentType === "ND") {
    // `tipoDocIR` / `fechaEmisionIR`, not `tipoDoc` / `fechaEmision`: the XSD
    // suffixes both names inside InformacionReferencia and the schema is strict.
    sale.informacionReferencia = [
      {
        tipoDocIR: "01",
        numero: REFERENCED_CLAVE,
        fechaEmisionIR: "2026-01-01T10:00:00-06:00",
        codigo: "01",
        razon: "Correccion de monto",
      },
    ];
  }

  if (refuse) {
    // A caller-supplied tax field. Refused with `tax_supplied_by_caller`,
    // and — this is the point — refused BEFORE a consecutive is consumed.
    const lines = sale.lines as Record<string, unknown>[];
    if (lines[0] !== undefined) lines[0].impuesto = [{ codigo: "01", codigoTarifaIVA: "08", tarifa: "13.00", monto: "1300.00000" }];
  }

  return {
    expectRefusal: refuse,
    body: {
      issuerId: config.issuerId,
      branchCode: config.branchCode,
      terminalCode: config.terminalCode,
      documentType,
      finalize: true,
      invoice: sale,
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function api(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown }> {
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
    // Left as text; a non-JSON body is itself the diagnostic.
  }
  return { status: response.status, body };
}

async function waitForApi(): Promise<void> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      const response = await fetch(`${config.apiBaseUrl}/health`);
      if (response.ok) return;
    } catch {
      // Not up yet.
    }
    if (Date.now() > deadline) throw new Error("API never became healthy");
    await Bun.sleep(1000);
  }
}

// ---------------------------------------------------------------------------
// Provisioning
// ---------------------------------------------------------------------------

/**
 * The catalog the run sells from, made the one actually IN FORCE.
 *
 * Not simply "ingested and activated": `resolveVersion` answers with the latest
 * active version effective on or before the emission date, so every harness
 * that activates a catalog competes with every other one and the loser fails
 * with `cabys_unknown` naming a CAByS code -- a message that reads as a
 * Hacienda problem and is actually leftover state. This run's fixture once
 * outranked the sandbox acceptance gate's catalog and cost it a run.
 *
 * `ensureCabysCodesAreInForce` reuses whatever is already active when it
 * carries these codes, and only otherwise establishes this fixture, so the two
 * harnesses can be run in either order. The rows still come out of the real
 * ingest parser first, so what is under load is what production would ingest.
 */
async function ensureCatalog(
  db: ReturnType<typeof createDatabase>["db"],
): Promise<string | null> {
  const rows = parseCabysSnapshot(
    await Bun.file(
      new URL("../test/fixtures/cabys/snapshot-2026-01-01.jsonl", import.meta.url),
    ).text(),
  );

  const result = await ensureCabysCodesAreInForce(db, {
    versionId: LOAD_CATALOG_VERSION_ID,
    sourceUri: "fixture://load-test",
    sourceSha256: "load-test-fixture-2026-01-01",
    asOf: toCostaRicaDateString(new Date()),
    codes: rows.map((row) => ({
      code: row.code,
      description: row.description,
      rate: row.rate,
      isService: row.isService,
    })),
  });

  log("catalog in force", {
    versionId: result.versionId,
    codes: rows.length,
    reusedExisting: result.reusedExisting,
    deactivatedVersionId: result.deactivatedVersionId,
  });
  return result.versionId;
}

/**
 * A signing certificate that can actually sign.
 *
 * The development seed deliberately stores a placeholder PKCS#12 that cannot be
 * parsed ("Too few bytes to read ASN.1 value"), which is right for a seed and
 * fatal for a load run: every document reaches the worker, fails to sign, and
 * lands in `permanent_error` having proven nothing about the pipeline.
 *
 * `test/fixtures/certificates/test-only.p12` is the committed, self-signed,
 * clearly-labelled NON-PRODUCTION certificate the signing tests already use. It
 * holds no real secret. Its password is in that fixture's README for the same
 * reason — there is nothing to protect — and it must never sign a real
 * comprobante, which the sandbox/production split independently prevents.
 */
async function ensureSigningCertificate(): Promise<void> {
  // Generated in-process, never read from disk and never committed: `.gitignore`
  // refuses `*.p12` outright and that guard is worth more than a cached fixture.
  const { pkcs12, password } = generateLoadCertificate();

  const response = await api("/core/v1/issuers/certificate", {
    method: "PUT",
    body: JSON.stringify({
      certificateBase64: Buffer.from(pkcs12).toString("base64"),
      certificatePassword: password,
    }),
  });
  if (response.status !== 200 && response.status !== 201) {
    throw new Error(
      `could not install the load-test signing certificate: ${response.status} ` +
        `${JSON.stringify(response.body)}`,
    );
  }
  log("signing certificate installed", {
    source: "generated in-process (NON-PRODUCTION)",
  });
}

/**
 * A branch and terminal of the run's own, so the sequences it contends on are
 * its own and a previous run's numbers cannot be mistaken for this one's.
 * Both calls are idempotent by 409.
 */
async function ensureNumbering(
  db: ReturnType<typeof createDatabase>["db"],
): Promise<void> {
  const branch = await api("/core/v1/issuers/branches", {
    method: "POST",
    body: JSON.stringify({ code: config.branchCode, name: "Load test branch" }),
  });
  let branchId: string | undefined;
  if (branch.status === 201) {
    branchId = (branch.body as { id: string }).id;
  } else if (branch.status === 409) {
    // There is no list-branches endpoint, so a re-run reads the id it already
    // created straight from the table. Registration itself still goes through
    // the API, because provisioning the sequences is what is being relied on.
    const [row] = await db
      .select({ id: branches.id })
      .from(branches)
      .where(and(eq(branches.issuerId, config.issuerId), eq(branches.code, config.branchCode)));
    branchId = row?.id;
  }
  if (branchId === undefined) {
    throw new Error(
      `could not resolve the load branch: ${branch.status} ${JSON.stringify(branch.body)}`,
    );
  }

  const terminal = await api(`/core/v1/issuers/branches/${branchId}/terminals`, {
    method: "POST",
    body: JSON.stringify({ code: config.terminalCode, name: "Load test terminal" }),
  });
  if (terminal.status !== 201 && terminal.status !== 409) {
    throw new Error(
      `could not register the load terminal: ${terminal.status} ${JSON.stringify(terminal.body)}`,
    );
  }
  log("numbering ready", { branchCode: config.branchCode, terminalCode: config.terminalCode });
}

// ---------------------------------------------------------------------------
// Driving
// ---------------------------------------------------------------------------

/**
 * Refusals that mean "the service declined to do this work right now", as
 * opposed to "this request was fiscally invalid". Shedding is the API behaving
 * correctly at its ceiling; it caps what a phase can measure, and the report
 * says so rather than counting it as either a success or a defect.
 */
const SHED_CODES = new Set(["rate_limit_exceeded"]);

interface PhaseResult {
  samples: LoadSample[];
  windowMs: number;
  accepted: number;
  refused: number;
  shed: number;
  unexpected: { index: number; status: number; body: unknown }[];
}

async function drivePhase(
  label: string,
  offset: number,
  count: number,
  concurrency: number,
): Promise<PhaseResult> {
  const samples: LoadSample[] = [];
  const unexpected: PhaseResult["unexpected"] = [];
  let accepted = 0;
  let refused = 0;
  let shed = 0;
  let next = 0;

  const startedAtMs = Date.now();

  async function worker(): Promise<void> {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= count) return;

      const request = buildRequest(offset + index);
      const began = Bun.nanoseconds();
      let status = 0;
      let code: string | null = null;
      try {
        const result = await api("/core/v1/invoices", {
          method: "POST",
          body: JSON.stringify(request.body),
        });
        status = result.status;
        if (status >= 400) {
          const body = result.body as { code?: string; error?: string } | null;
          code = body?.code ?? body?.error ?? `http_${status}`;
        }
      } catch (error) {
        code = `transport:${error instanceof Error ? error.name : "unknown"}`;
      }
      const latencyMs = (Bun.nanoseconds() - began) / 1_000_000;

      const ok = status >= 200 && status < 300;
      if (ok) accepted += 1;
      else refused += 1;

      // The API shedding load is CORRECT behaviour, not a harness failure: the
      // project rate limit is supposed to refuse past its ceiling. It is
      // counted separately rather than ignored, because a phase that shed most
      // of its requests measured the limiter, not the database, and the report
      // has to say so.
      const shedHere = code !== null && SHED_CODES.has(code);
      if (shedHere) shed += 1;

      // A request that succeeded when it was built to be refused is the single
      // most alarming outcome here: it means a fiscal refusal did not fire.
      if (!shedHere && ok === request.expectRefusal) {
        unexpected.push({ index: offset + index, status, body: code });
      }

      samples.push({ latencyMs, ok, code });
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const windowMs = Date.now() - startedAtMs;
  log(`${label} complete`, { count, concurrency, windowMs, accepted, refused, shed });

  return { samples, windowMs, accepted, refused, shed, unexpected };
}

// ---------------------------------------------------------------------------
// Draining
// ---------------------------------------------------------------------------

const NON_TERMINAL = ["finalized", "queued", "generated", "signed", "submitted", "processing", "retry_pending"];

async function drain(
  db: ReturnType<typeof createDatabase>["db"],
): Promise<{ drained: boolean; waitedMs: number }> {
  const began = Date.now();
  for (;;) {
    const rows = await db
      .select({ status: electronicInvoices.status })
      .from(electronicInvoices)
      .where(eq(electronicInvoices.branchCode, config.branchCode));
    const pending = rows.filter((row) => NON_TERMINAL.includes(row.status)).length;
    if (pending === 0) {
      return { drained: true, waitedMs: Date.now() - began };
    }
    if (Date.now() - began > config.drainTimeoutMs) {
      log("drain timed out", { pending, waitedMs: Date.now() - began });
      return { drained: false, waitedMs: Date.now() - began };
    }
    log("draining", { pending });
    await Bun.sleep(2000);
  }
}

/**
 * The distinct failure reasons behind a broken run, read back from the rows.
 * Without these the report says "21 documents failed" and leaves the reader to
 * go digging in Postgres for the one line that explains it.
 */
async function sampleLastErrors(
  db: ReturnType<typeof createDatabase>["db"],
): Promise<{ error: string; count: number }[]> {
  const rows = await db
    .select({ lastError: electronicInvoices.lastError })
    .from(electronicInvoices)
    .where(eq(electronicInvoices.branchCode, config.branchCode));

  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.lastError === null) continue;
    counts.set(row.lastError, (counts.get(row.lastError) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([error, count]) => ({ error, count }));
}

/**
 * Applies `LOAD_RAISE_RATE_LIMIT`, if asked, and reports what the ceiling is
 * either way -- so every report states which limit its numbers were taken under
 * rather than leaving the reader to assume the default.
 */
async function applyRateLimit(
  db: ReturnType<typeof createDatabase>["db"],
): Promise<{ before: number | null; applied: number | null }> {
  const [row] = await db
    .select({ id: projects.id, rateLimit: projects.rateLimit })
    .from(projects)
    .where(eq(projects.id, config.projectId));
  const before = row?.rateLimit ?? null;

  if (config.raiseRateLimitTo <= 0 || row === undefined) {
    return { before, applied: null };
  }

  await db
    .update(projects)
    .set({ rateLimit: config.raiseRateLimitTo })
    .where(eq(projects.id, config.projectId));
  log("project rate limit raised for this run", {
    from: before,
    to: config.raiseRateLimitTo,
    note: "left raised afterwards; this is local development data",
  });
  return { before, applied: config.raiseRateLimitTo };
}

/**
 * Which stub counter proves a given policy knob actually did something.
 *
 * Knobs with no counter (`latencyMs`, `processingQueries`) are absent on
 * purpose: they change timing rather than outcomes, so there is nothing to
 * count and nothing to verify.
 */
const FAULT_COUNTERS: Record<string, string> = {
  submitThrottleRate: "submitThrottled",
  submitLostRate: "submitLost",
  submitErrorRate: "submitErrored",
  queryErrorRate: "queryErrored",
  registryUnknownRate: "registryUnknown",
  registryErrorRate: "registryErrored",
  rejectRate: "rejected",
};

/**
 * A Hacienda that behaves, imposed at the start of every run that did not ask
 * for faults.
 *
 * The stub is long-lived and its policy is global, so a killed chaos run leaves
 * its last scenario in place -- a `queryErrorRate` of 1 outlived one such run
 * and put every subsequent load document into `retry_pending` for reasons that
 * had nothing to do with the code under test. A run that requests no faults is
 * entitled to none.
 */
const CALM_STUB: Record<string, number | null> = {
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

/** Applies `LOAD_STUB_POLICY`, and returns it so the run can verify it fired. */
async function applyStubPolicy(): Promise<Record<string, number> | undefined> {
  if (config.stubBaseUrl === undefined) {
    if (config.stubPolicy !== undefined && config.stubPolicy.trim() !== "") {
      throw new Error("LOAD_STUB_POLICY is set but HACIENDA_STUB_BASE_URL is not");
    }
    return undefined;
  }

  // Baseline first, always: whatever the last run left behind is not this run's
  // configuration.
  await postStubPolicy(CALM_STUB);

  if (config.stubPolicy === undefined || config.stubPolicy.trim() === "") {
    log("stub reset to a calm Hacienda", {});
    return undefined;
  }

  const patch = JSON.parse(config.stubPolicy) as Record<string, number>;
  await postStubPolicy(patch);
  log("stub policy applied", { patch });
  return patch;
}

async function postStubPolicy(patch: Record<string, number | null>): Promise<void> {
  const response = await fetch(`${config.stubBaseUrl}/__control`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!response.ok) {
    // The control endpoint is strict about unknown fields precisely so a typo
    // cannot become a fault that silently never fires.
    throw new Error(
      `the stub refused the policy ${JSON.stringify(patch)}: ` +
        `${response.status} ${await response.text()}`,
    );
  }
}

/**
 * A fault that was requested and never fired means the run measured a Hacienda
 * that behaved perfectly while claiming to have been attacked. That is worse
 * than a failure, so it IS one.
 */
function assertRequestedFaultsFired(
  patch: Record<string, number> | undefined,
  stubDelta: Record<string, number> | undefined,
): string[] {
  if (patch === undefined) return [];
  if (stubDelta === undefined) {
    return ["a stub policy was requested but the stub's counters could not be read"];
  }

  const failures: string[] = [];
  for (const [knob, rate] of Object.entries(patch)) {
    const counter = FAULT_COUNTERS[knob];
    if (counter === undefined || rate <= 0) continue;
    if ((stubDelta[counter] ?? 0) === 0) {
      failures.push(
        `${knob} was set to ${rate} but the stub reported ${counter} = 0: the fault never ` +
          `fired, so this run measured a Hacienda that behaved perfectly.`,
      );
    }
  }
  return failures;
}

/**
 * The per-clave POST/lost ledger, or undefined when there is no stub configured.
 *
 * A configured stub that cannot answer THROWS. The distinction matters: "no
 * stub" means the resubmission invariant was never in scope, while "the stub
 * would not answer" means it was in scope and went unchecked -- and a run that
 * reports "no blind resubmission" having checked nothing is worse than a run
 * that fails.
 */
async function readStubLedger(): Promise<
  Record<string, { posts: number; lost: number; refused: number }> | undefined
> {
  if (config.stubBaseUrl === undefined) return undefined;
  const response = await fetch(`${config.stubBaseUrl}/__submissions`);
  if (!response.ok) {
    throw new Error(
      `the stub could not supply the submission ledger (HTTP ${response.status}): ` +
        `the no-duplicate-filing invariant cannot be evaluated`,
    );
  }
  return (await response.json()) as Record<string, { posts: number; lost: number; refused: number }>;
}

/**
 * Refuses to go on unless the WORKER is talking to the stub.
 *
 * `docker compose -f compose.yaml -f compose.load.yaml run --rm loadgen` starts
 * this container from the overlay, and says nothing at all about which config
 * the already-running api and worker were started with. Run the overlay's
 * loadgen against a default-topology stack and every load document is submitted
 * to Hacienda's REAL sandbox -- hundreds of fabricated invoices filed at the tax
 * authority to measure our own throughput, which is an abuse of a service that
 * exists for conformance testing.
 *
 * The check is empirical rather than configuration-reading, because the worker's
 * environment is not visible from here: after the warmup, the stub must have
 * seen at least one submission. If it has not, the documents went somewhere
 * else, and the only safe thing is to stop before the bulk phase.
 */
async function assertWorkerIsStubbed(
  before: Record<string, number> | undefined,
): Promise<void> {
  if (config.stubBaseUrl === undefined) return;

  const deadline = Date.now() + 60_000;
  for (;;) {
    const now = await readStubStats();
    const submissions = (now?.submissions ?? 0) - (before?.submissions ?? 0);
    if (submissions > 0) return;
    if (Date.now() > deadline) {
      throw new Error(
        "the warmup produced no submissions at the stub after 60s: the worker is NOT " +
          "pointed at it, so these documents are going to the real Hacienda sandbox. " +
          "Start the stack WITH the overlay: " +
          "docker compose -f compose.yaml -f compose.load.yaml up -d",
      );
    }
    await Bun.sleep(2000);
  }
}

/** The stub's counters, or undefined when there is no stub to ask. */
async function readStubStats(): Promise<Record<string, number> | undefined> {
  if (config.stubBaseUrl === undefined) return undefined;
  try {
    const response = await fetch(`${config.stubBaseUrl}/__stats`);
    if (!response.ok) return undefined;
    return (await response.json()) as Record<string, number>;
  } catch (error) {
    log("could not read stub stats", { error: String(error) });
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  log("load run starting", { runId, ...config, apiKey: "[redacted]" });

  await waitForApi();
  const { db, close } = createDatabase(config.databaseUrl);

  try {
    const stubBefore = await readStubStats();

    const rateLimit = await applyRateLimit(db);
    const stubPolicy = await applyStubPolicy();

    await ensureCatalog(db);
    await ensureSigningCertificate();
    await ensureNumbering(db);

    // The state this run is responsible for. Anything already present belongs
    // to an earlier run and must not be counted against this one.
    const before = await db
      .select({ id: electronicInvoices.id })
      .from(electronicInvoices)
      .where(eq(electronicInvoices.branchCode, config.branchCode));
    const preexisting = new Set(before.map((row) => row.id));
    if (preexisting.size > 0) {
      log("pre-existing invoices on this branch are excluded from the run", {
        count: preexisting.size,
      });
    }

    if (config.warmup > 0) {
      await drivePhase("warmup", 0, config.warmup, Math.min(4, config.concurrency));
      await assertWorkerIsStubbed(stubBefore);
    }

    const main = await drivePhase(
      "sustained",
      config.warmup,
      config.total,
      config.concurrency,
    );

    const drainResult = await drain(db);

    // -- Read back what actually landed ------------------------------------

    const invoiceRows = await db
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
      .where(eq(electronicInvoices.branchCode, config.branchCode));

    const invoices: LoadInvoiceRow[] = invoiceRows.filter(
      (row) => !preexisting.has(row.id),
    );

    const sequenceRows = await db
      .select({
        environment: sequences.environment,
        branchCode: sequences.branchCode,
        terminalCode: sequences.terminalCode,
        documentType: sequences.documentType,
        nextConsecutiveNumber: sequences.nextConsecutiveNumber,
      })
      .from(sequences)
      .where(eq(sequences.branchCode, config.branchCode));
    const sequenceList: LoadSequenceRow[] = sequenceRows;

    // -- What Hacienda's stub saw ------------------------------------------

    const stubAfter = await readStubStats();
    // The DELTA, not the running totals. The stub is long-lived across runs, so
    // reporting its counters raw would credit this run with every document
    // every previous run filed -- and the resubmission invariant reads
    // `submitLost` off this, so an inflated figure would licence re-POSTs that
    // nothing in this run explains.
    const stubStats =
      stubBefore === undefined || stubAfter === undefined
        ? stubAfter
        : Object.fromEntries(
            Object.entries(stubAfter).map(([key, value]) => [
              key,
              value - (stubBefore[key] ?? 0),
            ]),
          );

    // -- Adjudicate --------------------------------------------------------

    const totalAccepted =
      main.accepted + (config.warmup > 0 ? config.warmup - Math.round(config.warmup * config.refusalRatio) : 0);

    // Scoped to the claves this run produced, so an earlier run's submissions
    // are never charged to it.
    const ledger = await readStubLedger();
    const ourClaves = new Set(
      invoices.map((row) => row.clave).filter((clave): clave is string => clave !== null),
    );
    const submissionsByClave: Record<string, number> = {};
    const lostByClave: Record<string, number> = {};
    const refusedByClave: Record<string, number> = {};
    for (const [clave, record] of Object.entries(ledger ?? {})) {
      if (!ourClaves.has(clave)) continue;
      submissionsByClave[clave] = record.posts;
      lostByClave[clave] = record.lost;
      refusedByClave[clave] = record.refused;
    }

    const violations = checkFiscalInvariants({
      invoices,
      sequences: sequenceList,
      drained: drainResult.drained,
      submissionsByClave,
      lostByClave,
      refusedByClave,
    });

    const statusCounts: Record<string, number> = {};
    for (const row of invoices) {
      statusCounts[row.status] = (statusCounts[row.status] ?? 0) + 1;
    }

    const faultsNotFired = assertRequestedFaultsFired(stubPolicy, stubStats);

    // Everything the run created has vanished. The fiscal invariants all hold
    // vacuously over zero rows, so without this the report reads PASSED over a
    // run that proved nothing -- which is exactly what happened when a
    // database-integration suite (which wipes invoices wholesale) was run
    // alongside a load phase.
    if (main.accepted > 0 && invoices.length === 0) {
      faultsNotFired.push(
        `the API accepted ${main.accepted} create(s) but no invoice rows survive on branch ` +
          `${config.branchCode}. Something deleted them mid-run; every invariant below held ` +
          `over an empty table and this run proves nothing.`,
      );
    }

    /**
     * Terminal is NOT the same as successful.
     *
     * `permanent_error` is a terminal status, so every fiscal invariant holds
     * over a run in which nothing was ever filed — and the first version of
     * this report duly announced PASSED over 21 of 21 documents that had failed
     * to sign. A run whose documents all died is a broken run, and the report
     * has to say so louder than it says anything about latency.
     */
    const permanentErrors = statusCounts.permanent_error ?? 0;
    const pipelineFailureRatio =
      invoices.length === 0 ? 0 : permanentErrors / invoices.length;
    const pipelineHealthy = permanentErrors <= config.maxPermanentErrors;

    const report: LoadRunReport = {
      runId,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      config: { ...config, apiKey: "[redacted]" },
      sustained: summarize(main.samples, main.windowMs),
      drained: drainResult.drained,
      drainWaitedMs: drainResult.waitedMs,
      invoicesPersisted: invoices.length,
      acceptedCreates: main.accepted,
      refusedCreates: main.refused,
      unexpectedOutcomes: main.unexpected,
      shedCreates: main.shed,
      rateLimit,
      statusCounts,
      sequences: sequenceList,
      stubStats: stubStats ?? null,
      violations,
      expectedAcceptedHint: totalAccepted,
      permanentErrors,
      pipelineFailureRatio,
      pipelineHealthy,
      maxPermanentErrors: config.maxPermanentErrors,
      lastErrors: pipelineHealthy ? [] : await sampleLastErrors(db),
      clavesAdjudicated: Object.keys(submissionsByClave).length,
      faultsNotFired,
    };

    // -- Report ------------------------------------------------------------

    // `Bun.write` will not create intermediate directories, and a run that
    // produced a verdict and then failed to record it is the worst outcome
    // available.
    await mkdir(config.reportDir, { recursive: true });
    await Bun.write(
      `${config.reportDir}/${runId}.json`,
      JSON.stringify(report, null, 2),
    );
    await Bun.write(`${config.reportDir}/${runId}.md`, renderMarkdownReport(report));
    log("report written", { dir: config.reportDir, runId });

    console.info(renderMarkdownReport(report));

    if (violations.length > 0) {
      log("FISCAL INVARIANTS VIOLATED", { count: violations.length });
      return 1;
    }
    if (main.unexpected.length > 0) {
      log("REQUESTS SETTLED THE WRONG WAY", { count: main.unexpected.length });
      return 1;
    }
    if (!drainResult.drained) {
      log("RUN DID NOT DRAIN", { waitedMs: drainResult.waitedMs });
      return 1;
    }
    if (faultsNotFired.length > 0) {
      for (const failure of faultsNotFired) log("FAULT NEVER FIRED", { failure });
      return 1;
    }
    if (!pipelineHealthy) {
      log("PIPELINE FAILED WHOLESALE", {
        permanentErrors,
        of: invoices.length,
        allowed: config.maxPermanentErrors,
      });
      return 1;
    }
    return 0;
  } finally {
    await close();
  }
}

process.exit(await main());
