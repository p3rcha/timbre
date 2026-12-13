import { createHash } from "node:crypto";

import fixtureDocument from "../../test/fixtures/fiscal/fe-complete.json";
import type { AppConfig } from "../config";
import type { KeyProvider } from "../lib/key-provider";
import { createCabysStore } from "../cabys/store";
import { ensureCabysCodesAreInForce } from "../testing/catalog-in-force";
import { toCostaRicaDateString } from "../lib/costa-rica-time";
import { createDatabase } from "../db/client";
import { createIssuersStore } from "../db/issuers-store";
import {
  accounts,
  branches,
  cabysCatalogVersions,
  cabysCodes,
  issuerProfiles,
  projects,
  sequences,
  terminals,
} from "../db/schema";
import { XadesSignatureProvider } from "../fiscal/signature/xades-provider";
import {
  electronicInvoiceV44InputSchema,
  type ElectronicInvoiceV44Input,
} from "../fiscal/v4.4/invoice-schema";
import { saleInvoiceSchema, type SaleInvoiceInput } from "../invoices/sale-schema";
import {
  validateReceiver,
  type ReceiverRegistryClient,
} from "../fiscal/v4.4/receiver";
import { createHaciendaAuthClient } from "../hacienda/auth-client";
import {
  resolveHaciendaAuthEndpoints,
  resolveHaciendaReceptionEndpoints,
} from "../hacienda/config";
import { createHaciendaReceptionClient } from "../hacienda/reception-client";
import {
  GENERATED_XML_ARTIFACT,
  HACIENDA_RESPONSE_ARTIFACT,
  SIGNED_XML_ARTIFACT,
  type InvoiceArtifactType,
} from "../invoices/artifacts";
import {
  createInvoiceProcessor,
  type InvoiceProcessResult,
} from "../invoices/processor";
import {
  createInvoiceProcessorRepository,
  createInvoiceRepository,
} from "../invoices/repository";
import { createInvoiceService, type InvoiceStatus } from "../invoices/service";
import { createIssuerService } from "../issuers/service";
import { validateUnsignedDocumentXml } from "../fiscal/v4.4/xml-validator";
import {
  documentIdentification,
  documentIdentificationForType,
  type SandboxCredentials,
} from "./sandbox-credentials";
import { and, eq, sql } from "drizzle-orm";

/**
 * The Hacienda **sandbox** acceptance harness.
 *
 * This is the real gate: it drives one complete Factura Electronica
 * v4.4 through the same code the service runs in production — onboarding, the
 * numbering-and-freeze transaction, XML generation, XSD validation, XAdES
 * signing, submission and polling — against Hacienda's actual sandbox, and it
 * only passes on an official terminal response.
 *
 * Two rules shape it:
 *
 *  - It is **sandbox only**. The environment is hardcoded to `"sandbox"` at
 *    every layer: the project row, the issuer credential and the reception
 *    endpoint. Nothing here can be pointed at production by configuration.
 *  - It **never prints a secret**. Credentials arrive as mounted files (see
 *    `sandbox-credentials.ts`), are used once, and the evidence record it
 *    returns is asserted secret-free by `sandbox-harness.test.ts`.
 *
 * The harness drives the fiscal state machine in-process rather than through
 * BullMQ so the run is deterministic and bounded by a deadline: same processor,
 * same clients, same database, no queue timing in the way.
 */

/** Fixed identifiers for the acceptance account, so re-runs reuse one issuer. */
const ACCEPTANCE_ACCOUNT_ID = "f0f0f0f0-0000-4000-8000-000000000001";
const ACCEPTANCE_PROJECT_ID = "f0f0f0f0-0000-4000-8000-000000000002";
const ACCEPTANCE_BRANCH_CODE = "001";
const ACCEPTANCE_TERMINAL_CODE = "00001";

const BASE_FIXTURE: ElectronicInvoiceV44Input =
  electronicInvoiceV44InputSchema.parse(fixtureDocument);

/**
 * Under the `disabled` policy `validateReceiver` short-circuits on the local
 * format check and never performs a lookup, so the gate supplies a client that
 * makes any lookup a loud failure rather than a silent network call.
 */
const unreachableRegistryClient: ReceiverRegistryClient = {
  async lookup() {
    throw new SandboxAcceptanceError(
      "the acceptance gate must not perform a taxpayer-registry lookup",
    );
  },
};

// ---------------------------------------------------------------------------
// Fixture personalization
// ---------------------------------------------------------------------------

