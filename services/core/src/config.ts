import { z } from "zod";

const environmentSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  DATABASE_URL: z.url(),
  /**
   * The restricted `timbre_app` NOBYPASSRLS role's connection string (RLS
   * phase 2). Optional and absent by default: the
   * role is created once, by hand, per environment, and every environment
   * without it configured runs exactly as it always has, with shadow-mode
   * verification skipped rather than degraded.
   */
  APP_DATABASE_URL: z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === "" ? undefined : value.trim())),
  REDIS_URL: z.url(),
  /**
   * Error reporting (`lib/error-reporter.ts`). Unset means off: local runs,
   * tests and CI never send anything anywhere.
   */
  SENTRY_DSN: z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === "" ? undefined : value.trim())),
  SENTRY_ENVIRONMENT: z.string().min(1).default("production"),
  TIMBRE_MASTER_KEY: z.string().transform((value, context) => {
    const key = Buffer.from(value, "base64");

    if (key.length !== 32) {
      context.addIssue({
        code: "custom",
        message: "TIMBRE_MASTER_KEY must be a base64-encoded 32-byte key",
      });
      return z.NEVER;
    }

    return key;
  }),
  /**
   * Key rotation. All three are optional and only mean
   * something together: when `TIMBRE_KEY_CURRENT_ID` and `TIMBRE_KEY_CURRENT`
   * are set, new secrets are sealed under that identified key while
   * `TIMBRE_MASTER_KEY` keeps opening everything sealed before rotation
   * existed. Absent, the deployment behaves exactly as it always has.
   *
   * See `lib/key-provider.ts` for why the envelope needs an id at all, and
   * `scripts/rotate-keys.ts` for the re-encryption pass.
   */
  TIMBRE_KEY_CURRENT_ID: z
    .string()
    .optional()
    // An EMPTY string means absent, not invalid. `compose.yaml` passes
    // `${TIMBRE_KEY_CURRENT_ID:-}`, so an unset variable arrives as "" -- and a
    // `.min(1)` on that refuses to start the whole service over a variable
    // nobody set. The two sibling key variables already treat "" as absent;
    // this one not doing so is what took the api down.
    .transform((value) => (value === undefined || value.trim() === "" ? undefined : value.trim()))
    .refine(
      (value) => value === undefined || value.length <= 64,
      "TIMBRE_KEY_CURRENT_ID must be at most 64 characters",
    ),
  TIMBRE_KEY_CURRENT: z
    .string()
    .optional()
    .transform((value, context) => {
      if (value === undefined || value.trim() === "") return undefined;
      const key = Buffer.from(value, "base64");
      if (key.length !== 32) {
        context.addIssue({
          code: "custom",
          message: "TIMBRE_KEY_CURRENT must be a base64-encoded 32-byte key",
        });
        return z.NEVER;
      }
      return key;
    }),
  /** Retired keys still needed to open stored rows: `[{"id":"...","key":"base64"}]`. */
  TIMBRE_KEY_PREVIOUS: z
    .string()
    .optional()
    .transform((value, context) => {
      if (value === undefined || value.trim() === "") return [];
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        context.addIssue({
          code: "custom",
          message: "TIMBRE_KEY_PREVIOUS must be JSON: [{\"id\":\"...\",\"key\":\"base64\"}]",
        });
        return z.NEVER;
      }
      if (!Array.isArray(parsed)) {
        context.addIssue({ code: "custom", message: "TIMBRE_KEY_PREVIOUS must be a JSON array" });
        return z.NEVER;
      }
      const keys: { id: string; key: Uint8Array }[] = [];
      for (const entry of parsed) {
        const id = (entry as { id?: unknown })?.id;
        const raw = (entry as { key?: unknown })?.key;
        if (typeof id !== "string" || id === "" || typeof raw !== "string") {
          context.addIssue({
            code: "custom",
            message: "each TIMBRE_KEY_PREVIOUS entry needs a non-empty id and a base64 key",
          });
          return z.NEVER;
        }
        const key = Buffer.from(raw, "base64");
        if (key.length !== 32) {
          context.addIssue({
            code: "custom",
            message: `TIMBRE_KEY_PREVIOUS entry ${JSON.stringify(id)} must be a base64-encoded 32-byte key`,
          });
          return z.NEVER;
        }
        keys.push({ id, key });
      }
      return keys;
    }),
  /**
   * An external key manager speaking the Transit API (OpenBao, or Vault).
   *
   * All four together, or none. Configured, secrets at rest are sealed under a
   * key this process never holds; absent, `TIMBRE_MASTER_KEY` is the custody
   * story and the deployment behaves exactly as it always has.
   */
  TIMBRE_TRANSIT_URL: z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === "" ? undefined : value.trim())),
  TIMBRE_TRANSIT_TOKEN: z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === "" ? undefined : value.trim())),
  TIMBRE_TRANSIT_KEY_NAME: z
    .string()
    .optional()
    .transform((value) =>
      value === undefined || value.trim() === "" ? "timbre-secrets" : value.trim(),
    ),
  TIMBRE_TRANSIT_MOUNT: z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === "" ? "transit" : value.trim())),
  TIMBRE_TRANSIT_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  /**
   * The control-plane bearer token: provisioning accounts, projects and API
   * keys. Held by the deployment's own control plane and by nothing else.
   *
   * **Absent, the control plane is not mounted at all** -- not mounted and
   * always refusing, absent. A self-hosted single taxpayer has nothing to
   * provision, so the surface should not exist for it to be probed.
   *
   * A minimum length is enforced because this token can create an account and
   * mint a key for it. A guessable one is not a weaker deployment, it is a fully
   * compromised one, and a short token is the single most likely way to get
   * there by accident.
   */
  TIMBRE_CONTROL_PLANE_TOKEN: z
    .string()
    .optional()
    .transform((value, context) => {
      if (value === undefined || value.trim() === "") return undefined;
      const token = value.trim();
      if (token.length < 32) {
        context.addIssue({
          code: "custom",
          message:
            "TIMBRE_CONTROL_PLANE_TOKEN must be at least 32 characters: it can create " +
            "accounts and mint API keys, so a guessable one compromises every tenant. " +
            "Generate one with `openssl rand -base64 48`.",
        });
        return z.NEVER;
      }
      return token;
    }),
  INVOICE_QUEUE_NAME: z.string().min(1).default("timbre-invoices"),
  WORKER_MAX_ATTEMPTS: z.coerce.number().int().positive().default(10),
  WORKER_BACKOFF_MS: z.coerce.number().int().positive().default(1_000),
  RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),
  API_DOCS_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  /**
   * Hacienda's PUBLIC taxpayer-registry lookup. Unlike the reception and IdP
   * endpoints this one needs no credentials, and its contract was mapped
   * directly against the live service on 2026-07-25 (see
   * `hacienda/registry-client.ts` and the gated `registry-live.test.ts`):
   * `GET {baseUrl}?identificacion=…` answers 200 with the taxpayer record, 404
   * when there is no record, and 400 for a malformed identification.
   *
   * Like the other Hacienda endpoints this is a fixed, allowlisted value from
   * validated server configuration -- request data can never redirect a lookup
   * elsewhere. Override only to point at a fake during local testing.
   */
  HACIENDA_REGISTRY_BASE_URL: z.url().default("https://api.hacienda.go.cr/fe/ae"),
  HACIENDA_REGISTRY_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  /**
   * Hacienda's PUBLIC CAByS catalog lookup (`hacienda/cabys-client.ts`). This
   * is NOT on the issuance path -- the ingested snapshot is the sole authority
   * for deriving tax. It exists only for the drift detector to notice when
   * Hacienda's live data has moved away from the snapshot. Like the registry
   * endpoint, its contract was mapped directly against the live service (see
   * the gated `cabys-live.test.ts`), so this is a fixed, allowlisted default;
   * override only to point at a fake during local testing.
   */
  HACIENDA_CABYS_BASE_URL: z.url().default("https://api.hacienda.go.cr/fe/cabys"),
  HACIENDA_CABYS_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  /**
   * Hacienda's PUBLIC exoneration-authorization lookup
   * (`hacienda/exoneration-client.ts`). Unlike the CAByS endpoint this one IS
   * on the issuance path: an exonerated receiver's tax cannot be derived
   * without it, and a lookup failure refuses issuance rather than charging the
   * full rate to a legally exempt buyer. Only its 404 is verified against the
   * live service; the 200 shape is confirmed by the gated
   * `exoneration-live.test.ts`. Fixed and allowlisted
   * like the other Hacienda endpoints -- request data can never redirect a
   * lookup elsewhere; override only to point at a fake during local testing.
   */
  HACIENDA_EXONERATION_BASE_URL: z.url().default("https://api.hacienda.go.cr/fe/ex"),
  HACIENDA_EXONERATION_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5_000),
  HACIENDA_REGISTRY_POSITIVE_TTL_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .default(86_400),
  HACIENDA_REGISTRY_NEGATIVE_TTL_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .default(3_600),
  RECEIVER_VALIDATION_POLICY: z
    .enum(["required", "best_effort", "disabled"])
    .default("required"),
  /**
   * Hacienda's Keycloak-based identity provider token endpoints. These are
   * fixed, allowlisted URLs confirmed against Hacienda's official IdP
   * documentation -- they default to the real sandbox/production endpoints so
   * request-time input can never redirect a token request elsewhere (see
   * `hacienda/config.ts`). Only override for local testing against a fake IdP.
   */
  HACIENDA_AUTH_SANDBOX_TOKEN_URL: z
    .url()
    .default(
      "https://idp.comprobanteselectronicos.go.cr/auth/realms/rut-stag/protocol/openid-connect/token",
    ),
  HACIENDA_AUTH_PRODUCTION_TOKEN_URL: z
    .url()
    .default(
      "https://idp.comprobanteselectronicos.go.cr/auth/realms/rut/protocol/openid-connect/token",
    ),
  /** Hacienda's current public OIDC client ids, one per environment. */
  HACIENDA_AUTH_SANDBOX_CLIENT_ID: z.string().min(1).default("api-stag"),
  HACIENDA_AUTH_PRODUCTION_CLIENT_ID: z.string().min(1).default("api-prod"),
  /**
   * How long one IdP token request may take before it is torn down. Same
   * 5 s default as the registry and exoneration lookups. This one also bounds
   * the credential-save preflight (`issuers/service.ts`), which runs inside a
   * request a person is waiting on -- an unbounded token request there would
   * make Hacienda's uptime decide whether credentials can be saved at all.
   */
  HACIENDA_AUTH_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  /**
   * Hacienda's reception API (document submission + query-by-key) base URLs,
   * one per environment. Like the IdP endpoints above these are fixed,
   * allowlisted values resolved only from validated server configuration (see
   * `hacienda/config.ts`) -- request data never supplies or overrides them.
   *
   * The trailing slash is significant: query-by-key is
   * `{baseUrl}{clave}` with no separator (`resolveHaciendaReceptionEndpoints`
   * normalizes a missing slash defensively).
   */
  HACIENDA_RECEPTION_SANDBOX_BASE_URL: z
    .url()
    .default(
      "https://api-sandbox.comprobanteselectronicos.go.cr/recepcion/v1/recepcion/",
    ),
  HACIENDA_RECEPTION_PRODUCTION_BASE_URL: z
    .url()
    .default(
      "https://api.comprobanteselectronicos.go.cr/recepcion/v1/recepcion/",
    ),
  /**
   * Fiscal invoice worker (`invoices/processor.ts`) tuning. These are separate
   * from the generic `WORKER_*` queue settings on purpose: a fiscal
   * submission's retry budget and a Hacienda polling window are governed by
   * Hacienda's behavior, not by generic job semantics.
   *
   * `INVOICE_MAX_ATTEMPTS` bounds *retryable* failures only (transport, 5xx,
   * 429, an unrecoverable 401). A rejection or a 400 never consumes it.
   * `INVOICE_POLL_INTERVAL_MS` x `INVOICE_POLL_MAX_ATTEMPTS` is the total
   * window an invoice may sit in `procesando` before it is escalated to
   * `permanent_error` for a human to look at (default: ~40 min).
   */
  INVOICE_MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
  INVOICE_RETRY_BACKOFF_MS: z.coerce.number().int().positive().default(5_000),
  INVOICE_RETRY_MAX_BACKOFF_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(300_000),
  /** Fraction of every delay that is randomized, so retries never thunder. */
  INVOICE_RETRY_JITTER_RATIO: z.coerce.number().min(0).max(1).default(0.25),
  INVOICE_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(15_000),
  INVOICE_POLL_MAX_ATTEMPTS: z.coerce.number().int().positive().default(160),
  /**
   * BullMQ's default Worker concurrency is 1, so without this the entire
   * invoice queue (submissions AND Hacienda polls) is processed strictly
   * serially — a burst of submissions queues up behind each other's poll
   * round-trips even after Hacienda has already accepted them.
   */
  INVOICE_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(10),
  /**
   * The stranded-invoice sweep (`invoices/rescue.ts`). An invoice with no
   * event for `INVOICE_RESCUE_IDLE_MS` is handed back to the processor. The
   * default is well past every legitimate gap between two events (the longest
   * backoff is `INVOICE_RETRY_MAX_BACKOFF_MS`, and BullMQ's own retries of one
   * job add up to minutes, not half an hour), so a live invoice is never
   * mistaken for a stranded one; and a rescue that overlaps a live job is
   * still safe, because every transition is a compare-and-set.
   */
  INVOICE_RESCUE_IDLE_MS: z.coerce.number().int().positive().default(1_800_000),
  INVOICE_RESCUE_INTERVAL_MS: z.coerce.number().int().positive().default(300_000),
  INVOICE_RESCUE_BATCH_SIZE: z.coerce.number().int().positive().default(50),
  /**
   * Signed webhook outbox (`webhooks/`). Delivery is bounded and at-least-once:
   * `WEBHOOK_MAX_ATTEMPTS` total attempts per delivery, then the row is `failed`
   * and readable through `GET /v1/webhooks/deliveries` — a consumer's outage
   * never changes an invoice's fiscal state.
   *
   * `WEBHOOK_LEASE_MS` is how long a claimed delivery is reserved for; it must
   * exceed `WEBHOOK_TIMEOUT_MS` so a slow-but-live attempt is never re-claimed
   * while it is still in flight.
   *
   * `WEBHOOK_SECRET_OVERLAP_SECONDS` is the default window in which a rotated
   * secret's predecessor keeps signing, so consumers can adopt the new secret
   * without a coordinated deploy.
   */
  WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
  WEBHOOK_RETRY_BACKOFF_MS: z.coerce.number().int().positive().default(2_000),
  WEBHOOK_RETRY_MAX_BACKOFF_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(300_000),
  WEBHOOK_RETRY_JITTER_RATIO: z.coerce.number().min(0).max(1).default(0.25),
  WEBHOOK_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  WEBHOOK_BATCH_SIZE: z.coerce.number().int().positive().max(500).default(20),
  WEBHOOK_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(1_000),
  WEBHOOK_LEASE_MS: z.coerce.number().int().positive().default(60_000),
  WEBHOOK_SECRET_OVERLAP_SECONDS: z.coerce
    .number()
    .int()
    .min(0)
    .max(2_592_000)
    .default(86_400),
  /**
   * The `http:`-to-loopback exception in `webhooks/address-policy.ts` is a
   * local-dev affordance -- pointing an endpoint at a listener on the same
   * machine or its Docker host without a certificate. Off by default: a
   * hosted deployment has no legitimate loopback destination, and leaving it
   * on for every tenant is what let a webhook registration probe the
   * delivery worker's own loopback network.
   */
  WEBHOOK_ALLOW_LOOPBACK_HTTP: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  /**
   * The representation outbox (`representation/`). Same bounded, at-least-once
   * shape as the webhook outbox, and for the same reason: a document Hacienda
   * accepted owes a PDF, and failing to draw it must never move fiscal state.
   * Exhausting `RENDER_MAX_ATTEMPTS` marks the OUTBOX ROW `failed` with its
   * last error; the invoice stays `accepted` with its three fiscal artifacts.
   *
   * `RENDER_TIMEOUT_MS` is a real deadline, not a nominal one, and it covers the
   * whole attempt (the row's load and its render): the render runs in its own
   * short-lived child process and that process is KILLED when it passes,
   * because an undecodable image can leave react-pdf's `renderToBuffer`
   * pending forever. `RENDER_LEASE_MS` — how long a claimed row is reserved —
   * must exceed it, so a single render cannot outlive its own claim. It is not
   * what makes the PDF write-once; see the `superRefine` below.
   */
  RENDER_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  RENDER_RETRY_BACKOFF_MS: z.coerce.number().int().positive().default(5_000),
  RENDER_RETRY_MAX_BACKOFF_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(300_000),
  RENDER_RETRY_JITTER_RATIO: z.coerce.number().min(0).max(1).default(0.25),
  RENDER_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  // Capped lower than WEBHOOK_BATCH_SIZE's 500: the batch drains sequentially
  // and each render costs a process start, so a mistyped value here buys a
  // batch that outlives its lease rather than a long loop.
  RENDER_BATCH_SIZE: z.coerce.number().int().positive().max(100).default(10),
  RENDER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(2_000),
  RENDER_LEASE_MS: z.coerce.number().int().positive().default(120_000),
  /**
   * The CAByS drift detector (`cabys/drift-detector.ts`) compares the active
   * snapshot against Hacienda's live catalog. It is REPORTING ONLY -- findings
   * land in `cabys_drift_events`, nothing is ever corrected automatically --
   * so a missed sweep is never a fiscal problem, only a stale signal. That is
   * why it defaults on but slow: a full catalog is ~20,500 point lookups and
   * the runner walks it across successive sweeps via a Redis cursor.
   */
  CABYS_DRIFT_ENABLED: z.coerce.boolean().default(true),
  CABYS_DRIFT_INTERVAL_MS: z.coerce.number().int().positive().default(21_600_000),
  CABYS_DRIFT_BATCH_SIZE: z.coerce.number().int().positive().max(2_000).default(200),
  /**
   * Operational visibility (`routes/ops.ts`). A document sitting in any
   * non-terminal status longer than this is reported as STUCK. Hacienda's
   * own SLA for reaching a verdict is three hours; the default flags well
   * before that, because early signal beats precise alarm.
   */
  OPS_STUCK_THRESHOLD_MS: z.coerce.number().int().positive().default(1_800_000),
  OPS_STUCK_SAMPLE_LIMIT: z.coerce.number().int().positive().max(500).default(20),
}).superRefine((parsed, context) => {
  if (parsed.WEBHOOK_LEASE_MS <= parsed.WEBHOOK_TIMEOUT_MS) {
    context.addIssue({
      code: "custom",
      path: ["WEBHOOK_LEASE_MS"],
      message:
        "WEBHOOK_LEASE_MS must exceed WEBHOOK_TIMEOUT_MS, or an in-flight delivery can be claimed twice",
    });
  }
  if (parsed.RENDER_LEASE_MS <= parsed.RENDER_TIMEOUT_MS) {
    context.addIssue({
      code: "custom",
      path: ["RENDER_LEASE_MS"],
      /*
       * What write-once actually rests on is the unique index on
       * `(invoice_id, artifact_type)` plus `ON CONFLICT DO NOTHING`, not this
       * rule -- and it has to, because the lease cannot deliver the property
       * the old wording claimed for it. The batch drains SEQUENTIALLY, so
       * reaching the last of RENDER_BATCH_SIZE rows can take
       * batchSize x timeoutMs (300 s at the defaults) under a 120 s lease:
       * rows late in a batch are already re-claimable while the worker is
       * still working through it. What this rule does buy is that a SINGLE
       * render cannot outlive its own lease, which keeps the common case
       * (one render, one claim) from producing duplicate wasted work.
       */
      message:
        "RENDER_LEASE_MS must exceed RENDER_TIMEOUT_MS, or a single render outlives the claim that reserved it",
    });
  }
});

