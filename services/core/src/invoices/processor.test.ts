import { describe, expect, spyOn, test } from "bun:test";

import fixtureDocument from "../../test/fixtures/fiscal/fe-complete.json";
import { calculateInvoice } from "../fiscal/v4.4/calculator";
import {
  electronicInvoiceV44InputSchema,
  type ElectronicInvoiceV44Input,
} from "../fiscal/v4.4/invoice-schema";
import type { HaciendaEnvironment } from "../hacienda/config";
import {
  createFakeReceptionServer,
  documentNotFound,
  documentStatus,
  rateLimited,
  serverError,
  submissionAccepted,
  unauthorized,
  validationError,
  type FakeReceptionServer,
  type FakeReceptionServerConfig,
} from "../hacienda/fake-server";
import { HaciendaAuthError } from "../hacienda/auth-client";
import { createHaciendaReceptionClient } from "../hacienda/reception-client";
import type { Environment } from "../issuers/schemas";
import {
  computeBackoffDelayMs,
  createInvoiceProcessor,
  GENERATED_XML_ARTIFACT,
  HACIENDA_RESPONSE_ARTIFACT,
  CREDENTIAL_NOTICE_INTERVAL_MS,
  SIGNED_XML_ARTIFACT,
  type InvoiceProcessorPolicy,
  type InvoiceProcessorRepository,
  type ProcessorInvoiceRow,
  type TransitionRequest,
} from "./processor";
import type { InvoiceStatus } from "./service";

/**
 * State-machine tests for the fiscal invoice processor.
 *
 * Persistence is an in-memory fake that models the ONE behavior the state
 * machine's correctness rests on: compare-and-set transitions (an update whose
 * `from` status no longer matches affects nothing and returns `null`). The
 * Hacienda side is `hacienda/fake-server.ts` driven through the real
 * `reception-client.ts`, so the wire protocol under test is the real one.
 *
 * Every state has (a) a "drives the transition correctly" test and (b) a
 * restart / duplicate-job test proving a second invocation at that exact point
 * is a safe no-op or a correct resume -- never a double-generate, double-sign,
 * double-submit, or lost progress.
 */

const INVOICE_ID = "aaaaaaaa-0000-4000-8000-000000000001";
const ISSUER_ID = "bbbbbbbb-0000-4000-8000-000000000002";

const VALID_INPUT: ElectronicInvoiceV44Input =
  electronicInvoiceV44InputSchema.parse(fixtureDocument);
const CALCULATED = calculateInvoice(VALID_INPUT);
const CLAVE = VALID_INPUT.clave;

const ENDPOINTS: Record<HaciendaEnvironment, { baseUrl: string }> = {
  sandbox: { baseUrl: "https://fake-hacienda.test/recepcion/v1/recepcion/" },
  production: { baseUrl: "https://fake-hacienda.test/prod/recepcion/" },
};

const POLICY: InvoiceProcessorPolicy = {
  maxAttempts: 3,
  backoffMs: 1_000,
  maxBackoffMs: 60_000,
  jitterRatio: 0.25,
  pollIntervalMs: 10_000,
  pollMaxAttempts: 3,
};

const NOW = new Date("2026-07-24T12:00:00.000Z");

// ---------------------------------------------------------------------------
// In-memory persistence fake
// ---------------------------------------------------------------------------

interface FakeRow extends ProcessorInvoiceRow {
  lastError: string | null;
}

interface RecordedEvent {
  type: string;
  fromStatus: InvoiceStatus | null;
  toStatus: InvoiceStatus | null;
  detail: unknown;
}

interface FakeRepository extends InvoiceProcessorRepository {
  row: FakeRow;
  events: RecordedEvent[];
  artifacts: Map<string, Uint8Array>;
  /** Writes that hit the (invoiceId, artifactType) uniqueness rule. */
  duplicateArtifactWrites: number;
  /** Hook fired before every CAS, used to simulate a concurrent worker. */
  beforeTransition?: ((request: TransitionRequest) => void) | undefined;
}

function seedRow(overrides: Partial<FakeRow> = {}): FakeRow {
  return {
    id: INVOICE_ID,
    status: "queued",
    issuerId: ISSUER_ID,
    environment: "sandbox" as Environment,
    documentType: "FE",
    clave: CLAVE,
    numeroConsecutivo: VALID_INPUT.numeroConsecutivo,
    input: VALID_INPUT,
    calculated: CALCULATED,
    attempts: 0,
    pollAttempts: 0,
    nextAttemptAt: null,
    retryFromStatus: null,
    lastError: null,
    ...overrides,
  };
}

function createFakeRepository(
  overrides: Partial<FakeRow> = {},
  seededArtifacts: Record<string, string> = {},
): FakeRepository {
  const artifacts = new Map<string, Uint8Array>();
  for (const [type, content] of Object.entries(seededArtifacts)) {
    artifacts.set(type, new TextEncoder().encode(content));
  }

  const repository: FakeRepository = {
    row: seedRow(overrides),
    events: [],
    artifacts,
    duplicateArtifactWrites: 0,

    async loadForProcessing(invoiceId) {
      return invoiceId === repository.row.id ? { ...repository.row } : null;
    },

    async findArtifact(invoiceId, artifactType) {
      if (invoiceId !== repository.row.id) return null;
      return repository.artifacts.get(artifactType) ?? null;
    },

    async saveArtifact(invoiceId, artifactType, content) {
      if (invoiceId !== repository.row.id) return;
      if (repository.artifacts.has(artifactType)) {
        repository.duplicateArtifactWrites += 1;
        return;
      }
      repository.artifacts.set(artifactType, content);
    },

    async transition(request) {
      repository.beforeTransition?.(request);
      if (repository.row.status !== request.from) {
        return null;
      }
      const previous = repository.row.status;
      repository.row = {
        ...repository.row,
        status: request.to,
        ...(request.bookkeeping ?? {}),
      };
      repository.events.push({
        type: request.eventType,
        fromStatus: previous,
        toStatus: request.to,
        detail: request.detail ?? null,
      });
      return { ...repository.row };
    },
  };

  return repository;
}