export interface PersonalizeSandboxInvoiceParams {
  credentials: SandboxCredentials;
  /** Only used for a human-readable marker; the server allocates the real one. */
  runLabel: string;
}

/**
 * The catalog the gate derives against, seeded by `ensureAcceptanceCatalog`.
 *
 * A real one would be ~20,500 rows fetched from BCCR; the gate is about
 * Hacienda's verdict on a document, not about catalog ingestion (which
 * `cabys/ingest.integration.test.ts` covers), so it seeds exactly the codes the
 * fixture sells. `isService` follows the first-digit rule, so the rows
 * say what the real catalog would say rather than what is convenient.
 */
const ACCEPTANCE_CATALOG_VERSION_ID = "f0f0f0f0-0000-4000-8000-000000000003";

/**
 * The acceptance catalog takes effect TODAY, every run.
 *
 * It used to be pinned at 2020-01-01, "deliberately far in the past" so an
 * emission date of `now()` would always find it. That reasoning was half right:
 * `resolveVersion` answers with the latest ACTIVE version effective on or
 * before the date, so an ancient date guarantees the version is *eligible* and
 * guarantees nothing about it *winning*. Any other active version with a later
 * date outranks it -- and `scripts/load-test.ts` activates one dated 2026-01-01,
 * which is how a release gate came to die on `cabys_unknown` naming a CAByS
 * code, a failure that reads as Hacienda's problem and was leftover state from
 * an unrelated harness.
 *
 * Dating it today makes it the latest thing that can possibly be in force,
 * without deactivating anybody else's version or depending on another harness
 * cleaning up after itself -- which a harness that gets killed mid-run cannot
 * be relied on to do.
 */
function acceptanceCatalogEffectiveFrom(): string {
  // The Costa Rica calendar date, matching what finalization derives against.
  return toCostaRicaDateString(new Date());
}

/**
 * The fixture lines the derivation can express, mapped to the
 * sale-shaped contract.
 *
 * **What is dropped, and why it is not a quiet simplification.** The vendored
 * fixture also carries a CAByS bundle (`detalleSurtido`) line and lines with
 * specific taxes. Neither is expressible by a caller any more: the sale-shaped
 * contract refuses `detalleSurtido` outright, and specific-tax DERIVATION is
 * explicitly out of scope for the derivation (the arithmetic for them survives
 * in `calculator.ts`, unused). So the gate cannot submit them without the
 * harness fabricating tax the API no longer accepts — which is the exact thing
 * tax derivation exists to stop. They are excluded by the same predicate the
 * differential test uses, and the exclusion is asserted rather than assumed.
 */
function isDerivableFixtureLine(line: {
  impuesto: { codigo: string; datosImpuestoEspecifico?: unknown }[];
  detalleSurtido?: unknown;
}): boolean {
  if (line.detalleSurtido !== undefined) return false;
  if (line.impuesto.length !== 1) return false;
  const [tax] = line.impuesto;
  return tax!.codigo === "01" && tax!.datosImpuestoEspecifico === undefined;
}

/**
 * The lines the gate sells. Deliberately BORING, and every value chosen to
 * survive Hacienda's content validators:
 *
 * - both codes exist in Hacienda's LIVE CAByS (verified 2026-08-23 via
 *   api.hacienda.go.cr/fe/cabys) — a code the catalog does not know is an
 *   outright rejection (-400);
 * - no discounts: regalías/bonificaciones codes (01/03) demand a 100%
   MontoTotal discount and factory-level tax treatment (-518/-476/-45);
 * - plain 13% IVA on both lines so the ResumenFactura breakdown stays trivial;
 * - consecutive line numbers — the fixture's filtered [1,3] numbering was
 *   itself rejected (-46).
 */
const ACCEPTANCE_SALE_LINES: ReadonlyArray<
  SaleInvoiceInput["lines"][number]
> = [
  {
    lineNumber: 1,
    cabys: "8314300000000",
    detail: "Servicios de diseño y desarrollo de software originales",
    quantity: "10.000",
    unitOfMeasure: "Sp",
    unitPrice: "10000.00000",
  },
  {
    lineNumber: 2,
    cabys: "2312000000300",
    detail: "Harina de arroz",
    quantity: "5.000",
    unitOfMeasure: "Kg",
    unitPrice: "2000.00000",
  },
];

