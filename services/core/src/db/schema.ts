import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { CalculatedInvoiceSnapshot } from "../fiscal/v4.4/calculator";
import type { ElectronicInvoiceV44Input } from "../fiscal/v4.4/invoice-schema";
import type { ReceiverValidationResult } from "../fiscal/v4.4/receiver";
import type { SaleInvoiceInput } from "../invoices/sale-schema";

/**
 * What `electronic_invoices.input_snapshot` holds, which depends on the row's
 * state and is deliberately not one type:
 *
 *  - While the invoice is a **draft** it is the caller's own sale-shaped
 *    document, exactly as submitted. Nothing has been derived yet, because a
 *    draft has no emission date and therefore no catalog version to derive
 *    against.
 *  - Once **finalized** it is the assembled FE 4.4 input: the caller's
 *    document plus the derived `LineaDetalle[]`, with the authoritative Clave,
 *    NumeroConsecutivo and FechaEmision merged in. That is the shape the XML
 *    generator consumes, and the only shape any row past `draft` ever holds.
 *
 * A draft written BEFORE the derivation cutover holds the old, XSD-shaped
 * caller contract, which is neither of these and is refused at finalization --
 * see `preDerivationDraftKey` in `invoices/sale-schema.ts`.
 */
export type InvoiceInputSnapshot = SaleInvoiceInput | ElectronicInvoiceV44Input;

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});

export const environmentEnum = pgEnum("environment", [
  "sandbox",
  "production",
]);

export const documentTypeEnum = pgEnum("document_type", [
  "FE",
  "TE",
  "NC",
  "ND",
]);

export const taxRegimeEnum = pgEnum("tax_regime", [
  "normal",
  "simplificado",
  "zona_franca",
]);

export const accounts = pgTable("accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  /**
   * How many issuer profiles this account may hold.
   *
   * A TECHNICAL limit the engine enforces, not a licence. Whoever provisions
   * the account decides the number -- a hosted deployment sets it from the
   * customer's plan, a self-hosted one leaves it at the default. The engine
   * never learns what a plan is; it only knows this account admits N issuers,
   * which is what keeps a tier system entirely outside it.
   *
   * Defaults to 1, so every account that existed before this column keeps
   * exactly the behaviour the old unique index gave it.
   */
  maxIssuers: integer("max_issuers").notNull().default(1),
  /**
   * How many real documents this account may file per calendar month.
   *
   * NULLABLE, and null is UNLIMITED rather than zero. Every account that
   * existed before this column has no ceiling, and a migration defaulting
   * them to a number would retroactively cap accounts nobody agreed to cap --
   * the opposite of `max_issuers` above, whose default of 1 preserved exactly
   * the behaviour the old unique index gave.
   *
   * Like `max_issuers`, the engine never learns WHY it is this number. A
   * deployment's control plane owns modes, prices and multipliers; this
   * column is the one bare integer that arrangement projects onto the engine,
   * which is what keeps a tier system entirely outside it.
   *
   * Sandbox is never counted against it. Sandbox documents cost a deployment
   * nothing real, and spending a customer's allowance on their own testing is
   * the opposite of what an allowance is for.
   */
  monthlyDocumentLimit: integer("monthly_document_limit"),
  /**
   * Whether an accepted document from this account is owed a printable
   * representation (`representation_pdf`).
   *
   * Like the two columns above, a bare capability the control plane projects
   * onto the engine: a hosted deployment turns it off for a plan that does
   * not include PDFs, and the engine never learns which plan that is.
   *
   * Defaults to TRUE, so every account that existed before this column --
   * and every self-hosted deployment, which has no control plane to set it
   * -- keeps rendering exactly as it did. A default of false would silently
   * stop PDFs for every customer of a deployment that had not decided yet.
   *
   * Read once, at acceptance, and recorded on the document's render row: a
   * later change applies to documents accepted from then on, never to ones
   * already decided.
   */
  representationEnabled: boolean("representation_enabled")
    .notNull()
    .default(true),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
}).enableRLS();

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id),
    name: text("name").notNull(),
    webhookUrl: text("webhook_url").notNull(),
    environment: environmentEnum("environment").notNull(),
    rateLimit: integer("rate_limit").notNull(),
  },
  (table) => [index("projects_account_id_idx").on(table.accountId)],
).enableRLS();

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    keyHash: text("key_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    /**
     * When the key last authenticated a request, accurate to the recording
     * interval rather than the second -- see `middleware/api-key-usage.ts`.
     * Null until its first use.
     */
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("api_keys_key_hash_unique").on(table.keyHash),
    index("api_keys_project_id_idx").on(table.projectId),
  ],
).enableRLS();