// ---------------------------------------------------------------------------
// Dependency fakes
// ---------------------------------------------------------------------------

const CERTIFICATE_ENVELOPE = new Uint8Array([1, 2, 3]);
const PASSWORD_ENVELOPE = new Uint8Array([4, 5, 6]);
const CREDENTIAL_ENVELOPE = new Uint8Array([7, 8, 9]);

interface RecordedVerification {
  issuerId: string;
  environment: Environment;
  verdict: { verifiedAt: Date; error: string | null };
}

function createFakeIssuers(
  options: {
    profile?: boolean;
    credential?: boolean;
    /** Makes the verdict write fail, as a database outage would. */
    verificationWriteFails?: boolean;
  } = {},
) {
  const verifications: RecordedVerification[] = [];
  const withdrawals: { issuerId: string; environment: Environment }[] = [];
  /**
   * The stored row both writers reach, modelling the two rules that live in
   * real SQL (`db/issuers-store.ts`): a withdrawal touches nothing unless a
   * rejection is stored, and neither write may be applied by an observation
   * older than the one already there. A fake without them would let a test
   * pass over the exact races the guards exist for.
   */
  const storedVerdict: { verifiedAt: Date | null; verificationError: string | null } = {
    verifiedAt: null,
    verificationError: null,
  };
  return {
    verifications,
    withdrawals,
    storedVerdict,
    async clearCredentialRejection(
      issuerId: string,
      environment: Environment,
      verifiedAt: Date,
    ) {
      if (options.verificationWriteFails) {
        throw new Error("credential verdict write failed");
      }
      withdrawals.push({ issuerId, environment });
      if (storedVerdict.verificationError === null) return;
      if (storedVerdict.verifiedAt && storedVerdict.verifiedAt >= verifiedAt) return;
      storedVerdict.verifiedAt = verifiedAt;
      storedVerdict.verificationError = null;
    },
    async recordCredentialVerification(
      issuerId: string,
      environment: Environment,
      verdict: { verifiedAt: Date; error: string | null },
    ) {
      if (options.verificationWriteFails) {
        throw new Error("credential verdict write failed");
      }
      verifications.push({ issuerId, environment, verdict });
      if (
        storedVerdict.verifiedAt &&
        storedVerdict.verifiedAt >= verdict.verifiedAt
      ) {
        return;
      }
      storedVerdict.verifiedAt = verdict.verifiedAt;
      storedVerdict.verificationError = verdict.error;
    },
    async findIssuerProfileById(issuerId: string) {
      if (options.profile === false || issuerId !== ISSUER_ID) return null;
      return {
        id: ISSUER_ID,
        accountId: "account",
        identification: "3101123456",
        tradeName: "Timbre",
        taxRegime: "normal" as const,
        taxRegimeUpdatedAt: new Date("2026-01-01T00:00:00Z"),
        certificateNotBefore: null,
        certificateNotAfter: null,
        certificateFingerprint: null,
        certificateP12: Uint8Array.from(CERTIFICATE_ENVELOPE),
        certificatePassword: Uint8Array.from(PASSWORD_ENVELOPE),
        active: true,
      };
    },
    async findEnvironmentCredential(issuerId: string, _environment: Environment) {
      if (options.credential === false || issuerId !== ISSUER_ID) return null;
      return {
        haciendaUsername: "cpj-3-101-123456@stag.comprobanteselectronicos.go.cr",
        haciendaPassword: Uint8Array.from(CREDENTIAL_ENVELOPE),
      };
    },
  };
}

function createFakeSigner() {
  const calls: string[] = [];
  return {
    calls,
    provider: {
      async signXml(xml: string, pkcs12: Uint8Array, password: Uint8Array) {
        calls.push(xml);
        // Mirror the real provider's consumed-buffer contract.
        pkcs12.fill(0);
        password.fill(0);
        return `<signed>${xml}</signed>`;
      },
    },
  };
}

function createFakeAuthClient(
  tokens: string[] = ["token-1", "token-2", "token-3"],
  /** Consulted before issuing a token; throwing models an IdP that refuses. */
  refuse?: () => void,
) {
  const issued: string[] = [];
  const invalidated: string[] = [];
  let index = 0;
  return {
    issued,
    invalidated,
    client: {
      async getAccessToken(
        _environment: HaciendaEnvironment,
        credentials: { username: string; password: string },
      ) {
        if (refuse) refuse();
        const token = tokens[Math.min(index, tokens.length - 1)] ?? "token";
        index += 1;
        issued.push(`${token}:${credentials.username}:${credentials.password}`);
        return token;
      },
      invalidate(environment: HaciendaEnvironment, username: string) {
        invalidated.push(`${environment}:${username}`);
      },
    },
  };
}