/** Every CAByS code the personalized document sells, with its catalog rate. */
export const ACCEPTANCE_CABYS_CODES = ACCEPTANCE_SALE_LINES.map((line) => ({
  code: line.cabys,
  description: line.detail,
  rate: "13.00",
  // First-digit rule: first digit 0-4 merchandise, 5-9 service.
  isService: Number(line.cabys[0]) >= 5,
}));

function toSaleLine(
  line: NonNullable<ElectronicInvoiceV44Input["detalleServicio"]>["lineaDetalle"][number],
): SaleInvoiceInput["lines"][number] {
  return {
    lineNumber: line.numeroLinea,
    cabys: line.codigoCABYS,
    detail: line.detalle,
    quantity: line.cantidad,
    unitOfMeasure: line.unidadMedida,
    unitPrice: line.precioUnitario,
    ...(line.unidadMedidaComercial !== undefined
      ? { unitOfMeasureCommercial: line.unidadMedidaComercial }
      : {}),
    ...(line.tipoTransaccion !== undefined
      ? { transactionType: line.tipoTransaccion }
      : {}),
    ...(line.numeroVINoSerie ? { serialNumbers: line.numeroVINoSerie } : {}),
    ...(line.codigoComercial
      ? {
          commercialCode: line.codigoComercial.map((code) => ({
            type: code.tipo,
            code: code.codigo,
          })),
        }
      : {}),
    ...(line.descuento
      ? {
          discounts: line.descuento.map((discount) => ({
            amount: discount.montoDescuento,
            code: discount.codigoDescuento,
            ...(discount.codigoDescuentoOTRO !== undefined
              ? { otherDescription: discount.codigoDescuentoOTRO }
              : {}),
            ...(discount.naturalezaDescuento !== undefined
              ? { nature: discount.naturalezaDescuento }
              : {}),
          })),
        }
      : {}),
  };
}

/**
 * Rewrite the repository's complete FE fixture into a sale-shaped document
 * describing the REAL sandbox issuer.
 *
 * Everything the sale-shaped contract can still carry is kept exactly as the
 * vendored fixture has it — the same CAByS codes, quantities, prices,
 * discounts, third-party charges, references and payment terms — because that
 * is the shape the conformance matrix already covers. What changed is who
 * decides the tax: no `impuesto`, `baseImponible` or `esServicio` appears
 * anywhere below, because the server derives all of them from the catalog at
 * the emission date. See `isDerivableFixtureLine` for the two line shapes that
 * had to go and why.
 *
 * `clave`, `numeroConsecutivo` and `fechaEmision` are absent entirely: the
 * server allocates all three at finalization, which is also what makes each
 * run's document unique.
 *
 * One deliberate change of substance: the fixture's exoneration on line 3 is
 * dropped. An exoneration is now resolved against Hacienda's live `/fe/ex` by
 * authorization number, and the gate holds no real authorization — so the line
 * is issued fully taxed rather than carrying an invented grant.
 */
export function personalizeSandboxInvoice(
  params: PersonalizeSandboxInvoiceParams,
): SaleInvoiceInput {
  const { credentials, runLabel } = params;
  const lines: SaleInvoiceInput["lines"] = ACCEPTANCE_SALE_LINES.map(
    (line) => ({ ...line }),
  );

  return saleInvoiceSchema.parse({
    proveedorSistemas: BASE_FIXTURE.proveedorSistemas,
    codigoActividadEmisor: credentials.activityCode,
    codigoActividadReceptor: credentials.activityCode,
    emisor: {
      ...BASE_FIXTURE.emisor,
      nombre: credentials.issuerName,
      identificacion: {
        tipo: credentials.issuerIdentificationType,
        numero: documentIdentificationForType(
          credentials.issuerIdentification,
          credentials.issuerIdentificationType,
        ),
      },
      ubicacion: {
        provincia: credentials.issuerProvince,
        canton: credentials.issuerCanton,
        distrito: credentials.issuerDistrict,
        ...(credentials.issuerBarrio !== undefined
          ? { barrio: credentials.issuerBarrio }
          : {}),
        otrasSenas: credentials.issuerOtrasSenas,
      },
      correoElectronico: [credentials.email],
    },
    receptor: {
      ...BASE_FIXTURE.receptor,
      nombre: credentials.issuerName,
      identificacion: {
        tipo: credentials.receiverIdentificationType,
        numero: documentIdentificationForType(
          credentials.receiverIdentification,
          credentials.receiverIdentificationType,
        ),
      },
      // The fixture's special-number phone ("911") is rejected by Hacienda's
      // structure validator (-20) despite being officially permitted; the
      // gate carries an ordinary 8-digit number instead.
      telefono: { codigoPais: "506", numTelefono: "88888888" },
      correoElectronico: credentials.email,
    },
    condicionVenta: BASE_FIXTURE.condicionVenta,
    ...(BASE_FIXTURE.plazoCredito !== undefined
      ? { plazoCredito: BASE_FIXTURE.plazoCredito }
      : {}),
    lines,
    ...(BASE_FIXTURE.otrosCargos
      ? { otherCharges: BASE_FIXTURE.otrosCargos }
      : {}),
    currency: {
      code: BASE_FIXTURE.resumenFactura.codigoTipoMoneda.codigoMoneda,
      exchangeRate: BASE_FIXTURE.resumenFactura.codigoTipoMoneda.tipoCambio,
    },
    // A single method, and deliberately without `totalMedioPago`: the
    // fixture's two payment amounts were split against ITS total, and the
    // derived total is no longer that number. Stating a stale split would be
    // worse than stating none, which the XSD permits for a single method.
    paymentMethods: [{ tipoMedioPago: "01" }],
    // The fixture's references point at claves that exist only in the
    // fixture; Hacienda verifies referenced claves against its own database
    // and rejects unknown ones (-29). A fresh document has nothing to
    // reference, so the gate carries no InformacionReferencia.
    // A per-run marker in a free-text field, so a document found in Hacienda's
    // sandbox can be traced back to the run that produced it.
    otros: {
      otroTexto: [
        {
          codigo: "1",
          valor: `Timbre sandbox acceptance run ${runLabel}`,
        },
      ],
    },
  });
}