export interface AppConfig {
  port: number;
  databaseUrl: string;
  /** See the schema note on `APP_DATABASE_URL`. */
  appDatabaseUrl: string | undefined;
  sentryDsn: string | undefined;
  sentryEnvironment: string;
  redisUrl: string;
  masterKey: Uint8Array;
  /** Present only when the control plane is enabled; see the schema note. */
  controlPlaneToken: string | undefined;
  /** Set url+token together to seal under an external key manager. */
  transitUrl: string | undefined;
  transitToken: string | undefined;
  transitKeyName: string;
  transitMount: string;
  transitTimeoutMs: number;
  /** Set together to enable key rotation; see `lib/key-provider.ts`. */
  currentKeyId: string | undefined;
  currentKey: Uint8Array | undefined;
  previousKeys: readonly { id: string; key: Uint8Array }[];
  invoiceQueueName: string;
  workerMaxAttempts: number;
  workerBackoffMs: number;
  rateLimitWindowSeconds: number;
  apiDocsEnabled: boolean;
  haciendaRegistryBaseUrl: string;
  haciendaRegistryTimeoutMs: number;
  haciendaCabysBaseUrl: string;
  haciendaCabysTimeoutMs: number;
  haciendaExonerationBaseUrl: string;
  haciendaExonerationTimeoutMs: number;
  haciendaRegistryPositiveTtlSeconds: number;
  haciendaRegistryNegativeTtlSeconds: number;
  receiverValidationPolicy: "required" | "best_effort" | "disabled";
  haciendaAuthSandboxTokenUrl: string;
  haciendaAuthProductionTokenUrl: string;
  haciendaAuthSandboxClientId: string;
  haciendaAuthProductionClientId: string;
  haciendaAuthTimeoutMs: number;
  haciendaReceptionSandboxBaseUrl: string;
  haciendaReceptionProductionBaseUrl: string;
  invoiceMaxAttempts: number;
  invoiceRetryBackoffMs: number;
  invoiceRetryMaxBackoffMs: number;
  invoiceRetryJitterRatio: number;
  invoicePollIntervalMs: number;
  invoicePollMaxAttempts: number;
  invoiceWorkerConcurrency: number;
  invoiceRescueIdleMs: number;
  invoiceRescueIntervalMs: number;
  invoiceRescueBatchSize: number;
  webhookMaxAttempts: number;
  webhookRetryBackoffMs: number;
  webhookRetryMaxBackoffMs: number;
  webhookRetryJitterRatio: number;
  webhookTimeoutMs: number;
  webhookBatchSize: number;
  webhookPollIntervalMs: number;
  webhookLeaseMs: number;
  webhookSecretOverlapSeconds: number;
  webhookAllowLoopbackHttp: boolean;
  renderMaxAttempts: number;
  renderRetryBackoffMs: number;
  renderRetryMaxBackoffMs: number;
  renderRetryJitterRatio: number;
  renderTimeoutMs: number;
  renderBatchSize: number;
  renderPollIntervalMs: number;
  renderLeaseMs: number;
  cabysDriftEnabled: boolean;
  cabysDriftIntervalMs: number;
  cabysDriftBatchSize: number;
  opsStuckThresholdMs: number;
  opsStuckSampleLimit: number;
}

