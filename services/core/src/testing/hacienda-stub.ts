import { z } from "zod";

/**
 * An HTTP stub of the two Hacienda services the stack talks to on the issuance
 * path: the Keycloak IdP token endpoint and the reception API.
 *
 * ## Why this exists next to `hacienda/fake-server.ts`
 *
 * That fake implements the injected `ReceptionFetch` interface *inside one
 * process*, which is exactly right for a contract test and useless for a load
 * run: the `worker` container cannot reach a function living in the test
 * runner's heap. This stub is a real server, so the real topology — api,
 * worker, Postgres, Redis — runs unchanged with only Hacienda's address moved.
 *
 * ## The rules it holds itself to
 *
 * **It never invents a shape.** Every response body and header here is written
 * from the parsers in `hacienda/auth-client.ts` and
 * `hacienda/reception-client.ts`. A stub that is more permissive than Hacienda
 * turns a load run into a measurement of a fiction, and a stub that is stricter
 * fails the run for the stub's reasons rather than Timbre's.
 *
 * **It is deterministic.** Faults are drawn from a seeded PRNG, never
 * `Math.random()`. An overnight run that cannot be replayed cannot be
 * diagnosed, and a flaky invariant violation is worse than none — it teaches
 * the reader to disbelieve the report.
 *
 * **It distinguishes the two ambiguous failures.** A 5xx on a submission means
 * "you do not know whether Hacienda holds this document", and the correct
 * client behaviour differs by which one actually happened:
 * `submitErrorRate` answers 500 *having kept* the document (querying finds it;
 * a re-POST would be a duplicate fiscal filing), while `submitLostRate`
 * answers 500 having kept nothing (querying 404s; exactly one re-POST is
 * correct). Collapsing them into one knob would leave the single most
 * dangerous path in `reception-client.ts` untested under load.
 */

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

/**
 * How the stub behaves. Every rate is a fraction of requests in `[0, 1]`, drawn
 * against one PRNG value per request so the rates compose without interacting:
 * the interval is partitioned throttle → lost → error → success, in that order.
 */
export interface HaciendaStubPolicy {
  /** Delay added to every response. The blunt instrument for timeout chaos. */
  latencyMs: number;
  /** Submissions answered `429`. Nothing is recorded; a retry is correct. */
  submitThrottleRate: number;
  /**
   * Submissions answered `500` with the document NOT recorded — Hacienda never
   * received it. The follow-up query 404s, which is the only definitive
   * "never received" answer and the only thing that makes a re-POST safe.
   */
  submitLostRate: number;
  /**
   * Submissions answered `500` with the document recorded anyway — Hacienda
   * received it and then failed to say so. The follow-up query finds it, and a
   * re-POST here would be a duplicate fiscal filing.
   */
  submitErrorRate: number;
  /** `Retry-After` on a 429, in seconds. Omitted entirely when undefined. */
  retryAfterSeconds: number | undefined;
  /** Queries answered `500`. Says nothing about the document's real state. */
  queryErrorRate: number;
  /**
   * Registry lookups answered `404` — a definitive "no such taxpayer", the only
   * registry result the receiver cache is allowed to remember as invalid.
   */
  registryUnknownRate: number;
  /**
   * Registry lookups answered `500`. Must degrade to a non-cached `unknown`:
   * caching this would block a real customer's invoices on a transient fault.
   */
  registryErrorRate: number;
  /** How many queries a document answers `procesando` before it settles. */
  processingQueries: number;
  /** Fraction of documents whose terminal verdict is `rechazado`. */
  rejectRate: number;
}

export const DEFAULT_STUB_POLICY: HaciendaStubPolicy = {
  latencyMs: 0,
  submitThrottleRate: 0,
  submitLostRate: 0,
  submitErrorRate: 0,
  retryAfterSeconds: undefined,
  queryErrorRate: 0,
  registryUnknownRate: 0,
  registryErrorRate: 0,
  processingQueries: 0,
  rejectRate: 0,
};

/**
 * The control payload, `strict` on purpose: an unknown key is a 400 rather than
 * a silent no-op. A chaos phase that misspells a knob must fail loudly, not
 * report a fault it never injected.
 */
const controlSchema = z
  .strictObject({
    latencyMs: z.number().min(0).optional(),
    submitThrottleRate: z.number().min(0).max(1).optional(),
    submitLostRate: z.number().min(0).max(1).optional(),
    submitErrorRate: z.number().min(0).max(1).optional(),
    retryAfterSeconds: z.number().min(0).nullable().optional(),
    queryErrorRate: z.number().min(0).max(1).optional(),
    registryUnknownRate: z.number().min(0).max(1).optional(),
    registryErrorRate: z.number().min(0).max(1).optional(),
    processingQueries: z.number().int().min(0).optional(),
    rejectRate: z.number().min(0).max(1).optional(),
  })
  .refine(
    (value) => Object.keys(value).length > 0,
    "at least one policy field must be supplied",
  );