export const issuerProfiles = pgTable(
  "issuer_profiles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id),
    identification: text("identification").notNull(),
    tradeName: text("trade_name").notNull(),
    /**
     * The issuer's tax regime. Drives derivation: `simplificado` charges no
     * IVA, and `zona_franca` is deliberately unmodelled and refuses rather
     * than guess -- whether its sales are exento or exonerado is not
     * established by any source in this repository.
     */
    taxRegime: taxRegimeEnum("tax_regime").notNull().default("normal"),
    /**
     * When the regime was last set. A regime change's date is exactly what
     * decides which past documents derived correctly (provenance records the
     * regime each invoice used), so a replacement without a date would leave
     * that question unanswerable.
     */
    taxRegimeUpdatedAt: timestamp("tax_regime_updated_at", {
      withTimezone: true,
    })
      .notNull()
      .defaultNow(),
    certificateP12: bytea("certificate_p12").notNull(),
    certificatePassword: text("certificate_password").notNull(),
    /*
     * The stored certificate's validity window, recorded when the container
     * was parsed at upload. NULLABLE, and null means unknown rather than
     * fine: every profile onboarded before these columns existed has no
     * window, and a backfill would have to unwrap each password from the KMS
     * to re-parse a container we already refused to keep plaintext. Those
     * rows get a real window the next time their certificate is rotated.
     *
     * Recorded rather than derived because expiry is checked ONCE, at upload,
     * and the window keeps moving afterwards. Without these columns a
     * certificate that lapses in a month leaves every other readiness signal
     * on the issuer listing reading green while every filing dies at signing.
     */
    certificateNotBefore: timestamp("certificate_not_before", {
      withTimezone: true,
    }),
    certificateNotAfter: timestamp("certificate_not_after", {
      withTimezone: true,
    }),
    /** SHA-256 of the certificate, hex. Tells two uploads apart in support. */
    certificateFingerprint: text("certificate_fingerprint"),
    active: boolean("active").notNull().default(true),
  },
  (table) => [
    /**
     * NOT unique any more. An account may hold several taxpayers -- a gestoría
     * or an ERP issuing on behalf of its clients -- bounded by
     * `accounts.max_issuers` rather than by the schema.
     *
     * Dropping the uniqueness opens no cross-tenant hole: `findIssuerTaxProfile`
     * joins the issuer to the calling project THROUGH the account, so a project
     * can still only name an issuer of its own account, whether that account
     * holds one or fifty.
     */
    index("issuer_profiles_account_id_idx").on(table.accountId),
  ],
).enableRLS();

/**
 * Presentation data for an issuer's printed representation. Deliberately a
 * SEPARATE table rather than columns on `issuer_profiles`: that row is read on
 * every issuance and must not carry a logo. Nothing here is a fiscal field, and
 * an issuer with no row renders a correct, unbranded document.
 */
