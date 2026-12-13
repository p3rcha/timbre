import { beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import fixtureDocument from "../../test/fixtures/fiscal/fe-complete.json";
import { XadesSignatureProvider } from "../fiscal/signature/xades-provider";
import { calculateInvoice } from "../fiscal/v4.4/calculator";
import {
  electronicInvoiceV44InputSchema,
  type ElectronicInvoiceV44Input,
} from "../fiscal/v4.4/invoice-schema";
import { validateUnsignedDocumentXml } from "../fiscal/v4.4/xml-validator";
import { validateUnsignedFacturaXml } from "../fiscal/v4.4/xml-validator";
import type { HaciendaEnvironment } from "../hacienda/config";
import {
  createFakeReceptionServer,
  documentStatus,
  submissionAccepted,
} from "../hacienda/fake-server";
import { createHaciendaReceptionClient } from "../hacienda/reception-client";
import { encryptCertificate } from "../lib/crypto";
import type { Environment } from "../issuers/schemas";
import {
  createInvoiceProcessor,
  GENERATED_XML_ARTIFACT,
  HACIENDA_RESPONSE_ARTIFACT,
  SIGNED_XML_ARTIFACT,
  type InvoiceProcessorRepository,
  type ProcessorInvoiceRow,
} from "./processor";

/**
 * The complete fake-Hacienda flow: one
 * finalized invoice driven from `queued` to `accepted` with the REAL fiscal
 * stack wired in — the XML generator, the pre-signature XSD
 * validator (xmllint), `XadesSignatureProvider` signing with the
 * committed non-production certificate, the credential decryption path
 * and the reception client — with only Hacienda's HTTP transport
 * (`hacienda/fake-server.ts`) and the database replaced.
 *
 * `processor.test.ts` proves the state machine's branching; this file proves the
 * pieces actually fit together and that what reaches Hacienda is a genuine,
 * independently verifiable XAdES document.
 */

const INVOICE_ID = "eeeeeeee-0000-4000-8000-000000000001";
const ISSUER_ID = "eeeeeeee-0000-4000-8000-000000000002";
import { localMasterKeyProvider } from "../lib/key-provider";

const MASTER_KEY = new Uint8Array(32).fill(11);
const CERTIFICATE_PASSWORD = "timbre-test-only";

const VALID_INPUT: ElectronicInvoiceV44Input =
  electronicInvoiceV44InputSchema.parse(fixtureDocument);
const CALCULATED = calculateInvoice(VALID_INPUT);

const pkcs12Master = new Uint8Array(
  readFileSync(
    join(import.meta.dir, "../../test/fixtures/certificates/test-only.p12"),
  ),
);

const ENDPOINTS: Record<HaciendaEnvironment, { baseUrl: string }> = {
  sandbox: { baseUrl: "https://fake-hacienda.test/recepcion/v1/recepcion/" },
  production: { baseUrl: "https://fake-hacienda.test/prod/recepcion/" },
};

/** Minimal in-memory `InvoiceProcessorRepository` with real compare-and-set semantics. */
function createMemoryRepository(): InvoiceProcessorRepository & {
  row: ProcessorInvoiceRow;
  artifacts: Map<string, Uint8Array>;
  events: string[];
} {
  const store = {
    row: {
      id: INVOICE_ID,
      status: "queued",
      issuerId: ISSUER_ID,
      environment: "sandbox" as Environment,
      documentType: "FE" as const,
      clave: VALID_INPUT.clave,
      numeroConsecutivo: VALID_INPUT.numeroConsecutivo,
      input: VALID_INPUT,
      calculated: CALCULATED,
      attempts: 0,
      pollAttempts: 0,
      nextAttemptAt: null,
      retryFromStatus: null,
    } satisfies ProcessorInvoiceRow as ProcessorInvoiceRow,
    artifacts: new Map<string, Uint8Array>(),
    events: [] as string[],

    async loadForProcessing(invoiceId: string) {
      return invoiceId === store.row.id ? { ...store.row } : null;
    },
    async findArtifact(_invoiceId: string, artifactType: string) {
      return store.artifacts.get(artifactType) ?? null;
    },
    async saveArtifact(
      _invoiceId: string,
      artifactType: string,
      content: Uint8Array,
    ) {
      if (!store.artifacts.has(artifactType)) {
        store.artifacts.set(artifactType, content);
      }
    },
    async transition(request: {
      from: string;
      to: string;
      eventType: string;
      bookkeeping?: Record<string, unknown> | undefined;
    }) {
      if (store.row.status !== request.from) {
        return null;
      }
      store.row = {
        ...store.row,
        status: request.to as ProcessorInvoiceRow["status"],
        ...(request.bookkeeping ?? {}),
      };
      store.events.push(request.eventType);
      return { ...store.row };
    },
  };
  return store as unknown as InvoiceProcessorRepository & typeof store;
}

const signatureProvider = new XadesSignatureProvider();
const repository = createMemoryRepository();
const hacienda = createFakeReceptionServer({
  post: submissionAccepted("https://fake-hacienda.test/recepcion/v1/recepcion/x"),
  get: [
    documentStatus({ clave: VALID_INPUT.clave, indEstado: "procesando" }),
    documentStatus({
      clave: VALID_INPUT.clave,
      indEstado: "aceptado",
      responseXml: "<MensajeHacienda>aceptado</MensajeHacienda>",
    }),
  ],
});
const scheduled: { token: string; delayMs: number }[] = [];
/** Verdicts written during the run; a successful filing must write none. */
let recordedVerdicts = 0;
let withdrawalsAttempted = 0;

let processInvoice: (job: { invoiceId: string }) => Promise<{
  status: string | null;
  outcome: string;
  transitions: number;
}>;

beforeAll(async () => {
  const certificateP12 = await encryptCertificate(
    Uint8Array.from(pkcs12Master),
    MASTER_KEY,
  );
  const certificatePassword = await encryptCertificate(
    new TextEncoder().encode(CERTIFICATE_PASSWORD),
    MASTER_KEY,
  );
  const haciendaPassword = await encryptCertificate(
    new TextEncoder().encode("hacienda-password"),
    MASTER_KEY,
  );

  processInvoice = createInvoiceProcessor({
    repository,
    issuers: {
      async findIssuerProfileById() {
        return {
          id: ISSUER_ID,
          accountId: "account",
          identification: "3101123456",
          tradeName: "Timbre",
          taxRegime: "normal" as const,
          taxRegimeUpdatedAt: new Date("2026-01-01T00:00:00Z"),
          // Fresh envelope copies per call: the signer consumes what it decrypts.
          certificateP12: Uint8Array.from(certificateP12),
          certificatePassword: Uint8Array.from(certificatePassword),
          // The signing path does not read the window -- it opens the
          // container -- so this fixture leaves it unrecorded, which is also
          // what every profile onboarded before the columns existed looks like.
          certificateNotBefore: null,
          certificateNotAfter: null,
          certificateFingerprint: null,
          active: true,
        };
      },
      async findEnvironmentCredential() {
        return {
          haciendaUsername: "cpj-3-101-123456@stag.comprobanteselectronicos.go.cr",
          haciendaPassword: Uint8Array.from(haciendaPassword),
        };
      },
      // Counted, not thrown: `recordDefinitiveAuthRejection` swallows a
      // failed bookkeeping write on purpose, so a `throw` here would be
      // caught by production code and this guard would never be able to fail.
      async recordCredentialVerification() {
        recordedVerdicts += 1;
      },
      // The accepting path DOES call this, and must: it is a conditional
      // withdrawal that matches no row unless a rejection is stored. Counted
      // so the run can assert the honest rule -- a success writes only to
      // withdraw an accusation -- rather than "a success never writes".
      async clearCredentialRejection() {
        withdrawalsAttempted += 1;
      },
    },
    keyProvider: localMasterKeyProvider(MASTER_KEY),
    signatureProvider,
    authClient: {
      async getAccessToken() {
        return "e2e-access-token";
      },
      invalidate() {},
    },
    receptionClient: createHaciendaReceptionClient(ENDPOINTS, {
      fetch: hacienda.fetch,
    }),
    async scheduleFollowUp(_invoiceId, delayMs, token) {
      scheduled.push({ token, delayMs });
    },
    policy: {
      maxAttempts: 3,
      backoffMs: 1_000,
      maxBackoffMs: 10_000,
      jitterRatio: 0.25,
      pollIntervalMs: 1_000,
      pollMaxAttempts: 5,
    },
    // The real generator and the real xmllint-backed XSD validator.
    validateXml: (documentType, xml) =>
      validateUnsignedDocumentXml(documentType, xml),
  });
});

test("drives a real invoice from queued to accepted against the fake Hacienda", async () => {
  const first = await processInvoice({ invoiceId: INVOICE_ID });

  expect(first.status).toBe("processing");
  expect(hacienda.posts()).toHaveLength(1);
  expect(scheduled[0]?.token).toBe("poll-0-0");

  // The delayed poll job fires: Hacienda is still `procesando`.
  const second = await processInvoice({ invoiceId: INVOICE_ID });
  expect(second.status).toBe("processing");
  expect(repository.row.pollAttempts).toBe(1);

  // The next poll finds the terminal acceptance.
  const third = await processInvoice({ invoiceId: INVOICE_ID });
  expect(third.status).toBe("accepted");
  expect(third.outcome).toBe("terminal");

  expect(repository.events).toEqual([
    "generated",
    "signed",
    "submission_started",
    "processing",
    "poll_scheduled",
    "accepted",
  ]);
  expect(hacienda.posts()).toHaveLength(1);
  expect(hacienda.gets()).toHaveLength(2);

  // A filing Hacienda accepted never files a verdict against the taxpayer.
  // The only credential write this run may make is the conditional
  // withdrawal, which matches no row unless a rejection is stored.
  expect(recordedVerdicts).toBe(0);
  expect(withdrawalsAttempted).toBeGreaterThan(0);
});

test("the generated artifact is the real XSD-valid FE 4.4 document", async () => {
  const generated = repository.artifacts.get(GENERATED_XML_ARTIFACT);
  const xml = new TextDecoder().decode(generated ?? new Uint8Array());

  expect(xml).toContain("<FacturaElectronica");
  expect(xml).toContain(`<Clave>${VALID_INPUT.clave}</Clave>`);
  expect(await validateUnsignedFacturaXml(xml)).toEqual({
    valid: true,
    errors: [],
  });
});

test("what reached Hacienda is the persisted, independently verifiable XAdES document", async () => {
  const signed = repository.artifacts.get(SIGNED_XML_ARTIFACT);
  const signedXml = new TextDecoder().decode(signed ?? new Uint8Array());

  expect(signedXml).toContain("<ds:Signature");
  // Independent cryptographic verification of the exact persisted bytes.
  await signatureProvider.verifyXml(signedXml);

  const post = hacienda.posts()[0];
  const envelope = JSON.parse(post?.body ?? "{}") as {
    clave: string;
    fecha: string;
    emisor: { tipoIdentificacion: string; numeroIdentificacion: string };
    receptor?: { numeroIdentificacion: string };
    comprobanteXml: string;
  };

  expect(envelope.clave).toBe(VALID_INPUT.clave);
  expect(envelope.fecha).toBe(VALID_INPUT.fechaEmision);
  expect(envelope.emisor.numeroIdentificacion).toBe(
    VALID_INPUT.emisor.identificacion.numero,
  );
  expect(envelope.receptor?.numeroIdentificacion).toBe(
    VALID_INPUT.receptor!.identificacion.numero,
  );
  expect(Buffer.from(envelope.comprobanteXml, "base64").toString("utf8")).toBe(
    signedXml,
  );
});

test("Hacienda's own response document is kept for the accepted invoice", () => {
  const response = repository.artifacts.get(HACIENDA_RESPONSE_ARTIFACT);

  expect(new TextDecoder().decode(response ?? new Uint8Array())).toBe(
    "<MensajeHacienda>aceptado</MensajeHacienda>",
  );
});

test("a duplicate job delivered after acceptance re-signs nothing and re-submits nothing", async () => {
  const postsBefore = hacienda.posts().length;
  const callsBefore = hacienda.calls.length;

  const result = await processInvoice({ invoiceId: INVOICE_ID });

  expect(result.outcome).toBe("terminal");
  expect(result.transitions).toBe(0);
  expect(hacienda.posts()).toHaveLength(postsBefore);
  expect(hacienda.calls).toHaveLength(callsBefore);
});