// ---------------------------------------------------------------------------
// Deterministic randomness
// ---------------------------------------------------------------------------

/**
 * mulberry32 — a small, well-distributed 32-bit PRNG. Chosen over
 * `Math.random()` for one reason: a load run's faults must be replayable from
 * the seed printed in its report.
 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Per-document state
// ---------------------------------------------------------------------------

type TerminalVerdict = "aceptado" | "rechazado";

interface StubDocument {
  clave: string;
  fecha: string;
  /** Every POST for this clave, including the ones answered 5xx. */
  submissions: number;
  /** Queries served for this clave, used to burn down `processingQueries`. */
  queriesServed: number;
  /**
   * Decided once, at the moment the document is first held, and never redrawn.
   * A verdict that changed between reads would be a stub bug the report could
   * not tell apart from a Timbre bug.
   */
  verdict: TerminalVerdict;
}

export interface HaciendaStubStats {
  tokens: number;
  submissions: number;
  queries: number;
  documents: number;
  accepted: number;
  rejected: number;
  submitThrottled: number;
  submitLost: number;
  submitErrored: number;
  queryErrored: number;
  registryLookups: number;
  registryUnknown: number;
  registryErrored: number;
}

/** What the registry answers for one identification, decided once and kept. */
type RegistryAnswer = "registered" | "unknown" | "error";

/** Per-clave submission ledger: what was POSTed and what was thrown away. */
export interface ClaveSubmissionRecord {
  /** Every POST for this clave, 5xx answers included. */
  posts: number;
  /**
   * POSTs answered 5xx having recorded NOTHING. Each one is a confirmed
   * "Hacienda never received it", and therefore legitimises exactly one
   * re-POST -- which is what makes a per-clave count adjudicable at all.
   */
  lost: number;
  /**
   * POSTs answered 429. Hacienda ANSWERED and declined to take the document,
   * so nothing is ambiguous and a retry is correct -- `reception-client.ts`
   * says so in as many words ("400/401/429/protocol: Hacienda answered, and
   * did not take the document"). Counted separately from `lost` because the
   * two licence a re-POST for different reasons.
   */
  refused: number;
}

export interface HaciendaStub {
  handle(request: Request): Promise<Response>;
  /** How many POSTs this clave received, 5xx answers included. */
  submissionsFor(clave: string): number;
  /** The full per-clave ledger, as the invariant checker consumes it. */
  submissionLedger(): Record<string, ClaveSubmissionRecord>;
  stats(): HaciendaStubStats;
  policy(): HaciendaStubPolicy;
}

export interface HaciendaStubOptions {
  policy?: HaciendaStubPolicy;
  seed?: number;
}

// ---------------------------------------------------------------------------
// Response bodies
// ---------------------------------------------------------------------------

/**
 * A stand-in for Hacienda's own signed response document. The client
 * base64-decodes this and stores the bytes as a `hacienda_response` artifact,
 * so it has to be plausible XML — but it is deliberately NOT signed and
 * deliberately says so, because an artifact archived from a load run must never
 * be mistakable for a real fiscal receipt.
 */
function respuestaXml(clave: string, verdict: TerminalVerdict): string {
  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<MensajeHacienda xmlns="https://cdn.comprobanteselectronicos.go.cr/xml-schemas/v4.4/mensajeHacienda">` +
    `<Clave>${clave}</Clave>` +
    `<Mensaje>${verdict === "aceptado" ? "1" : "3"}</Mensaje>` +
    `<DetalleMensaje>NOT A REAL HACIENDA RESPONSE - produced by Timbre's load-test stub</DetalleMensaje>` +
    `</MensajeHacienda>`
  );
}