export const issuerBranding = pgTable("issuer_branding", {
  issuerProfileId: uuid("issuer_profile_id")
    .primaryKey()
    .references(() => issuerProfiles.id, { onDelete: "cascade" }),
  logo: bytea("logo"),
  logoContentType: text("logo_content_type"),
  logoSha256: text("logo_sha256"),
  accentColor: text("accent_color"),
  contactPhone: text("contact_phone"),
  contactEmail: text("contact_email"),
  contactWebsite: text("contact_website"),
  /** `band` (a full-width accent header) or `minimal`. Null renders `band`. */
  headerStyle: text("header_style"),
  /** `left` or `center`. Null renders `left`. */
  logoPosition: text("logo_position"),
  /** Free text printed above the fiscal band, e.g. a thank-you line. */
  footerNote: text("footer_note"),
  /** Free text for how to pay: IBAN accounts, SINPE Móvil number. */
  paymentInstructions: text("payment_instructions"),
  /** Whether the line table carries the CAByS column. Off: a buyer reads descriptions, not codes. */
  showLineCodes: boolean("show_line_codes").notNull().default(false),
  /**
   * Whether the representation draws a QR code. Off by default because the
   * QR is SUSPENDED by MH-DGT-RES-0027-2024, Transitorio III, until the DGT
   * announces its entry into force -- see `representation/qr.ts`.
   */
  qrEnabled: boolean("qr_enabled").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
}).enableRLS();

export type IssuerBrandingRow = typeof issuerBranding.$inferSelect;

export const issuerEnvironmentCredentials = pgTable(
  "issuer_environment_credentials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    issuerId: uuid("issuer_id")
      .notNull()
      .references(() => issuerProfiles.id),
    environment: environmentEnum("environment").notNull(),
    haciendaUsername: text("hacienda_username").notNull(),
    haciendaPassword: text("hacienda_password").notNull(),
    /**
     * When these credentials were last given a definitive answer by
     * Hacienda's IdP, and what it said. Two columns, not three: a row with
     * `verifiedAt` set and `verificationError` null was accepted; both set
     * is a rejection carrying the redacted IdP text; both null has never
     * been checked. An attempt that could not reach Hacienda learned
     * nothing about the credentials and writes neither — see
     * `setEnvironmentCredential`. Storing an unreachable attempt here would
     * record a verdict Hacienda never gave.
     *
     * Both columns are cleared by the upsert that replaces the credential
     * (see `db/issuers-store.ts`), so a verdict never outlives the secret it
     * described: a replacement the preflight could not check reads as never
     * checked, not as the previous password's "accepted".
     */
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verificationError: text("verification_error"),
  },
  (table) => [
    uniqueIndex("issuer_environment_credentials_issuer_env_unique").on(
      table.issuerId,
      table.environment,
    ),
  ],
).enableRLS();

export const issuerActivities = pgTable(
  "issuer_activities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    issuerId: uuid("issuer_id")
      .notNull()
      .references(() => issuerProfiles.id),
    code: text("code").notNull(),
    name: text("name").notNull(),
    isDefault: boolean("is_default").notNull().default(false),
  },
  (table) => [
    uniqueIndex("issuer_activities_issuer_id_code_unique").on(
      table.issuerId,
      table.code,
    ),
  ],
).enableRLS();

export const branches = pgTable(
  "branches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    issuerId: uuid("issuer_id")
      .notNull()
      .references(() => issuerProfiles.id),
    code: text("code").notNull(),
    name: text("name").notNull(),
    active: boolean("active").notNull().default(true),
  },
  (table) => [
    uniqueIndex("branches_issuer_id_code_unique").on(
      table.issuerId,
      table.code,
    ),
  ],
).enableRLS();

export const terminals = pgTable(
  "terminals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    branchId: uuid("branch_id")
      .notNull()
      .references(() => branches.id),
    code: text("code").notNull(),
    name: text("name").notNull(),
    active: boolean("active").notNull().default(true),
  },
  (table) => [
    uniqueIndex("terminals_branch_id_code_unique").on(
      table.branchId,
      table.code,
    ),
  ],
).enableRLS();

export const sequences = pgTable(
  "sequences",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    issuerId: uuid("issuer_id")
      .notNull()
      .references(() => issuerProfiles.id),
    environment: environmentEnum("environment").notNull(),
    branchCode: text("branch_code").notNull(),
    terminalCode: text("terminal_code").notNull(),
    documentType: documentTypeEnum("document_type").notNull(),
    nextConsecutiveNumber: bigint("next_consecutive_number", {
      mode: "number",
    })
      .notNull()
      .default(1),
  },
  (table) => [
    uniqueIndex("sequences_issuer_env_branch_terminal_doctype_unique").on(
      table.issuerId,
      table.environment,
      table.branchCode,
      table.terminalCode,
      table.documentType,
    ),
  ],
).enableRLS();