interface Harness {
  repository: FakeRepository;
  hacienda: FakeReceptionServer;
  signer: ReturnType<typeof createFakeSigner>;
  auth: ReturnType<typeof createFakeAuthClient>;
  issuers: ReturnType<typeof createFakeIssuers>;
  scheduled: { invoiceId: string; delayMs: number; token: string }[];
  generatorCalls: number;
  process(): ReturnType<ReturnType<typeof createInvoiceProcessor>>;
}

const FAKE_ROOTS: Record<"FE" | "TE" | "NC" | "ND", string> = {
  FE: "FacturaElectronica",
  TE: "TiqueteElectronico",
  NC: "NotaCreditoElectronica",
  ND: "NotaDebitoElectronica",
};

function createHarness(options: {
  row?: Partial<FakeRow>;
  artifacts?: Record<string, string>;
  hacienda?: FakeReceptionServerConfig;
  policy?: Partial<InvoiceProcessorPolicy>;
  issuers?: {
    profile?: boolean;
    credential?: boolean;
    verificationWriteFails?: boolean;
  };
  /**
   * Called before every token request. Throwing refuses it; returning lets it
   * through, so one harness can model a credential that is repaired mid-run.
   */
  refuseToken?: () => void;
  decryptSecret?: (envelope: Uint8Array) => Promise<Uint8Array>;
  /** A movable clock; defaults to the fixed {@link NOW}. */
  now?: () => Date;
  random?: () => number;
  validateXml?: (
    documentType: "FE" | "NC" | "ND" | "TE",
    xml: string,
  ) => Promise<{ valid: boolean; errors: string[] }>;
} = {}): Harness {
  const repository = createFakeRepository(options.row ?? {}, options.artifacts ?? {});
  const hacienda = createFakeReceptionServer(options.hacienda ?? {});
  const signer = createFakeSigner();
  const auth = createFakeAuthClient(undefined, options.refuseToken);
  const issuers = createFakeIssuers(options.issuers ?? {});
  const scheduled: { invoiceId: string; delayMs: number; token: string }[] = [];
  const harness = {
    repository,
    hacienda,
    signer,
    auth,
    issuers,
    scheduled,
    generatorCalls: 0,
  } as Harness;

  const processor = createInvoiceProcessor({
    repository,
    issuers,
    keyProvider: {
      async open(envelope) {
        if (options.decryptSecret) {
          return options.decryptSecret(envelope);
        }
        // The real `decryptCertificate` returns plaintext bytes; the fake maps
        // each envelope to a recognizable plaintext so the test can assert the
        // right secret reached the right consumer.
        if (envelope.length === 0) return new Uint8Array();
        return new TextEncoder().encode(`decrypted:${envelope[0]}`);
      },
      async seal(plaintext) {
        return plaintext;
      },
    },
    signatureProvider: signer.provider,
    authClient: auth.client,
    receptionClient: createHaciendaReceptionClient(ENDPOINTS, {
      fetch: hacienda.fetch,
    }),
    async scheduleFollowUp(invoiceId, delayMs, token) {
      scheduled.push({ invoiceId, delayMs, token });
    },
    policy: { ...POLICY, ...(options.policy ?? {}) },
    generateXml: (documentType, input, calculated) => {
      harness.generatorCalls += 1;
      // Stands in for the real generator, but honours the one thing this
      // seam has to get right: the root belongs to the row's document type.
      const root = FAKE_ROOTS[documentType];
      return `<${root}><Clave>${input.clave}</Clave><Total>${calculated.totalComprobante}</Total></${root}>`;
    },
    ...(options.validateXml ? { validateXml: options.validateXml } : {}),
    now: options.now ?? (() => NOW),
    random: options.random ?? (() => 0.5),
  });

  harness.process = () => processor({ invoiceId: INVOICE_ID });
  return harness;
}

function decode(bytes: Uint8Array | undefined | null): string {
  return bytes ? new TextDecoder().decode(bytes) : "";
}

function submittedComprobante(harness: Harness, index = 0): string {
  const post = harness.hacienda.posts()[index];
  if (!post?.body) throw new Error("no submission body recorded");
  const envelope = JSON.parse(post.body) as { comprobanteXml: string };
  return Buffer.from(envelope.comprobanteXml, "base64").toString("utf8");
}

function eventTypes(harness: Harness): string[] {
  return harness.repository.events.map((event) => event.type);
}

// ---------------------------------------------------------------------------
// queued
// ---------------------------------------------------------------------------