function json(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// The stub
// ---------------------------------------------------------------------------

export function createHaciendaStub(options: HaciendaStubOptions = {}): HaciendaStub {
  let policy: HaciendaStubPolicy = { ...(options.policy ?? DEFAULT_STUB_POLICY) };
  const random = mulberry32(options.seed ?? 1);
  const documents = new Map<string, StubDocument>();
  /** POST counts survive a document being withheld, so a lost submission is still counted. */
  const submissionCounts = new Map<string, number>();
  /** How many of a clave's POSTs Hacienda threw away. See ClaveSubmissionRecord. */
  const lostCounts = new Map<string, number>();
  /** How many of a clave's POSTs Hacienda explicitly declined (429). */
  const refusedCounts = new Map<string, number>();
  /**
   * Decided once per identification and kept. A registry that flip-flops per
   * call would make the receiver cache's behaviour unmeasurable, and every
   * cache-correctness assertion in the run meaningless.
   */
  const registryAnswers = new Map<string, RegistryAnswer>();
  let tokenCounter = 0;

  const stats: HaciendaStubStats = {
    tokens: 0,
    submissions: 0,
    queries: 0,
    documents: 0,
    accepted: 0,
    rejected: 0,
    submitThrottled: 0,
    submitLost: 0,
    submitErrored: 0,
    queryErrored: 0,
    registryLookups: 0,
    registryUnknown: 0,
    registryErrored: 0,
  };

  function issueToken(): Response {
    tokenCounter += 1;
    stats.tokens += 1;
    return json({
      access_token: `stub-access-${tokenCounter}`,
      token_type: "Bearer",
      expires_in: 300,
      refresh_token: `stub-refresh-${tokenCounter}`,
      refresh_expires_in: 1800,
    });
  }

  async function handleToken(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    const grant = form.get("grant_type");
    if (grant !== "password" && grant !== "refresh_token") {
      return json(
        { error: "unsupported_grant_type", error_description: grant ?? "(absent)" },
        { status: 400 },
      );
    }
    return issueToken();
  }

  function hold(clave: string, fecha: string): StubDocument {
    const existing = documents.get(clave);
    if (existing !== undefined) return existing;

    const verdict: TerminalVerdict = random() < policy.rejectRate ? "rechazado" : "aceptado";
    const document: StubDocument = {
      clave,
      fecha,
      submissions: 0,
      queriesServed: 0,
      verdict,
    };
    documents.set(clave, document);
    stats.documents += 1;
    if (verdict === "aceptado") stats.accepted += 1;
    else stats.rejected += 1;
    return document;
  }

  async function handleSubmit(request: Request, url: URL): Promise<Response> {
    stats.submissions += 1;

    let envelope: { clave?: unknown; fecha?: unknown };
    try {
      envelope = (await request.json()) as { clave?: unknown; fecha?: unknown };
    } catch {
      return json({ error: "malformed JSON envelope" }, { status: 400 });
    }
    const clave = typeof envelope.clave === "string" ? envelope.clave : undefined;
    if (clave === undefined) {
      return json({ error: "envelope is missing clave" }, { status: 400 });
    }
    const fecha = typeof envelope.fecha === "string" ? envelope.fecha : "";

    submissionCounts.set(clave, (submissionCounts.get(clave) ?? 0) + 1);

    // One draw, partitioned in a fixed order, so raising one rate never
    // silently reshuffles which requests another rate would have claimed.
    const draw = random();
    const throttleCeiling = policy.submitThrottleRate;
    const lostCeiling = throttleCeiling + policy.submitLostRate;
    const errorCeiling = lostCeiling + policy.submitErrorRate;

    if (draw < throttleCeiling) {
      stats.submitThrottled += 1;
      refusedCounts.set(clave, (refusedCounts.get(clave) ?? 0) + 1);
      const headers =
        policy.retryAfterSeconds === undefined
          ? {}
          : { "retry-after": String(policy.retryAfterSeconds) };
      return json({ error: "rate limited" }, { status: 429, headers });
    }

    if (draw < lostCeiling) {
      // Nothing recorded: Hacienda genuinely never received this document.
      stats.submitLost += 1;
      lostCounts.set(clave, (lostCounts.get(clave) ?? 0) + 1);
      return json({ error: "internal error" }, { status: 500 });
    }

    const document = hold(clave, fecha);
    document.submissions += 1;

    if (draw < errorCeiling) {
      // Recorded, then failed to say so. A re-POST here is a duplicate filing.
      stats.submitErrored += 1;
      return json({ error: "internal error" }, { status: 500 });
    }

    return new Response(null, {
      status: 201,
      headers: { location: `${url.origin}${url.pathname}${clave}/` },
    });
  }

  function handleQuery(clave: string): Response {
    stats.queries += 1;

    if (random() < policy.queryErrorRate) {
      stats.queryErrored += 1;
      return json({ error: "internal error" }, { status: 500 });
    }

    const document = documents.get(clave);
    if (document === undefined) {
      // The one answer that definitively means "no record of this clave".
      return json({ error: "not found" }, { status: 404 });
    }

    document.queriesServed += 1;
    if (document.queriesServed <= policy.processingQueries) {
      // Non-terminal: no `respuesta-xml` yet, exactly as Hacienda does.
      return json({ clave, fecha: document.fecha, "ind-estado": "procesando" });
    }

    return json({
      clave,
      fecha: document.fecha,
      "ind-estado": document.verdict,
      "respuesta-xml": btoa(respuestaXml(clave, document.verdict)),
    });
  }

  function handleRegistry(identification: string): Response {
    stats.registryLookups += 1;

    let answer = registryAnswers.get(identification);
    if (answer === undefined) {
      const draw = random();
      answer =
        draw < policy.registryUnknownRate
          ? "unknown"
          : draw < policy.registryUnknownRate + policy.registryErrorRate
            ? "error"
            : "registered";
      registryAnswers.set(identification, answer);
    }

    if (answer === "error") {
      stats.registryErrored += 1;
      return json({ code: 500, status: "Internal error" }, { status: 500 });
    }
    if (answer === "unknown") {
      stats.registryUnknown += 1;
      return json(
        { code: 404, status: "Information no available on this system" },
        { status: 404 },
      );
    }

    return json({
      nombre: "CONTRIBUYENTE DE PRUEBA STUB",
      tipoIdentificacion: identification.length === 9 ? "01" : "02",
      regimen: { codigo: 1, descripcion: "General" },
      // The only field `registry-http-client.ts` actually reads.
      situacion: {
        moroso: "NO",
        omiso: "NO",
        estado: "Inscrito",
        administracionTributaria: "SAN JOSE",
      },
      actividades: [
        { codigo: "721003", estado: "A", tipo: "P", descripcion: "Servicios de prueba" },
      ],
    });
  }

  async function handleControl(request: Request): Promise<Response> {
    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return json({ error: "malformed JSON" }, { status: 400 });
    }
    const parsed = controlSchema.safeParse(payload);
    if (!parsed.success) {
      return json(
        { error: "unrecognised policy", detail: z.treeifyError(parsed.error) },
        { status: 400 },
      );
    }
    const { retryAfterSeconds, ...rest } = parsed.data;
    const next: HaciendaStubPolicy = { ...policy };
    // Only the keys the caller actually sent are applied. Spreading `rest`
    // wholesale would write `undefined` over every knob the caller left out,
    // silently resetting the policy a chaos phase had just set.
    for (const [key, value] of Object.entries(rest)) {
      if (value === undefined) continue;
      (next as unknown as Record<string, unknown>)[key] = value;
    }
    // `null` is how a JSON caller says "send no Retry-After at all"; leaving
    // the key out means "do not change it".
    if (retryAfterSeconds !== undefined) {
      next.retryAfterSeconds = retryAfterSeconds ?? undefined;
    }
    policy = next;
    return json({ policy });
  }

  async function handle(request: Request): Promise<Response> {
    if (policy.latencyMs > 0) await sleep(policy.latencyMs);

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/__control" && request.method === "POST") {
      return handleControl(request);
    }
    if (path === "/__stats" && request.method === "GET") {
      return json(stats);
    }
    if (path === "/__submissions" && request.method === "GET") {
      return json(ledger());
    }
    if (path === "/__policy" && request.method === "GET") {
      return json(policy);
    }
    if (path === "/health") {
      return json({ status: "ok" });
    }

    if (path.endsWith("/token") && request.method === "POST") {
      return handleToken(request);
    }

    // The registry is discriminated by its query parameter rather than its
    // path, so it can never be mistaken for a reception query-by-key (which
    // carries no query string at all).
    const identification = url.searchParams.get("identificacion");
    if (identification !== null && request.method === "GET") {
      return handleRegistry(identification);
    }

    // Submission posts to the collection; a query GETs `{baseUrl}{clave}/`.
    if (path.includes("/recepcion")) {
      if (request.method === "POST") return handleSubmit(request, url);
      if (request.method === "GET") {
        const clave = path.split("/").filter((segment) => segment !== "").pop();
        if (clave !== undefined && /^[0-9A-Za-z]{50}$/.test(clave)) {
          return handleQuery(clave);
        }
        return json({ error: "path carries no clave" }, { status: 404 });
      }
    }

    return json({ error: `no stub route for ${request.method} ${path}` }, { status: 404 });
  }

  function ledger(): Record<string, ClaveSubmissionRecord> {
    const record: Record<string, ClaveSubmissionRecord> = {};
    for (const [clave, posts] of submissionCounts) {
      record[clave] = {
        posts,
        lost: lostCounts.get(clave) ?? 0,
        refused: refusedCounts.get(clave) ?? 0,
      };
    }
    return record;
  }

  return {
    handle,
    submissionsFor: (clave) => submissionCounts.get(clave) ?? 0,
    submissionLedger: ledger,
    stats: () => ({ ...stats }),
    policy: () => ({ ...policy }),
  };
}