/**
 * The complete electronic-invoice lifecycle.
 *
 * `draft` (created, mutable intent, no fiscal number), `finalized`
 * (receiver-validated, calculated, numbered, snapshot frozen) and `queued`
 * (handed off to the fiscal worker) are owned by `invoices/service.ts`.
 * Everything from `generated` onwards is owned by the worker state machine in
 * `invoices/processor.ts`:
 *
 * - `generated`  — the unsigned FE 4.4 XML exists as an artifact;
 * - `signed`     — the XAdES-signed XML exists as an artifact (written once, ever);
 * - `submitted`  — a POST to Hacienda is in flight or its outcome is unknown.
 *                  This value is committed BEFORE the first POST, so it is the
 *                  durable "query by key before ever POSTing again" marker;
 * - `processing` — Hacienda acknowledged receipt; polling for `ind-estado`;
 * - `accepted` / `rejected` — Hacienda's terminal fiscal verdict;
 * - `retry_pending`   — a bounded, jittered retry is scheduled (see
 *                       `retry_from_status` for the stage it resumes at);
 * - `permanent_error` — terminal failure: a non-retryable error, an exhausted
 *                       retry budget, or an exhausted polling window.
 *
 * Enum values are append-only: Postgres cannot remove one, and old rows carry
 * historical values forever.
 */
export const invoiceStatusEnum = pgEnum("invoice_status", [
  "draft",
  "finalized",
  "queued",
  "generated",
  "signed",
  "submitted",
  "processing",
  "accepted",
  "rejected",
  "retry_pending",
  "permanent_error",
]);

/**
 * Header row: relational columns worth filtering/indexing on, plus the canonical
 * versioned snapshot. `inputSnapshot` holds whichever shape the row's state
 * calls for (see `InvoiceInputSnapshot` above); `calculatedSnapshot` is the
 * frozen `CalculatedInvoiceSnapshot` — the calculator's output plus the
 * tax provenance behind it. `calculatedSnapshot` is null while the invoice is a
 * draft and, once the invoice is finalized, both are made immutable at the
 * database level by the `enforce_electronic_invoice_snapshot_immutable` trigger
 * (see migration 0002), not merely by repository convention.
 */