// ---------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------

export interface SandboxArtifactEvidence {
  type: InvoiceArtifactType;
  sha256: string;
  bytes: number;
  /** Recomputed from the served bytes and compared with the stored hash. */
  hashMatches: boolean;
}

export interface SandboxEvidence {
  environment: "sandbox";
  invoiceId: string;
  clave: string;
  numeroConsecutivo: string;
  status: InvoiceStatus;
  accepted: boolean;
  finalizedAt: string;
  terminalAt: string;
  elapsedMs: number;
  pollCount: number;
  artifacts: SandboxArtifactEvidence[];
  /** Independent XAdES verification of the stored signed document. */
  signedXmlVerified: boolean;
  /** Sanitized excerpt of Hacienda's own response document, when one exists. */
  haciendaResponseExcerpt: string | null;
}

const MAX_RESPONSE_EXCERPT = 800;

/** Bounded excerpt of Hacienda's response XML for the evidence record. */
export function responseExcerpt(xml: string): string {
  const collapsed = xml.replace(/\s+/g, " ").trim();
  return collapsed.length <= MAX_RESPONSE_EXCERPT
    ? collapsed
    : `${collapsed.slice(0, MAX_RESPONSE_EXCERPT)}...[truncated]`;
}

function sha256Hex(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export interface SandboxRunOptions {
  databaseUrl: string;
  keyProvider: KeyProvider;
  config: AppConfig;
  credentials: SandboxCredentials;
  /** Wall-clock budget for reaching a terminal Hacienda state. */
  deadlineMs?: number;
  /** Longest single wait between polls, so the deadline stays responsive. */
  maxPollWaitMs?: number;
  log?: (message: string, context?: Record<string, unknown>) => void;
}

export class SandboxAcceptanceError extends Error {
  constructor(
    message: string,
    readonly evidence?: Partial<SandboxEvidence>,
  ) {
    super(message);
    this.name = "SandboxAcceptanceError";
  }
}

/** The only hosts a real Hacienda sandbox conversation can happen with. */
const HACIENDA_HOSTS = [
  "comprobanteselectronicos.go.cr",
  "hacienda.go.cr",
] as const;

/**
 * Refuses to run against anything that is not Hacienda.
 *
 * This is a RELEASE gate: its entire value is that a real tax authority looked
 * at a real document and said `Aceptado`. Pointed at `compose.load.yaml`'s stub
 * -- one `docker compose -f ... -f compose.load.yaml up -d` away -- it would
 * sail through against a server that accepts everything by construction and
 * report the strongest possible evidence for a claim nobody had tested. A gate
 * that can produce a false green is worse than no gate.
 *
 * Checked against the resolved endpoints rather than the raw environment, so a
 * substitution made anywhere in the config chain is caught.
 */
function assertEndpointsAreRealHacienda(config: AppConfig): void {
  const endpoints: [string, string][] = [
    ["reception", resolveHaciendaReceptionEndpoints(config).sandbox.baseUrl],
    ["IdP", resolveHaciendaAuthEndpoints(config).sandbox.tokenUrl],
  ];

  for (const [name, url] of endpoints) {
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      throw new SandboxAcceptanceError(
        `the ${name} endpoint is not a URL, so it cannot be verified as Hacienda's`,
      );
    }
    const isHacienda = HACIENDA_HOSTS.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`),
    );
    if (!isHacienda) {
      throw new SandboxAcceptanceError(
        `the ${name} endpoint points at ${host}, which is not Hacienda. This gate only ` +
          `means something against the real sandbox; run it WITHOUT compose.load.yaml.`,
      );
    }
  }
}

export async function runSandboxAcceptance(
  options: SandboxRunOptions,
): Promise<SandboxEvidence> {
  const {
    databaseUrl,
    keyProvider,
    config,
    credentials,
    deadlineMs = 150_000,
    maxPollWaitMs = 5_000,
  } = options;
  const log = options.log ?? (() => {});
  const database = createDatabase(databaseUrl);
  const db = database.db;

  try {
    assertEndpointsAreRealHacienda(config);
    await ensureAcceptanceTenant(db);
    await ensureAcceptanceCatalog(db, log);
    const issuerId = await onboardSandboxIssuer(
      db,
      keyProvider,
      config,
      credentials,
      log,
    );
    await ensureNumberingSequence(db, issuerId);

    const runLabel = `${Date.now().toString(36)}`;
    const invoiceRepository = createInvoiceRepository(db);
    const invoiceService = createInvoiceService({
      repository: invoiceRepository,
      // The taxpayer-registry client is still a fail-safe placeholder (it
      // reports "unknown" rather than fabricating), so `required` would block
      // every invoice. The gate is about Hacienda's verdict on the document,
      // not about registry lookups.
      receiverValidationPolicy: "disabled",
      validateReceiver: (identificacion, policy) =>
        validateReceiver(identificacion, policy, unreachableRegistryClient),
      enqueueInvoice: async () => {
        // The harness drives the state machine itself; no queue involved.
      },
      // The REAL catalog store, over the version seeded above: the gate must
      // exercise the same lookup production does, not a stub of it.
      cabysStore: createCabysStore(db),
      loadIssuerTaxProfile: async () => ({ regime: "normal" }),
      // The personalized document carries no exoneration (the gate holds no
      // real authorization number), so any call here is a defect in the code
      // under test rather than a case to model.
      exonerationClient: {
        lookup: async () => {
          throw new SandboxAcceptanceError(
            "the acceptance gate must not perform an exoneration lookup",
          );
        },
      },
    });

    const startedAt = Date.now();
    const created = await invoiceService.createInvoice(
      ACCEPTANCE_PROJECT_ID,
      {
        issuerId,
        environment: "sandbox",
        branchCode: ACCEPTANCE_BRANCH_CODE,
        terminalCode: ACCEPTANCE_TERMINAL_CODE,
        documentType: "FE",
        finalize: true,
        invoice: personalizeSandboxInvoice({ credentials, runLabel }),
      },
      null,
    );
    const invoice = created.invoice;
    if (!invoice.clave || !invoice.numeroConsecutivo) {
      throw new SandboxAcceptanceError(
        "the invoice was finalized without a clave or consecutive",
      );
    }
    log("Finalized the acceptance invoice", {
      invoiceId: invoice.id,
      clave: invoice.clave,
    });

    const outcome = await driveToTerminalState({
      db,
      keyProvider,
      config,
      invoiceId: invoice.id,
      deadlineMs,
      maxPollWaitMs,
      log,
    });

    const artifacts = await collectArtifacts(
      invoiceRepository,
      invoice.id,
      outcome.status,
    );
    const signedXml = artifacts.signedXml;
    let signedXmlVerified = false;
    if (signedXml) {
      // Independent verification of the stored bytes: digests, signature,
      // certificate data and canonicalization, not merely "we signed it".
      await new XadesSignatureProvider().verifyXml(
        new TextDecoder().decode(signedXml),
      );
      signedXmlVerified = true;
    }

    const evidence: SandboxEvidence = {
      environment: "sandbox",
      invoiceId: invoice.id,
      clave: invoice.clave,
      numeroConsecutivo: invoice.numeroConsecutivo,
      status: outcome.status,
      accepted: outcome.status === "accepted",
      finalizedAt: (invoice.finalizedAt ?? new Date(startedAt)).toISOString(),
      terminalAt: new Date().toISOString(),
      elapsedMs: Date.now() - startedAt,
      pollCount: outcome.invocations,
      artifacts: artifacts.evidence,
      signedXmlVerified,
      haciendaResponseExcerpt: artifacts.haciendaResponse
        ? responseExcerpt(new TextDecoder().decode(artifacts.haciendaResponse))
        : null,
    };

    if (!evidence.accepted) {
      throw new SandboxAcceptanceError(
        `Hacienda returned '${outcome.status}' for the acceptance fixture; expected 'accepted'`,
        evidence,
      );
    }
    return evidence;
  } finally {
    await database.close();
  }
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

type Database = ReturnType<typeof createDatabase>["db"];

/** The account/project the gate issues from. Idempotent, so re-runs reuse it. */
async function ensureAcceptanceTenant(db: Database): Promise<void> {
  await db
    .insert(accounts)
    .values({ id: ACCEPTANCE_ACCOUNT_ID, name: "Timbre Sandbox Acceptance" })
    .onConflictDoNothing();
  await db
    .insert(projects)
    .values({
      id: ACCEPTANCE_PROJECT_ID,
      accountId: ACCEPTANCE_ACCOUNT_ID,
      name: "Sandbox acceptance",
      webhookUrl: "https://example.invalid/sandbox-acceptance",
      // Hardcoded: this harness can never be pointed at production.
      environment: "sandbox",
      rateLimit: 1_000,
    })
    .onConflictDoNothing();
}

/**
 * The CAByS version the gate derives against. Idempotent, so re-runs reuse it.
 *
 * `effectiveFrom` is deliberately far in the past: the emission date is
 * `now()` at finalization, and a version that only takes effect later would
 * fail the run with `catalog_unavailable` for a reason that has nothing to do
 * with Hacienda.
 */
async function ensureAcceptanceCatalog(
  db: Database,
  log: (message: string, context?: Record<string, unknown>) => void,
): Promise<void> {
  const result = await ensureCabysCodesAreInForce(db, {
    versionId: ACCEPTANCE_CATALOG_VERSION_ID,
    sourceUri: "test://sandbox-acceptance",
    sourceSha256: "sandbox-acceptance",
    asOf: acceptanceCatalogEffectiveFrom(),
    codes: ACCEPTANCE_CABYS_CODES,
  });

  log("Acceptance catalog in force", {
    versionId: result.versionId,
    reusedExisting: result.reusedExisting,
    deactivatedVersionId: result.deactivatedVersionId,
  });
}

async function onboardSandboxIssuer(
  db: Database,
  keyProvider: KeyProvider,
  config: AppConfig,
  credentials: SandboxCredentials,
  log: (message: string, context?: Record<string, unknown>) => void,
): Promise<string> {
  const issuerService = createIssuerService({
    repository: createIssuersStore(db),
    signatureProvider: new XadesSignatureProvider(),
    keyProvider,
    // The real client against the real sandbox IdP: this harness exists to
    // prove the whole stack works, so its credential save runs the same
    // preflight a customer's would.
    authClient: createHaciendaAuthClient(resolveHaciendaAuthEndpoints(config), {
      timeoutMs: config.haciendaAuthTimeoutMs,
    }),
  });

  const [existing] = await db
    .select({ id: issuerProfiles.id })
    .from(issuerProfiles)
    .where(eq(issuerProfiles.accountId, ACCEPTANCE_ACCOUNT_ID))
    .limit(1);

  if (existing) {
    // Re-upload on every run: the certificate on disk is the source of truth
    // and may have been renewed since the last acceptance run.
    await issuerService.uploadCertificate(ACCEPTANCE_ACCOUNT_ID, {
      certificate: credentials.certificate,
      certificatePassword: credentials.certificatePin,
    });
  } else {
    await issuerService.onboardIssuerProfile(ACCEPTANCE_ACCOUNT_ID, {
      // The profile identification feeds the numeric-only Clave field, so it
      // is stored in bare document form; the certificate match above accepts
      // either form of the same cédula.
      identification: documentIdentification(credentials.issuerIdentification),
      tradeName: credentials.issuerName,
      certificate: credentials.certificate,
      certificatePassword: credentials.certificatePin,
    });
  }
  // The onboarding service validated the certificate against the issuer's
  // identification, so a mismatched certificate has already failed by here.
  log("Onboarded the sandbox issuer certificate");

  await issuerService.setEnvironmentCredential(ACCEPTANCE_ACCOUNT_ID, {
    environment: "sandbox",
    haciendaUsername: credentials.haciendaUsername,
    haciendaPassword: credentials.haciendaPassword,
  });

  const activities = await issuerService.listActivities(ACCEPTANCE_ACCOUNT_ID);
  if (!activities.some((activity) => activity.code === credentials.activityCode)) {
    await issuerService.addActivity(ACCEPTANCE_ACCOUNT_ID, {
      code: credentials.activityCode,
      name: "Sandbox acceptance activity",
      isDefault: true,
    });
  }

  const [issuer] = await db
    .select({ id: issuerProfiles.id })
    .from(issuerProfiles)
    .where(eq(issuerProfiles.accountId, ACCEPTANCE_ACCOUNT_ID))
    .limit(1);
  if (!issuer) {
    throw new SandboxAcceptanceError("the issuer profile was not persisted");
  }

  const [branch] = await db
    .select({ id: branches.id })
    .from(branches)
    .where(
      and(
        eq(branches.issuerId, issuer.id),
        eq(branches.code, ACCEPTANCE_BRANCH_CODE),
      ),
    )
    .limit(1);
  const branchId =
    branch?.id ??
    (
      await issuerService.createBranch(ACCEPTANCE_ACCOUNT_ID, {
        code: ACCEPTANCE_BRANCH_CODE,
        name: "Sandbox acceptance branch",
      })
    ).id;

  const [terminal] = await db
    .select({ id: terminals.id })
    .from(terminals)
    .where(
      and(
        eq(terminals.branchId, branchId),
        eq(terminals.code, ACCEPTANCE_TERMINAL_CODE),
      ),
    )
    .limit(1);
  if (!terminal) {
    await issuerService.createTerminal(ACCEPTANCE_ACCOUNT_ID, branchId, {
      code: ACCEPTANCE_TERMINAL_CODE,
      name: "Sandbox acceptance terminal",
    });
  }

  return issuer.id;
}

/**
 * A consecutive Hacienda cannot already have seen.
 *
 * Hacienda remembers every `NumeroConsecutivo` a taxpayer has ever filed, in
 * the sandbox too, and refuses a repeat with error **-99** ("la numeración
 * consecutiva ... ya existe en nuestras bases de datos"). The gate used to seed
 * this sequence at 1, which meant it could pass exactly once per taxpayer,
 * ever: the second run collided with the first, and so did every run against a
 * freshly reset local database.
 *
 * Minutes elapsed since 2020-01-01 gives a value that always increases, never
 * repeats, and stays far inside the 10-digit ceiling for centuries. Numbering
 * continuity has no fiscal meaning in the sandbox -- these documents are
 * explicitly not valid for tax purposes -- so a gap between runs costs nothing,
 * while a collision costs the whole run.
 */
function collisionFreeStartingConsecutive(): number {
  const EPOCH = Date.UTC(2020, 0, 1);
  return Math.floor((Date.now() - EPOCH) / 60_000);
}

/**
 * The numbering sequence the acceptance invoice draws its consecutive from.
 *
 * `greatest` rather than a plain insert-or-ignore: an existing row is never
 * moved BACKWARDS (which would re-collide with what this deployment already
 * filed), but a row left behind at a low value by an earlier reset is lifted
 * clear of anything Hacienda has on record.
 */
async function ensureNumberingSequence(
  db: Database,
  issuerId: string,
): Promise<void> {
  const floor = collisionFreeStartingConsecutive();

  await db
    .insert(sequences)
    .values({
      issuerId,
      environment: "sandbox",
      branchCode: ACCEPTANCE_BRANCH_CODE,
      terminalCode: ACCEPTANCE_TERMINAL_CODE,
      documentType: "FE",
      nextConsecutiveNumber: floor,
    })
    .onConflictDoUpdate({
      target: [
        sequences.issuerId,
        sequences.environment,
        sequences.branchCode,
        sequences.terminalCode,
        sequences.documentType,
      ],
      set: {
        nextConsecutiveNumber: sql`greatest(${sequences.nextConsecutiveNumber}, ${floor})`,
      },
    });
}

interface DriveOptions {
  db: Database;
  keyProvider: KeyProvider;
  config: AppConfig;
  invoiceId: string;
  deadlineMs: number;
  maxPollWaitMs: number;
  log: (message: string, context?: Record<string, unknown>) => void;
}

const TERMINAL: readonly InvoiceStatus[] = [
  "accepted",
  "rejected",
  "permanent_error",
];

/**
 * Run the production state machine in-process until Hacienda answers or the
 * deadline expires. `scheduleFollowUp` is captured rather than enqueued: the
 * processor decides WHEN the next step should happen, and this loop simply
 * waits that long (bounded by `maxPollWaitMs` so the deadline stays responsive).
 */
async function driveToTerminalState(
  options: DriveOptions,
): Promise<{ status: InvoiceStatus; invocations: number }> {
  const { db, keyProvider, config, invoiceId, deadlineMs, maxPollWaitMs, log } =
    options;
  const repository = createInvoiceProcessorRepository(db);
  let requestedDelayMs = 0;

  const processInvoice = createInvoiceProcessor({
    repository,
    issuers: createIssuersStore(db),
    keyProvider,
    signatureProvider: new XadesSignatureProvider(),
    authClient: createHaciendaAuthClient(resolveHaciendaAuthEndpoints(config), {
      timeoutMs: config.haciendaAuthTimeoutMs,
    }),
    receptionClient: createHaciendaReceptionClient(
      resolveHaciendaReceptionEndpoints(config),
    ),
    scheduleFollowUp: async (_invoiceId, delayMs) => {
      requestedDelayMs = delayMs;
    },
    policy: {
      maxAttempts: config.invoiceMaxAttempts,
      backoffMs: config.invoiceRetryBackoffMs,
      maxBackoffMs: config.invoiceRetryMaxBackoffMs,
      jitterRatio: config.invoiceRetryJitterRatio,
      pollIntervalMs: config.invoicePollIntervalMs,
      pollMaxAttempts: config.invoicePollMaxAttempts,
    },
    validateXml: (documentType, xml) =>
      validateUnsignedDocumentXml(documentType, xml),
  });

  const deadline = Date.now() + deadlineMs;
  let invocations = 0;
  let result: InvoiceProcessResult | undefined;

  while (Date.now() < deadline) {
    requestedDelayMs = 0;
    result = await processInvoice({ invoiceId });
    invocations += 1;
    log("Fiscal state machine step", {
      status: result.status,
      outcome: result.outcome,
      transitions: result.transitions,
    });

    if (result.status && TERMINAL.includes(result.status)) {
      return { status: result.status, invocations };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    await Bun.sleep(
      Math.max(250, Math.min(requestedDelayMs || 1_000, maxPollWaitMs, remaining)),
    );
  }

  throw new SandboxAcceptanceError(
    `Hacienda did not reach a terminal state within ${deadlineMs} ms (last status: ${result?.status ?? "unknown"}); the invoice remains in the database for inspection`,
  );
}

async function collectArtifacts(
  repository: ReturnType<typeof createInvoiceRepository>,
  invoiceId: string,
  status: InvoiceStatus,
): Promise<{
  evidence: SandboxArtifactEvidence[];
  signedXml: Uint8Array | null;
  haciendaResponse: Uint8Array | null;
}> {
  const evidence: SandboxArtifactEvidence[] = [];
  let signedXml: Uint8Array | null = null;
  let haciendaResponse: Uint8Array | null = null;

  for (const type of [
    GENERATED_XML_ARTIFACT,
    SIGNED_XML_ARTIFACT,
    HACIENDA_RESPONSE_ARTIFACT,
  ] as InvoiceArtifactType[]) {
    const outcome = await repository.downloadArtifact(
      ACCEPTANCE_PROJECT_ID,
      invoiceId,
      type,
    );
    if (outcome.kind !== "artifact") {
      if (type === HACIENDA_RESPONSE_ARTIFACT) {
        // Hacienda does not always attach a response document; the terminal
        // `ind-estado` is the verdict, and it is already recorded.
        continue;
      }
      throw new SandboxAcceptanceError(
        `the '${type}' artifact is missing for a '${status}' invoice`,
      );
    }
    const artifact = outcome.artifact;
    evidence.push({
      type,
      sha256: artifact.sha256,
      bytes: artifact.content.length,
      hashMatches: sha256Hex(artifact.content) === artifact.sha256,
    });
    if (type === SIGNED_XML_ARTIFACT) {
      signedXml = artifact.content;
    }
    if (type === HACIENDA_RESPONSE_ARTIFACT) {
      haciendaResponse = artifact.content;
    }
  }

  return { evidence, signedXml, haciendaResponse };
}