export function loadConfig(
  environment: Record<string, string | undefined>,
): AppConfig {
  const parsed = environmentSchema.parse(environment);

  // The development key (32 zero bytes) ships in `.env.example` and the
  // compose files, so anyone can read it. Sealing a taxpayer's certificate and
  // PIN under it is the same as not sealing them, and a copied example file is
  // the easiest way to end up there. The production image sets NODE_ENV.
  if (
    environment.NODE_ENV === "production" &&
    parsed.TIMBRE_MASTER_KEY.every((byte) => byte === 0)
  ) {
    throw new Error(
      "TIMBRE_MASTER_KEY is the public development key; generate your own with `openssl rand -base64 32`",
    );
  }

  return {
    port: parsed.PORT,
    databaseUrl: parsed.DATABASE_URL,
    appDatabaseUrl: parsed.APP_DATABASE_URL,
    sentryDsn: parsed.SENTRY_DSN,
    sentryEnvironment: parsed.SENTRY_ENVIRONMENT,
    redisUrl: parsed.REDIS_URL,
    masterKey: parsed.TIMBRE_MASTER_KEY,
    controlPlaneToken: parsed.TIMBRE_CONTROL_PLANE_TOKEN,
    transitUrl: parsed.TIMBRE_TRANSIT_URL,
    transitToken: parsed.TIMBRE_TRANSIT_TOKEN,
    transitKeyName: parsed.TIMBRE_TRANSIT_KEY_NAME,
    transitMount: parsed.TIMBRE_TRANSIT_MOUNT,
    transitTimeoutMs: parsed.TIMBRE_TRANSIT_TIMEOUT_MS,
    currentKeyId: parsed.TIMBRE_KEY_CURRENT_ID,
    currentKey: parsed.TIMBRE_KEY_CURRENT,
    previousKeys: parsed.TIMBRE_KEY_PREVIOUS,
    invoiceQueueName: parsed.INVOICE_QUEUE_NAME,
    workerMaxAttempts: parsed.WORKER_MAX_ATTEMPTS,
    workerBackoffMs: parsed.WORKER_BACKOFF_MS,
    rateLimitWindowSeconds: parsed.RATE_LIMIT_WINDOW_SECONDS,
    apiDocsEnabled: parsed.API_DOCS_ENABLED,
    haciendaRegistryBaseUrl: parsed.HACIENDA_REGISTRY_BASE_URL,
    haciendaRegistryTimeoutMs: parsed.HACIENDA_REGISTRY_TIMEOUT_MS,
    haciendaCabysBaseUrl: parsed.HACIENDA_CABYS_BASE_URL,
    haciendaCabysTimeoutMs: parsed.HACIENDA_CABYS_TIMEOUT_MS,
    haciendaExonerationBaseUrl: parsed.HACIENDA_EXONERATION_BASE_URL,
    haciendaExonerationTimeoutMs: parsed.HACIENDA_EXONERATION_TIMEOUT_MS,
    haciendaRegistryPositiveTtlSeconds:
      parsed.HACIENDA_REGISTRY_POSITIVE_TTL_SECONDS,
    haciendaRegistryNegativeTtlSeconds:
      parsed.HACIENDA_REGISTRY_NEGATIVE_TTL_SECONDS,
    receiverValidationPolicy: parsed.RECEIVER_VALIDATION_POLICY,
    haciendaAuthSandboxTokenUrl: parsed.HACIENDA_AUTH_SANDBOX_TOKEN_URL,
    haciendaAuthProductionTokenUrl: parsed.HACIENDA_AUTH_PRODUCTION_TOKEN_URL,
    haciendaAuthSandboxClientId: parsed.HACIENDA_AUTH_SANDBOX_CLIENT_ID,
    haciendaAuthProductionClientId: parsed.HACIENDA_AUTH_PRODUCTION_CLIENT_ID,
    haciendaAuthTimeoutMs: parsed.HACIENDA_AUTH_TIMEOUT_MS,
    haciendaReceptionSandboxBaseUrl:
      parsed.HACIENDA_RECEPTION_SANDBOX_BASE_URL,
    haciendaReceptionProductionBaseUrl:
      parsed.HACIENDA_RECEPTION_PRODUCTION_BASE_URL,
    invoiceMaxAttempts: parsed.INVOICE_MAX_ATTEMPTS,
    invoiceRetryBackoffMs: parsed.INVOICE_RETRY_BACKOFF_MS,
    invoiceRetryMaxBackoffMs: parsed.INVOICE_RETRY_MAX_BACKOFF_MS,
    invoiceRetryJitterRatio: parsed.INVOICE_RETRY_JITTER_RATIO,
    invoicePollIntervalMs: parsed.INVOICE_POLL_INTERVAL_MS,
    invoicePollMaxAttempts: parsed.INVOICE_POLL_MAX_ATTEMPTS,
    invoiceWorkerConcurrency: parsed.INVOICE_WORKER_CONCURRENCY,
    invoiceRescueIdleMs: parsed.INVOICE_RESCUE_IDLE_MS,
    invoiceRescueIntervalMs: parsed.INVOICE_RESCUE_INTERVAL_MS,
    invoiceRescueBatchSize: parsed.INVOICE_RESCUE_BATCH_SIZE,
    webhookMaxAttempts: parsed.WEBHOOK_MAX_ATTEMPTS,
    webhookRetryBackoffMs: parsed.WEBHOOK_RETRY_BACKOFF_MS,
    webhookRetryMaxBackoffMs: parsed.WEBHOOK_RETRY_MAX_BACKOFF_MS,
    webhookRetryJitterRatio: parsed.WEBHOOK_RETRY_JITTER_RATIO,
    webhookTimeoutMs: parsed.WEBHOOK_TIMEOUT_MS,
    webhookBatchSize: parsed.WEBHOOK_BATCH_SIZE,
    webhookPollIntervalMs: parsed.WEBHOOK_POLL_INTERVAL_MS,
    webhookLeaseMs: parsed.WEBHOOK_LEASE_MS,
    webhookSecretOverlapSeconds: parsed.WEBHOOK_SECRET_OVERLAP_SECONDS,
    webhookAllowLoopbackHttp: parsed.WEBHOOK_ALLOW_LOOPBACK_HTTP,
    renderMaxAttempts: parsed.RENDER_MAX_ATTEMPTS,
    renderRetryBackoffMs: parsed.RENDER_RETRY_BACKOFF_MS,
    renderRetryMaxBackoffMs: parsed.RENDER_RETRY_MAX_BACKOFF_MS,
    renderRetryJitterRatio: parsed.RENDER_RETRY_JITTER_RATIO,
    renderTimeoutMs: parsed.RENDER_TIMEOUT_MS,
    renderBatchSize: parsed.RENDER_BATCH_SIZE,
    renderPollIntervalMs: parsed.RENDER_POLL_INTERVAL_MS,
    renderLeaseMs: parsed.RENDER_LEASE_MS,
    cabysDriftEnabled: parsed.CABYS_DRIFT_ENABLED,
    cabysDriftIntervalMs: parsed.CABYS_DRIFT_INTERVAL_MS,
    cabysDriftBatchSize: parsed.CABYS_DRIFT_BATCH_SIZE,
    opsStuckThresholdMs: parsed.OPS_STUCK_THRESHOLD_MS,
    opsStuckSampleLimit: parsed.OPS_STUCK_SAMPLE_LIMIT,
  };
}

export function loadRuntimeConfig(): AppConfig {
  return loadConfig(process.env);
}