export const electronicInvoices = pgTable(
  "electronic_invoices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    issuerId: uuid("issuer_id")
      .notNull()
      .references(() => issuerProfiles.id),
    environment: environmentEnum("environment").notNull(),
    documentType: documentTypeEnum("document_type").notNull(),
    status: invoiceStatusEnum("status").notNull().default("draft"),
    branchCode: text("branch_code").notNull(),
    terminalCode: text("terminal_code").notNull(),
    /** Client-supplied idempotency key (project-scoped); null when none supplied. */
    idempotencyKey: text("idempotency_key"),
    /** SHA-256 of the canonical create request; detects a reused key with a different body. */
    requestFingerprint: text("request_fingerprint"),
    /** Authoritative 50-char Clave; null until finalized. */
    clave: text("clave"),
    /** Authoritative 20-digit NumeroConsecutivo; null until finalized. */
    numeroConsecutivo: text("numero_consecutivo"),
    /** Raw sequence value consumed at finalization; null until finalized. */
    consecutive: bigint("consecutive", { mode: "number" }),
    /** Emission instant fed to both the Clave and FechaEmision; null until finalized. */
    emissionDate: timestamp("emission_date", { withTimezone: true }),
    /** Authoritative TotalComprobante (decimal string) copied out for queries; null until finalized. */
    totalComprobante: numeric("total_comprobante", { precision: 18, scale: 5 }),
    currency: text("currency"),
    snapshotVersion: integer("snapshot_version").notNull().default(1),
    inputSnapshot: jsonb("input_snapshot").$type<InvoiceInputSnapshot>(),
    calculatedSnapshot:
      jsonb("calculated_snapshot").$type<CalculatedInvoiceSnapshot>(),
    receiverValidation:
      jsonb("receiver_validation").$type<ReceiverValidationResult>(),
    /**
     * The CAByS catalog version whose rates produced this invoice's tax.
     * Part of the frozen fiscal snapshot -- see the immutability trigger --
     * because a pin that could later change would be worse than no pin.
     * Null on invoices issued before catalog-driven derivation existed.
     */
    cabysCatalogVersionId: uuid("cabys_catalog_version_id").references(
      () => cabysCatalogVersions.id,
    ),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finalizedAt: timestamp("finalized_at", { withTimezone: true }),
    // --- Worker bookkeeping -------------------------------------
    // None of these are part of the frozen fiscal snapshot, so the
    // `electronic_invoices_snapshot_immutable` trigger deliberately ignores
    // them: they are the mutable, operational half of the row.
    /** Retryable failures consumed so far, against `INVOICE_MAX_ATTEMPTS`. */
    attempts: integer("attempts").notNull().default(0),
    /** Non-terminal Hacienda polls so far, against `INVOICE_POLL_MAX_ATTEMPTS`. */
    pollAttempts: integer("poll_attempts").notNull().default(0),
    /** Not-before instant for a scheduled retry; null when none is pending. */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    /**
     * The stage a `retry_pending` invoice resumes at. Recorded explicitly rather
     * than inferred from which artifacts exist, so resuming can never guess
     * wrong about whether a submission was already attempted.
     */
    retryFromStatus: invoiceStatusEnum("retry_from_status"),
    /** Sanitized, truncated summary of the most recent failure. */
    lastError: text("last_error"),
  },
  (table) => [
    uniqueIndex("electronic_invoices_project_idempotency_key_unique")
      .on(table.projectId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} is not null`),
    uniqueIndex("electronic_invoices_clave_unique")
      .on(table.clave)
      .where(sql`${table.clave} is not null`),
    /*
     * The second line of defence behind `allocateNumbering`'s row lock. The
     * Clave index above cannot catch a repeated consecutive: the Clave also
     * carries the emission date and a random security code, so two documents
     * under one number have two different Claves. `numeroConsecutivo` already
     * encodes branch, terminal and document type, so scoping it to the issuer
     * and environment is exactly the space one `sequences` row numbers.
     */
    uniqueIndex("electronic_invoices_issuer_env_numero_consecutivo_unique")
      .on(table.issuerId, table.environment, table.numeroConsecutivo)
      .where(sql`${table.numeroConsecutivo} is not null`),
    index("electronic_invoices_project_id_idx").on(table.projectId),
    index("electronic_invoices_issuer_id_idx").on(table.issuerId),
    index("electronic_invoices_status_idx").on(table.status),
  ],
).enableRLS();

/**
 * Per-line relational projection of the frozen invoice. The full line detail
 * already lives inside `calculatedSnapshot`, so this table is a denormalized
 * index, not the source of truth: it exists so lines can be filtered/aggregated
 * in SQL (e.g. "every invoice touching this CAByS code", per-line goods/services
 * reporting) without unpacking JSONB. Populated only at finalization.
 */
export const electronicInvoiceLines = pgTable(
  "electronic_invoice_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => electronicInvoices.id),
    numeroLinea: integer("numero_linea").notNull(),
    codigoCabys: text("codigo_cabys").notNull(),
    detalle: text("detalle").notNull(),
    kind: text("kind").notNull(),
    status: text("status").notNull(),
    montoTotalLinea: numeric("monto_total_linea", { precision: 18, scale: 5 })
      .notNull(),
    lineSnapshot: jsonb("line_snapshot").notNull(),
  },
  (table) => [
    uniqueIndex("electronic_invoice_lines_invoice_linea_unique").on(
      table.invoiceId,
      table.numeroLinea,
    ),
    index("electronic_invoice_lines_codigo_cabys_idx").on(table.codigoCabys),
  ],
).enableRLS();

/**
 * Fiscal-artifact sink for the signed XML, Hacienda response, PDF, etc. This
 * task does NOT populate it (Tasks 10-13 produce those artifacts); the table
 * exists so those tasks have a stable, hash-addressed home to write into.
 * `artifactType` is free text rather than an enum so the downstream tasks can
 * define their own artifact taxonomy without a migration.
 */
export const electronicInvoiceArtifacts = pgTable(
  "electronic_invoice_artifacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => electronicInvoices.id),
    artifactType: text("artifact_type").notNull(),
    content: bytea("content").notNull(),
    sha256: text("sha256").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("electronic_invoice_artifacts_invoice_id_idx").on(table.invoiceId),
    uniqueIndex("electronic_invoice_artifacts_invoice_type_unique").on(
      table.invoiceId,
      table.artifactType,
    ),
  ],
).enableRLS();

/**
 * The render outbox. A row here means "this document is owed a PDF"; it is
 * written by the same transaction that marks the invoice `accepted`, so the
 * two facts cannot disagree.
 *
 * This is a Postgres queue, claimed with FOR UPDATE SKIP LOCKED, for the same
 * reason `webhook_deliveries` is one (see `webhooks/delivery.ts`): a BullMQ
 * add writes to Redis and cannot join the transition's transaction, which is
 * the whole guarantee being bought here.
 */
export const representationRenders = pgTable(
  "representation_renders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Cascades, unlike the invoice's other children. A render row is a debt,
    // not fiscal evidence: if the document it is owed to is gone there is
    // nothing left to render, and an orphan row would be `pending` and due
    // forever, claimed on every sweep. `issuer_branding` cascades for the same
    // reason. In production invoices are never deleted, so this only ever
    // fires in tests.
    //
    // What this does NOT cover, measured rather than assumed: ON DELETE
    // CASCADE is enforced by referential-integrity TRIGGERS, and
    // `SET LOCAL session_replication_role = replica` disables exactly those.
    // A teardown helper that deletes invoices in replica mode -- which several
    // suites do, to get past the append-only event trigger -- still strands
    // render rows and must delete `representation_renders` itself. The cascade
    // makes ordinary deletes safe; it is not a substitute for that.
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => electronicInvoices.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("representation_renders_invoice_unique").on(table.invoiceId),
    index("representation_renders_due_idx").on(
      table.status,
      table.nextAttemptAt,
    ),
  ],
).enableRLS();

/**
 * Append-only audit log: one row per lifecycle transition. Enforced immutable
 * (no UPDATE/DELETE) at the database level by the
 * `electronic_invoice_events_append_only` trigger in migration 0002.
 */
export const electronicInvoiceEvents = pgTable(
  "electronic_invoice_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Monotonic insertion order — the reliable total order for this append-only log. */
    seq: bigserial("seq", { mode: "number" }).notNull(),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => electronicInvoices.id),
    eventType: text("event_type").notNull(),
    fromStatus: invoiceStatusEnum("from_status"),
    toStatus: invoiceStatusEnum("to_status"),
    detail: jsonb("detail"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("electronic_invoice_events_invoice_id_idx").on(table.invoiceId),
  ],
).enableRLS();

/**
 * The webhook outbox.
 *
 * A project registers one or more endpoints; every webhook-worthy invoice
 * lifecycle event is turned into one `webhook_deliveries` row per active
 * endpoint **inside the same transaction that appended the event**, so an
 * invoice can never reach a terminal fiscal state without its notification
 * being durably owed. Delivery itself is a separate, at-least-once worker: it
 * only ever writes to `webhook_deliveries`, never to `electronic_invoices`.
 */
export const webhookEndpoints = pgTable(
  "webhook_endpoints",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    url: text("url").notNull(),
    description: text("description"),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    /**
     * Set when a delivery to this endpoint used up its retries while the
     * endpoint was healthy, cleared by the next successful delivery. Only the
     * null -> set transition announces `webhook_endpoint.failing`, so one
     * outage is one announcement however many deliveries fail in it.
     */
    failingSince: timestamp("failing_since", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("webhook_endpoints_project_url_unique").on(
      table.projectId,
      table.url,
    ),
    index("webhook_endpoints_project_id_idx").on(table.projectId),
  ],
).enableRLS();

/**
 * Signing secrets, one row per generation, so a rotation can OVERLAP: the new
 * secret is inserted immediately while the previous one keeps a bounded
 * `expiresAt` in the future. Every non-expired secret signs every payload (the
 * signature header carries one `v1=` value per secret), so a consumer that has
 * only rolled out one of the two still verifies successfully.
 *
 * `secret` holds base64 of the AES-GCM envelope from `lib/crypto.ts` — the
 * plaintext is returned to the caller exactly once, at creation/rotation.
 */
export const webhookEndpointSecrets = pgTable(
  "webhook_endpoint_secrets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    endpointId: uuid("endpoint_id")
      .notNull()
      .references(() => webhookEndpoints.id),
    secret: text("secret").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Null while current; set to the end of the overlap window on rotation. */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (table) => [
    index("webhook_endpoint_secrets_endpoint_id_idx").on(table.endpointId),
  ],
).enableRLS();

export const webhookDeliveryStatusEnum = pgEnum("webhook_delivery_status", [
  "pending",
  "delivered",
  "failed",
]);

/**
 * The outbox itself. `payload` stores the canonical JSON **bytes** as text
 * rather than JSONB on purpose: those exact bytes are what the HMAC covers, and
 * a JSONB round-trip is free to reorder keys and renormalize numbers, which
 * would invalidate the signature a consumer recomputes.
 *
 * `id` IS the delivery identifier consumers deduplicate on, and it is stable
 * across every retry of the same delivery.
 */
export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    endpointId: uuid("endpoint_id")
      .notNull()
      .references(() => webhookEndpoints.id),
    /** Null for an operator-triggered test delivery, which has no invoice. */
    invoiceId: uuid("invoice_id").references(() => electronicInvoices.id),
    /** The append-only event this delivery reports; null for a test delivery. */
    eventId: uuid("event_id").references(() => electronicInvoiceEvents.id),
    eventType: text("event_type").notNull(),
    status: webhookDeliveryStatusEnum("status").notNull().default("pending"),
    payload: text("payload").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastStatusCode: integer("last_status_code"),
    /** Redacted, truncated sample of the consumer's response body. */
    lastResponseSample: text("last_response_sample"),
    lastError: text("last_error"),
    lastDurationMs: integer("last_duration_ms"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    // One delivery per (endpoint, event), so a replayed transition or a
    // duplicate worker cannot double-notify a consumer.
    uniqueIndex("webhook_deliveries_endpoint_event_unique")
      .on(table.endpointId, table.eventId)
      .where(sql`${table.eventId} is not null`),
    index("webhook_deliveries_due_idx").on(table.status, table.nextAttemptAt),
    index("webhook_deliveries_invoice_id_idx").on(table.invoiceId),
  ],
).enableRLS();

export type Account = typeof accounts.$inferSelect;
export type Project = typeof projects.$inferSelect;
export type ApiKey = typeof apiKeys.$inferSelect;
export type IssuerProfile = typeof issuerProfiles.$inferSelect;
export type IssuerEnvironmentCredential =
  typeof issuerEnvironmentCredentials.$inferSelect;
export type IssuerActivity = typeof issuerActivities.$inferSelect;
export type Branch = typeof branches.$inferSelect;
export type Terminal = typeof terminals.$inferSelect;
export type Sequence = typeof sequences.$inferSelect;
export type ElectronicInvoice = typeof electronicInvoices.$inferSelect;
export type ElectronicInvoiceLine = typeof electronicInvoiceLines.$inferSelect;
export type ElectronicInvoiceArtifact =
  typeof electronicInvoiceArtifacts.$inferSelect;
export type ElectronicInvoiceEvent =
  typeof electronicInvoiceEvents.$inferSelect;
export type WebhookEndpoint = typeof webhookEndpoints.$inferSelect;
export type WebhookEndpointSecret =
  typeof webhookEndpointSecrets.$inferSelect;
export type WebhookDelivery = typeof webhookDeliveries.$inferSelect;

/**
 * One row per ingested CAByS catalog revision. Versions are immutable: a
 * revision produces a new row, never an edit to an existing one, because an
 * invoice pins the version that produced its tax and that pin has to stay
 * meaningful for as long as the invoice is fiscally relevant.
 *
 * `active` defaults to FALSE so an ingest can be inspected before it becomes
 * authoritative. Activation is a separate, deliberate step.
 */
export const cabysCatalogVersions = pgTable(
  "cabys_catalog_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Where the artifact came from, e.g. a BCCR bulk file URL. */
    sourceUri: text("source_uri").notNull(),
    /** SHA-256 of the ingested artifact; makes ingestion idempotent by content. */
    sourceSha256: text("source_sha256").notNull(),
    /**
     * The date this revision takes effect. `mode: "string"` keeps it a plain
     * YYYY-MM-DD with no timezone, so an effective date cannot shift by a day
     * depending on where the process runs.
     */
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    /** Rows ingested. A cheap corruption check against the next ingest. */
    codeCount: integer("code_count").notNull(),
    ingestedAt: timestamp("ingested_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    active: boolean("active").notNull().default(false),
  },
  (table) => [
    uniqueIndex("cabys_catalog_versions_source_sha256_unique").on(
      table.sourceSha256,
    ),
    uniqueIndex("cabys_catalog_versions_active_effective_from_unique")
      .on(table.effectiveFrom)
      .where(sql`${table.active}`),
  ],
).enableRLS();

/**
 * The catalog itself, one row per code per version.
 *
 * `rate` is the catalog's raw IVA percentage -- NOT a `CodigoTarifaIVA`. The
 * mapping from a percentage to a tariff code needs context this table does not
 * have and belongs to tax derivation.
 *
 * `status` is Hacienda's `estado` passed through verbatim. Its semantics are
 * unestablished (it came back empty on every observed row), so it is stored so
 * the data is not lost, and NOTHING may branch on it until that changes.
 */
export const cabysCodes = pgTable(
  "cabys_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    versionId: uuid("version_id")
      .notNull()
      .references(() => cabysCatalogVersions.id),
    code: text("code").notNull(),
    description: text("description").notNull(),
    rate: numeric("rate", { precision: 5, scale: 2 }).notNull(),
    isService: boolean("is_service").notNull(),
    status: text("status").notNull().default(""),
    categories: jsonb("categories").$type<string[]>().notNull(),
  },
  (table) => [
    uniqueIndex("cabys_codes_version_code_unique").on(
      table.versionId,
      table.code,
    ),
  ],
).enableRLS();

/**
 * Findings from the drift detector: places where Hacienda's live catalog no
 * longer agrees with the active snapshot.
 *
 * These are a signal for an operator, not an instruction to the system. An
 * automatic correction would silently change the tax on in-flight invoices,
 * which is the exact failure the snapshot model exists to prevent, so a human
 * ingests a new version in response.
 */
export const cabysDriftEvents = pgTable(
  "cabys_drift_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    versionId: uuid("version_id")
      .notNull()
      .references(() => cabysCatalogVersions.id),
    code: text("code").notNull(),
    /** "rate_changed" | "code_absent_upstream" */
    kind: text("kind").notNull(),
    snapshotRate: numeric("snapshot_rate", { precision: 5, scale: 2 }).notNull(),
    /** Null when the code is absent upstream entirely. */
    liveRate: numeric("live_rate", { precision: 5, scale: 2 }),
    detectedAt: timestamp("detected_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [
    index("cabys_drift_events_version_id_idx").on(table.versionId),
  ],
).enableRLS();

export type CabysCatalogVersion = typeof cabysCatalogVersions.$inferSelect;
export type CabysCode = typeof cabysCodes.$inferSelect;
export type CabysDriftEvent = typeof cabysDriftEvents.$inferSelect;