describe("queued", () => {
  test("drives generate -> sign -> submit -> processing in one invocation", async () => {
    const harness = createHarness({
      hacienda: { post: submissionAccepted("https://fake-hacienda.test/x") },
    });

    const result = await harness.process();

    expect(result.status).toBe("processing");
    expect(result.outcome).toBe("scheduled");
    expect(result.scheduled?.reason).toBe("poll");
    expect(harness.generatorCalls).toBe(1);
    expect(harness.signer.calls).toHaveLength(1);
    expect(harness.hacienda.posts()).toHaveLength(1);
    expect(harness.hacienda.gets()).toHaveLength(0);
    expect(decode(harness.repository.artifacts.get(GENERATED_XML_ARTIFACT))).toContain(
      "FacturaElectronica",
    );
    expect(decode(harness.repository.artifacts.get(SIGNED_XML_ARTIFACT))).toStartWith(
      "<signed>",
    );
    expect(eventTypes(harness)).toEqual([
      "generated",
      "signed",
      "submission_started",
      "processing",
    ]);
    expect(harness.scheduled).toHaveLength(1);
  });

  test("renders the row's own document type, not a Factura Electronica for every row", async () => {
    const harness = createHarness({
      row: { documentType: "NC" },
      hacienda: { post: submissionAccepted("https://fake-hacienda.test/x") },
    });

    await harness.process();

    expect(decode(harness.repository.artifacts.get(GENERATED_XML_ARTIFACT))).toContain(
      "<NotaCreditoElectronica",
    );
  });

  test("a restart after the generated_xml artifact was written never regenerates", async () => {
    const harness = createHarness({
      row: { status: "queued" },
      artifacts: { [GENERATED_XML_ARTIFACT]: "<FacturaElectronica/>" },
      hacienda: { post: submissionAccepted() },
    });

    await harness.process();

    expect(harness.generatorCalls).toBe(0);
    expect(harness.signer.calls[0]).toBe("<FacturaElectronica/>");
    expect(harness.repository.duplicateArtifactWrites).toBe(0);
  });

  test("an XSD-invalid generated document is a permanent error, not a retry", async () => {
    const harness = createHarness({
      validateXml: async () => ({ valid: false, errors: ["bad element"] }),
    });

    const result = await harness.process();

    expect(result.status).toBe("permanent_error");
    expect(harness.repository.row.attempts).toBe(0);
    expect(harness.scheduled).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// generated
// ---------------------------------------------------------------------------

describe("generated", () => {
  test("signs the persisted generated document exactly once", async () => {
    const harness = createHarness({
      row: { status: "generated" },
      artifacts: { [GENERATED_XML_ARTIFACT]: "<FacturaElectronica/>" },
      hacienda: { post: submissionAccepted() },
    });

    await harness.process();

    expect(harness.signer.calls).toEqual(["<FacturaElectronica/>"]);
    expect(decode(harness.repository.artifacts.get(SIGNED_XML_ARTIFACT))).toBe(
      "<signed><FacturaElectronica/></signed>",
    );
  });

  test("a resumed job with an existing signed_xml artifact never calls the signer again", async () => {
    const harness = createHarness({
      row: { status: "generated" },
      artifacts: {
        [GENERATED_XML_ARTIFACT]: "<FacturaElectronica/>",
        [SIGNED_XML_ARTIFACT]: "<signed>original</signed>",
      },
      hacienda: { post: submissionAccepted() },
    });

    await harness.process();

    expect(harness.signer.calls).toHaveLength(0);
    expect(harness.repository.duplicateArtifactWrites).toBe(0);
    expect(submittedComprobante(harness)).toBe("<signed>original</signed>");
  });
});

// ---------------------------------------------------------------------------
// signed
// ---------------------------------------------------------------------------

describe("signed", () => {
  test("marks the invoice submitted BEFORE the POST and submits the persisted bytes", async () => {
    const harness = createHarness({
      row: { status: "signed" },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed>persisted</signed>" },
      hacienda: { post: submissionAccepted() },
    });

    await harness.process();

    expect(eventTypes(harness)).toEqual(["submission_started", "processing"]);
    expect(submittedComprobante(harness)).toBe("<signed>persisted</signed>");
    expect(harness.hacienda.gets()).toHaveLength(0);
    expect(harness.signer.calls).toHaveLength(0);
  });

  test("a concurrent worker that wins the signed -> submitted CAS stops this invocation from POSTing blind", async () => {
    const harness = createHarness({
      row: { status: "signed" },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed>persisted</signed>" },
      hacienda: { get: documentStatus({ clave: CLAVE, indEstado: "procesando" }) },
    });
    harness.repository.beforeTransition = (request) => {
      if (request.from === "signed") {
        // Another worker already submitted this invoice.
        harness.repository.row = { ...harness.repository.row, status: "submitted" };
      }
    };

    const result = await harness.process();

    expect(harness.hacienda.posts()).toHaveLength(0);
    expect(harness.hacienda.gets()).toHaveLength(1);
    expect(result.status).toBe("processing");
  });
});

// ---------------------------------------------------------------------------
// submitted
// ---------------------------------------------------------------------------

describe("submitted", () => {
  test("a restart queries by key before ever POSTing again", async () => {
    const harness = createHarness({
      row: { status: "submitted" },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: { get: documentStatus({ clave: CLAVE, indEstado: "procesando" }) },
    });

    const result = await harness.process();

    expect(harness.hacienda.posts()).toHaveLength(0);
    expect(harness.hacienda.gets()).toHaveLength(1);
    expect(result.status).toBe("processing");
    expect(result.scheduled?.reason).toBe("poll");
  });

  test("a restart re-POSTs only once Hacienda definitively has no record", async () => {
    const harness = createHarness({
      row: { status: "submitted" },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: { get: documentNotFound(), post: submissionAccepted() },
    });

    const result = await harness.process();

    expect(harness.hacienda.gets()).toHaveLength(1);
    expect(harness.hacienda.posts()).toHaveLength(1);
    expect(result.status).toBe("processing");
  });

  test("a restart that finds a terminal acceptance finishes without any POST", async () => {
    const harness = createHarness({
      row: { status: "submitted" },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: {
        get: documentStatus({
          clave: CLAVE,
          indEstado: "aceptado",
          responseXml: "<MensajeHacienda/>",
        }),
      },
    });

    const result = await harness.process();

    expect(result.status).toBe("accepted");
    expect(harness.hacienda.posts()).toHaveLength(0);
    expect(decode(harness.repository.artifacts.get(HACIENDA_RESPONSE_ARTIFACT))).toBe(
      "<MensajeHacienda/>",
    );
  });
});

// ---------------------------------------------------------------------------
// processing
// ---------------------------------------------------------------------------

describe("processing", () => {
  test("schedules a bounded, jittered follow-up poll while still procesando", async () => {
    const harness = createHarness({
      row: { status: "processing", pollAttempts: 0 },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: { get: documentStatus({ clave: CLAVE, indEstado: "procesando" }) },
    });

    const result = await harness.process();

    expect(result.outcome).toBe("scheduled");
    expect(result.scheduled?.reason).toBe("poll");
    expect(harness.repository.row.pollAttempts).toBe(1);
    expect(harness.scheduled[0]?.delayMs).toBeGreaterThan(0);
    expect(harness.repository.row.status).toBe("processing");
  });

  test("a duplicate poll job re-queries and re-schedules without corrupting state", async () => {
    const harness = createHarness({
      row: { status: "processing", pollAttempts: 1 },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: { get: documentStatus({ clave: CLAVE, indEstado: "procesando" }) },
    });

    await harness.process();

    expect(harness.repository.row.pollAttempts).toBe(2);
    expect(harness.repository.artifacts.has(HACIENDA_RESPONSE_ARTIFACT)).toBeFalse();
  });

  test("the follow-up job token carries both counters so a post-retry poll is never deduped away", async () => {
    const harness = createHarness({
      row: { status: "processing", attempts: 2, pollAttempts: 0 },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: { get: documentStatus({ clave: CLAVE, indEstado: "procesando" }) },
    });

    await harness.process();

    // A retry that re-enters polling with the same pollAttempts must not reuse
    // an earlier job id, which BullMQ would silently swallow.
    expect(harness.scheduled[0]?.token).toBe("poll-2-1");
  });

  test("exhausting the polling window ends in permanent_error, not an endless poll", async () => {
    const harness = createHarness({
      row: { status: "processing", pollAttempts: 3 },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: { get: documentStatus({ clave: CLAVE, indEstado: "procesando" }) },
    });

    const result = await harness.process();

    expect(result.status).toBe("permanent_error");
    expect(harness.scheduled).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// accepted
// ---------------------------------------------------------------------------

describe("accepted", () => {
  test("aceptado persists the Hacienda response document and terminates", async () => {
    const harness = createHarness({
      row: { status: "processing" },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: {
        get: documentStatus({
          clave: CLAVE,
          indEstado: "aceptado",
          responseXml: "<MensajeHacienda>1</MensajeHacienda>",
        }),
      },
    });

    const result = await harness.process();

    expect(result.outcome).toBe("terminal");
    expect(result.status).toBe("accepted");
    expect(decode(harness.repository.artifacts.get(HACIENDA_RESPONSE_ARTIFACT))).toBe(
      "<MensajeHacienda>1</MensajeHacienda>",
    );
    expect(harness.scheduled).toHaveLength(0);
  });

  test("a duplicate job for an accepted invoice does nothing at all", async () => {
    const harness = createHarness({ row: { status: "accepted" } });

    const result = await harness.process();

    expect(result.outcome).toBe("terminal");
    expect(result.transitions).toBe(0);
    expect(harness.hacienda.calls).toHaveLength(0);
    expect(harness.repository.events).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// rejected
// ---------------------------------------------------------------------------

describe("rejected", () => {
  test("rechazado goes straight to rejected, keeps the response, and never schedules a retry", async () => {
    const harness = createHarness({
      row: { status: "processing" },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: {
        get: documentStatus({
          clave: CLAVE,
          indEstado: "rechazado",
          responseXml: "<MensajeHacienda>rechazado</MensajeHacienda>",
        }),
      },
    });

    const result = await harness.process();

    expect(result.status).toBe("rejected");
    expect(result.outcome).toBe("terminal");
    expect(harness.scheduled).toHaveLength(0);
    expect(harness.repository.row.attempts).toBe(0);
    expect(harness.repository.row.status).toBe("rejected");
    expect(eventTypes(harness)).not.toContain("retry_scheduled");
    expect(decode(harness.repository.artifacts.get(HACIENDA_RESPONSE_ARTIFACT))).toBe(
      "<MensajeHacienda>rechazado</MensajeHacienda>",
    );
  });

  test("a duplicate job for a rejected invoice never re-enters the pipeline", async () => {
    const harness = createHarness({ row: { status: "rejected" } });

    const result = await harness.process();

    expect(result.transitions).toBe(0);
    expect(harness.hacienda.calls).toHaveLength(0);
    expect(harness.scheduled).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// retry_pending
// ---------------------------------------------------------------------------

describe("retry_pending", () => {
  test("an ambiguous submission failure lands in retry_pending with a scheduled follow-up", async () => {
    const harness = createHarness({
      row: { status: "signed" },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: {
        post: [serverError(500), serverError(502)],
        get: documentNotFound(),
      },
    });

    const result = await harness.process();

    expect(result.status).toBe("retry_pending");
    expect(result.scheduled?.reason).toBe("retry");
    expect(harness.repository.row.attempts).toBe(1);
    expect(harness.repository.row.retryFromStatus).toBe("submitted");
    expect(harness.repository.row.nextAttemptAt).toBeInstanceOf(Date);
    expect(harness.scheduled).toHaveLength(1);
  });

  test("a retry whose backoff has not elapsed reschedules without touching Hacienda", async () => {
    const harness = createHarness({
      row: {
        status: "retry_pending",
        retryFromStatus: "submitted",
        attempts: 1,
        nextAttemptAt: new Date(NOW.getTime() + 30_000),
      },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
    });

    const result = await harness.process();

    expect(result.outcome).toBe("scheduled");
    expect(result.transitions).toBe(0);
    expect(harness.hacienda.calls).toHaveLength(0);
    expect(harness.scheduled[0]?.delayMs).toBe(30_000);
  });

  test("an elapsed retry resumes at the exact stage it failed in", async () => {
    const harness = createHarness({
      row: {
        status: "retry_pending",
        retryFromStatus: "submitted",
        attempts: 1,
        nextAttemptAt: new Date(NOW.getTime() - 1_000),
      },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: { get: documentStatus({ clave: CLAVE, indEstado: "procesando" }) },
    });

    const result = await harness.process();

    expect(eventTypes(harness)[0]).toBe("retry_resumed");
    // Resuming a submitted invoice queries -- it must never blind re-POST.
    expect(harness.hacienda.posts()).toHaveLength(0);
    expect(result.status).toBe("processing");
  });

  test("exhausting the retry budget becomes permanent_error instead of another retry", async () => {
    const harness = createHarness({
      row: { status: "signed", attempts: 3 },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: {
        post: [serverError(500), serverError(500)],
        get: documentNotFound(),
      },
    });

    const result = await harness.process();

    expect(result.status).toBe("permanent_error");
    expect(harness.scheduled).toHaveLength(0);
  });

  test("a 429 honours Retry-After when choosing the backoff delay", async () => {
    const harness = createHarness({
      row: { status: "signed" },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: { post: rateLimited({ retryAfter: "120" }) },
      random: () => 0,
    });

    const result = await harness.process();

    expect(result.status).toBe("retry_pending");
    expect(harness.scheduled[0]?.delayMs).toBe(120_000);
  });
});

// ---------------------------------------------------------------------------
// permanent_error
// ---------------------------------------------------------------------------

describe("permanent_error", () => {
  test("a 400 validation error goes straight to permanent_error with no retry budget consumed", async () => {
    const harness = createHarness({
      row: { status: "signed" },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: { post: validationError() },
    });

    const result = await harness.process();

    expect(result.status).toBe("permanent_error");
    expect(harness.repository.row.attempts).toBe(0);
    expect(harness.scheduled).toHaveLength(0);
    expect(eventTypes(harness)).not.toContain("retry_scheduled");
  });

  test("a duplicate job for a permanently failed invoice does nothing", async () => {
    const harness = createHarness({ row: { status: "permanent_error" } });

    const result = await harness.process();

    expect(result.transitions).toBe(0);
    expect(harness.hacienda.calls).toHaveLength(0);
  });

  test("missing Hacienda credentials are a permanent error, not an endless retry", async () => {
    const harness = createHarness({
      row: { status: "signed" },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      issuers: { credential: false },
    });

    const result = await harness.process();

    expect(result.status).toBe("permanent_error");
    expect(harness.hacienda.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Authentication recovery
// ---------------------------------------------------------------------------

describe("authentication recovery", () => {
  test("a 401 invalidates the cached token and retries the submission once", async () => {
    const harness = createHarness({
      row: { status: "signed" },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: { post: [unauthorized(), submissionAccepted()] },
    });

    const result = await harness.process();

    expect(harness.auth.invalidated).toHaveLength(1);
    expect(harness.hacienda.posts()).toHaveLength(2);
    expect(result.status).toBe("processing");
  });

  test("a 401 that survives one token refresh becomes a bounded retry, not a permanent error", async () => {
    const harness = createHarness({
      row: { status: "signed" },
      artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
      hacienda: { post: [unauthorized(), unauthorized()] },
    });

    const result = await harness.process();

    expect(result.status).toBe("retry_pending");
    expect(harness.repository.row.attempts).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Credentials that rot after they were verified
// ---------------------------------------------------------------------------

describe("credentials that rot after they were verified", () => {
  /** A credential save records a verdict; nothing re-checks it afterwards. */
  const aRefusingIdp = (message: string, options: {
    status?: number;
    haciendaErrorCode?: string;
  }) => {
    return (): never => {
      throw new HaciendaAuthError(message, options);
    };
  };

  /** The stage where a filing asks for a token: `signed` -> `submitted`. */
  const filing = {
    row: { status: "signed" as InvoiceStatus },
    artifacts: { [SIGNED_XML_ARTIFACT]: "<signed/>" },
  };

  test("a definitive Hacienda rejection at filing time is recorded", async () => {
    const harness = createHarness({
      ...filing,
      refuseToken: aRefusingIdp(
        "Hacienda token request failed with status 401 (invalid_grant): " +
          '{"error":"invalid_grant"}',
        { status: 401, haciendaErrorCode: "invalid_grant" },
      ),
    });

    const result = await harness.process();

    expect(harness.issuers.verifications).toHaveLength(1);
    const [recorded] = harness.issuers.verifications;
    expect(recorded).toMatchObject({
      issuerId: ISSUER_ID,
      environment: "sandbox",
    });
    expect(recorded?.verdict.error).toContain("invalid_grant");
    // The document's own fate is unchanged: a bounded retry, as before.
    expect(result.status).toBe("retry_pending");
  });

  test("an unreachable identity provider records nothing", async () => {
    const harness = createHarness({
      ...filing,
      refuseToken: aRefusingIdp("connect ECONNREFUSED 200.92.166.1:443", {}),
    });

    const result = await harness.process();

    // Nothing was learned about the credentials, so nothing is claimed about
    // them: an outage must never read back as "Hacienda refused you".
    expect(harness.issuers.verifications).toEqual([]);
    expect(result.status).toBe("retry_pending");
  });

  test("a refusal of Timbre's own request is never filed against the taxpayer", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const harness = createHarness({
        ...filing,
        refuseToken: aRefusingIdp(
          "Hacienda token request failed with status 401 (invalid_client)",
          { status: 401, haciendaErrorCode: "invalid_client" },
        ),
      });

      await harness.process();

      // Our misconfiguration, wearing the same 401 a wrong password wears.
      // The shared classifier is what keeps the worker from guessing here.
      expect(harness.issuers.verifications).toEqual([]);
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  test("a successful filing records no verdict, and its withdrawal changes nothing", async () => {
    const harness = createHarness({
      ...filing,
      hacienda: { post: submissionAccepted() },
    });

    const result = await harness.process();

    // A success never RECORDS: that path runs on every document, and the row
    // would be churn on a fact the accepted filing already proves. The only
    // write it makes is the conditional withdrawal, which matches nothing
    // unless a rejection is stored -- so the row is left exactly as it was.
    expect(result.status).toBe("processing");
    expect(harness.issuers.verifications).toEqual([]);
    expect(harness.issuers.withdrawals).toHaveLength(1);
    expect(harness.issuers.storedVerdict).toEqual({
      verifiedAt: null,
      verificationError: null,
    });
  });

  test("a rejection recorded at filing time is withdrawn once filing works again", async () => {
    let refusing = true;
    let clock = NOW;
    const harness = createHarness({
      ...filing,
      now: () => clock,
      hacienda: { post: submissionAccepted() },
      refuseToken: () => {
        if (refusing) {
          throw new HaciendaAuthError("... (invalid_grant)", {
            status: 401,
            haciendaErrorCode: "invalid_grant",
          });
        }
      },
    });

    await harness.process();
    expect(harness.issuers.storedVerdict.verificationError).toContain(
      "invalid_grant",
    );

    // The ATV account unlocks. Only a credential save ever writes an
    // acceptance, so without a withdrawal on this path the panel would keep
    // saying "Hacienda refused your credentials" while every document filed
    // perfectly well -- a durable claim about a customer that the engine
    // could make and never take back.
    //
    // The fake auth client holds no cache, so this is the password-grant
    // case. The real client can also withdraw on a cached or refreshed
    // token; `withdrawStaleCredentialRejection` documents how far that lets
    // a withdrawal outrun a credential that has just broken.
    refusing = false;
    clock = new Date(NOW.getTime() + CREDENTIAL_NOTICE_INTERVAL_MS + 1);
    harness.repository.row = {
      ...harness.repository.row,
      status: "signed",
      attempts: 0,
      nextAttemptAt: null,
      retryFromStatus: null,
    };
    const result = await harness.process();

    expect(result.status).toBe("processing");
    expect(harness.issuers.storedVerdict).toEqual({
      verifiedAt: clock,
      verificationError: null,
    });
  });

  test("a lasting misconfiguration is announced once a window, not once a document", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      let clock = NOW;
      const harness = createHarness({
        ...filing,
        now: () => clock,
        refuseToken: () => {
          throw new HaciendaAuthError(
            "Hacienda token request failed with status 401 (invalid_client)",
            { status: 401, haciendaErrorCode: "invalid_client" },
          );
        },
      });

      const refile = () => {
        harness.repository.row = {
          ...harness.repository.row,
          status: "signed",
          attempts: 0,
          nextAttemptAt: null,
          retryFromStatus: null,
        };
        return harness.process();
      };

      await harness.process();
      await refile();
      await refile();

      // An `invalid_client` lasts as long as the misconfiguration does --
      // hours -- and every document behind it hits the same refusal. One
      // line per document would bury the condition it is trying to report.
      expect(logged).toHaveBeenCalledTimes(1);

      clock = new Date(NOW.getTime() + CREDENTIAL_NOTICE_INTERVAL_MS + 1);
      await refile();

      // Still a heartbeat, though: silence forever would hide a
      // misconfiguration that only this log line makes visible at all.
      expect(logged).toHaveBeenCalledTimes(2);
      // And it never becomes a verdict: this is our own request being
      // refused, not the taxpayer's credentials.
      expect(harness.issuers.verifications).toEqual([]);
    } finally {
      logged.mockRestore();
    }
  });

  test("a withdrawal that cannot be written never fails the filing", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const harness = createHarness({
        ...filing,
        issuers: { verificationWriteFails: true },
        hacienda: { post: submissionAccepted() },
      });

      // The same rule as the recording side, on the path that matters more:
      // Hacienda accepted this document, and a database hiccup in our own
      // bookkeeping must not turn that into a retry.
      const result = await harness.process();

      expect(result.status).toBe("processing");
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  test("a queue of documents behind one broken credential is recorded once", async () => {
    const harness = createHarness({
      ...filing,
      refuseToken: aRefusingIdp("... (invalid_grant)", {
        status: 401,
        haciendaErrorCode: "invalid_grant",
      }),
    });

    await harness.process();
    // The next document for the same issuer, arriving while the credential is
    // still broken. Without the window this is one write per document, and
    // per retry of each, all of them contending for one row to restate it.
    harness.repository.row = {
      ...harness.repository.row,
      status: "signed",
      attempts: 0,
      nextAttemptAt: null,
      retryFromStatus: null,
    };
    await harness.process();

    expect(harness.issuers.verifications).toHaveLength(1);
  });

  test("the window is a window, not a permanent memo", async () => {
    let clock = NOW;
    const harness = createHarness({
      ...filing,
      now: () => clock,
      refuseToken: aRefusingIdp("... (invalid_grant)", {
        status: 401,
        haciendaErrorCode: "invalid_grant",
      }),
    });

    await harness.process();
    // A credential the taxpayer may since have repaired and re-broken must be
    // recordable again; suppressing it for the life of the worker process
    // would leave the panel green while every filing failed.
    clock = new Date(NOW.getTime() + CREDENTIAL_NOTICE_INTERVAL_MS + 1);
    harness.repository.row = {
      ...harness.repository.row,
      status: "signed",
      attempts: 0,
      nextAttemptAt: null,
      retryFromStatus: null,
    };
    await harness.process();

    expect(harness.issuers.verifications).toHaveLength(2);
  });

  test("a verdict that cannot be written never fails the filing", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const harness = createHarness({
        ...filing,
        issuers: { verificationWriteFails: true },
        refuseToken: aRefusingIdp("... (invalid_grant)", {
          status: 401,
          haciendaErrorCode: "invalid_grant",
        }),
      });

      // The document's fate is Hacienda's to decide, not our bookkeeping's:
      // resolving (rather than rejecting) is what keeps a database hiccup in
      // the panel's records from turning into an unbounded BullMQ retry.
      const result = await harness.process();

      expect(result.status).toBe("retry_pending");
      expect(harness.repository.row.attempts).toBe(1);
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Entry-state guards and pure helpers
// ---------------------------------------------------------------------------

describe("entry guards", () => {
  test("a draft invoice is never processed", async () => {
    const harness = createHarness({ row: { status: "draft" } });

    const result = await harness.process();

    expect(result.outcome).toBe("ignored");
    expect(result.reason).toBe("not_ready");
    expect(harness.generatorCalls).toBe(0);
  });

  test("a finalized invoice whose queued hand-off was lost is picked back up", async () => {
    const harness = createHarness({
      row: { status: "finalized" },
      hacienda: { post: submissionAccepted() },
    });

    const result = await harness.process();

    expect(eventTypes(harness)[0]).toBe("queued");
    expect(result.status).toBe("processing");
  });

  test("an unknown invoice id is ignored rather than throwing", async () => {
    const harness = createHarness();
    harness.repository.row = { ...harness.repository.row, id: "other" };

    const result = await harness.process();

    expect(result.outcome).toBe("ignored");
    expect(result.reason).toBe("invoice_not_found");
  });
});

describe("computeBackoffDelayMs", () => {
  test("grows exponentially, stays within the cap, and applies bounded jitter", () => {
    const floor = computeBackoffDelayMs(1, POLICY, () => 0);
    const ceiling = computeBackoffDelayMs(1, POLICY, () => 1);

    expect(floor).toBe(750);
    expect(ceiling).toBe(1_000);
    expect(computeBackoffDelayMs(3, POLICY, () => 1)).toBe(4_000);
    expect(computeBackoffDelayMs(99, POLICY, () => 1)).toBe(POLICY.maxBackoffMs);
  });

  test("never returns a delay shorter than a Retry-After the server asked for", () => {
    expect(computeBackoffDelayMs(1, POLICY, () => 1, 120)).toBe(120_000);
    expect(computeBackoffDelayMs(1, POLICY, () => 1, 0)).toBe(1_000);
  });
});

describe("undecryptable stored secrets", () => {
  /**
   * A decrypt failure is deterministic — the stored envelope does not open
   * under this master key (rotated key, corrupted row, or a value that was
   * never encrypted). Retrying identical bytes cannot help, so it must be
   * terminal. Before this was handled, the error escaped the processor and
   * BullMQ retried the job forever while the invoice sat at `generated`.
   */
  const failingDecrypt = async () => {
    throw new Error("Unsupported or invalid encrypted certificate format");
  };

  test("a certificate that will not decrypt is a permanent error, not a retry", async () => {
    const harness = createHarness({
      row: { status: "generated" },
      artifacts: { generated_xml: "<FacturaElectronica/>" },
      decryptSecret: failingDecrypt,
    });

    const result = await harness.process();

    expect(result.status).toBe("permanent_error");
    expect(result.outcome).toBe("terminal");
    expect(harness.scheduled).toEqual([]);
    const row = harness.repository.row;
    expect(row.attempts).toBe(0);
    expect(String(row.lastError)).toMatch(/could not be decrypted/i);
  });

  test("a Hacienda credential that will not decrypt is a permanent error too", async () => {
    const harness = createHarness({
      row: { status: "signed" },
      artifacts: { signed_xml: "<FacturaElectronica/>" },
      decryptSecret: failingDecrypt,
    });

    const result = await harness.process();

    expect(result.status).toBe("permanent_error");
    expect(result.outcome).toBe("terminal");
    expect(harness.scheduled).toEqual([]);
    expect(String(harness.repository.row.lastError)).toMatch(
      /could not be decrypted/i,
    );
  });

  test("the failure never escapes into an unbounded queue retry", async () => {
    const harness = createHarness({
      row: { status: "generated" },
      artifacts: { generated_xml: "<FacturaElectronica/>" },
      decryptSecret: failingDecrypt,
    });

    // Resolving (rather than rejecting) is the whole point: a rejected job is
    // what BullMQ retries.
    await expect(harness.process()).resolves.toBeDefined();
  });
});
