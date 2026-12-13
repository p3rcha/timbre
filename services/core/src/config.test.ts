import { describe, expect, test } from "bun:test";
import { loadConfig } from "./config";

const validEnvironment = {
  PORT: "3000",
  DATABASE_URL: "postgres://postgres:postgres@localhost:5432/timbre",
  REDIS_URL: "redis://localhost:6379",
  TIMBRE_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
  WORKER_MAX_ATTEMPTS: "10",
  WORKER_BACKOFF_MS: "1000",
  RATE_LIMIT_WINDOW_SECONDS: "60",
};

describe("loadConfig", () => {
  test("refuses the public all-zero development master key in production", () => {
    const developmentKey = Buffer.alloc(32, 0).toString("base64");

    expect(() =>
      loadConfig({
        ...validEnvironment,
        TIMBRE_MASTER_KEY: developmentKey,
        NODE_ENV: "production",
      }),
    ).toThrow("TIMBRE_MASTER_KEY");
    expect(
      loadConfig({ ...validEnvironment, TIMBRE_MASTER_KEY: developmentKey })
        .masterKey.length,
    ).toBe(32);
  });

  test("parses a valid environment", () => {
    const config = loadConfig(validEnvironment);

    expect(config.port).toBe(3000);
    expect(config.workerMaxAttempts).toBe(10);
    expect(config.masterKey).toHaveLength(32);
  });

  test("disables API docs by default", () => {
    expect(loadConfig(validEnvironment).apiDocsEnabled).toBe(false);
  });

  test("enables API docs when explicitly configured", () => {
    expect(
      loadConfig({ ...validEnvironment, API_DOCS_ENABLED: "true" })
        .apiDocsEnabled,
    ).toBe(true);
  });

  test("rejects non-boolean API docs values", () => {
    expect(() =>
      loadConfig({ ...validEnvironment, API_DOCS_ENABLED: "1" }),
    ).toThrow();
  });

  // A hosted deployment has no legitimate loopback webhook destination, so
  // the `http:`-to-loopback exception must be off unless a deployment
  // explicitly turns it on for local development -- see
  // `webhooks/address-policy.ts`.
  test("disables the webhook loopback-http exception by default", () => {
    expect(loadConfig(validEnvironment).webhookAllowLoopbackHttp).toBe(false);
  });

  test("enables the webhook loopback-http exception when explicitly configured", () => {
    expect(
      loadConfig({ ...validEnvironment, WEBHOOK_ALLOW_LOOPBACK_HTTP: "true" })
        .webhookAllowLoopbackHttp,
    ).toBe(true);
  });

  test("rejects an invalid master key", () => {
    expect(() =>
      loadConfig({ ...validEnvironment, TIMBRE_MASTER_KEY: "not-a-key" }),
    ).toThrow();
  });

  test("rejects missing required values", () => {
    const { DATABASE_URL: _, ...missingDatabaseUrl } = validEnvironment;

    expect(() => loadConfig(missingDatabaseUrl)).toThrow();
  });

  test("defaults the Hacienda registry cache/timeout/policy settings", () => {
    const config = loadConfig(validEnvironment);

    // A fixed, allowlisted default like the IdP and reception endpoints: the
    // registry is public, and its contract is verified against the live service.
    expect(config.haciendaRegistryBaseUrl).toBe("https://api.hacienda.go.cr/fe/ae");
    expect(config.haciendaRegistryTimeoutMs).toBe(5_000);
    expect(config.haciendaRegistryPositiveTtlSeconds).toBe(86_400);
    expect(config.haciendaRegistryNegativeTtlSeconds).toBe(3_600);
    expect(config.receiverValidationPolicy).toBe("required");
  });

  test("parses explicit Hacienda registry settings", () => {
    const config = loadConfig({
      ...validEnvironment,
      HACIENDA_REGISTRY_BASE_URL: "https://registry.example.test",
      HACIENDA_REGISTRY_TIMEOUT_MS: "2000",
      HACIENDA_REGISTRY_POSITIVE_TTL_SECONDS: "100",
      HACIENDA_REGISTRY_NEGATIVE_TTL_SECONDS: "10",
      RECEIVER_VALIDATION_POLICY: "best_effort",
    });

    expect(config.haciendaRegistryBaseUrl).toBe("https://registry.example.test");
    expect(config.haciendaRegistryTimeoutMs).toBe(2_000);
    expect(config.haciendaRegistryPositiveTtlSeconds).toBe(100);
    expect(config.haciendaRegistryNegativeTtlSeconds).toBe(10);
    expect(config.receiverValidationPolicy).toBe("best_effort");
  });

  test("rejects an invalid receiver validation policy", () => {
    expect(() =>
      loadConfig({
        ...validEnvironment,
        RECEIVER_VALIDATION_POLICY: "always",
      }),
    ).toThrow();
  });

  test("defaults the Hacienda auth token endpoints and client ids to the verified official values", () => {
    const config = loadConfig(validEnvironment);

    expect(config.haciendaAuthSandboxTokenUrl).toBe(
      "https://idp.comprobanteselectronicos.go.cr/auth/realms/rut-stag/protocol/openid-connect/token",
    );
    expect(config.haciendaAuthProductionTokenUrl).toBe(
      "https://idp.comprobanteselectronicos.go.cr/auth/realms/rut/protocol/openid-connect/token",
    );
    expect(config.haciendaAuthSandboxClientId).toBe("api-stag");
    expect(config.haciendaAuthProductionClientId).toBe("api-prod");
  });

  test("allows overriding the Hacienda auth endpoints/client ids for local testing", () => {
    const config = loadConfig({
      ...validEnvironment,
      HACIENDA_AUTH_SANDBOX_TOKEN_URL: "https://fake-idp.test/sandbox/token",
      HACIENDA_AUTH_PRODUCTION_TOKEN_URL: "https://fake-idp.test/production/token",
      HACIENDA_AUTH_SANDBOX_CLIENT_ID: "test-client-stag",
      HACIENDA_AUTH_PRODUCTION_CLIENT_ID: "test-client-prod",
    });

    expect(config.haciendaAuthSandboxTokenUrl).toBe("https://fake-idp.test/sandbox/token");
    expect(config.haciendaAuthProductionTokenUrl).toBe(
      "https://fake-idp.test/production/token",
    );
    expect(config.haciendaAuthSandboxClientId).toBe("test-client-stag");
    expect(config.haciendaAuthProductionClientId).toBe("test-client-prod");
  });

  test("rejects a non-URL Hacienda auth token endpoint", () => {
    expect(() =>
      loadConfig({
        ...validEnvironment,
        HACIENDA_AUTH_SANDBOX_TOKEN_URL: "not-a-url",
      }),
    ).toThrow();
  });

  test("defaults the Hacienda reception base URLs to the verified official values", () => {
    const config = loadConfig(validEnvironment);

    expect(config.haciendaReceptionSandboxBaseUrl).toBe(
      "https://api-sandbox.comprobanteselectronicos.go.cr/recepcion/v1/recepcion/",
    );
    expect(config.haciendaReceptionProductionBaseUrl).toBe(
      "https://api.comprobanteselectronicos.go.cr/recepcion/v1/recepcion/",
    );
  });

  test("allows overriding the Hacienda reception base URLs for local testing", () => {
    const config = loadConfig({
      ...validEnvironment,
      HACIENDA_RECEPTION_SANDBOX_BASE_URL:
        "https://fake-reception.test/recepcion/v1/recepcion/",
      HACIENDA_RECEPTION_PRODUCTION_BASE_URL:
        "https://fake-reception.test/production/recepcion/v1/recepcion/",
    });

    expect(config.haciendaReceptionSandboxBaseUrl).toBe(
      "https://fake-reception.test/recepcion/v1/recepcion/",
    );
    expect(config.haciendaReceptionProductionBaseUrl).toBe(
      "https://fake-reception.test/production/recepcion/v1/recepcion/",
    );
  });

  test("rejects a non-URL Hacienda reception base URL", () => {
    expect(() =>
      loadConfig({
        ...validEnvironment,
        HACIENDA_RECEPTION_PRODUCTION_BASE_URL: "not-a-url",
      }),
    ).toThrow();
  });

  test("defaults the fiscal invoice worker's retry and polling bounds", () => {
    const config = loadConfig(validEnvironment);

    expect(config.invoiceQueueName).toBe("timbre-invoices");
    expect(config.invoiceMaxAttempts).toBe(8);
    expect(config.invoiceRetryBackoffMs).toBe(5_000);
    expect(config.invoiceRetryMaxBackoffMs).toBe(300_000);
    expect(config.invoiceRetryJitterRatio).toBe(0.25);
    expect(config.invoicePollIntervalMs).toBe(15_000);
    expect(config.invoicePollMaxAttempts).toBe(160);
  });

  test("parses explicit fiscal invoice worker settings", () => {
    const config = loadConfig({
      ...validEnvironment,
      INVOICE_MAX_ATTEMPTS: "3",
      INVOICE_RETRY_BACKOFF_MS: "250",
      INVOICE_RETRY_MAX_BACKOFF_MS: "1000",
      INVOICE_RETRY_JITTER_RATIO: "0",
      INVOICE_POLL_INTERVAL_MS: "500",
      INVOICE_POLL_MAX_ATTEMPTS: "4",
    });

    expect(config.invoiceMaxAttempts).toBe(3);
    expect(config.invoiceRetryBackoffMs).toBe(250);
    expect(config.invoiceRetryMaxBackoffMs).toBe(1_000);
    expect(config.invoiceRetryJitterRatio).toBe(0);
    expect(config.invoicePollIntervalMs).toBe(500);
    expect(config.invoicePollMaxAttempts).toBe(4);
  });

  test("rejects out-of-range fiscal invoice worker settings", () => {
    expect(() =>
      loadConfig({ ...validEnvironment, INVOICE_MAX_ATTEMPTS: "0" }),
    ).toThrow();
    expect(() =>
      loadConfig({ ...validEnvironment, INVOICE_RETRY_JITTER_RATIO: "1.5" }),
    ).toThrow();
  });
});

describe("webhook delivery configuration", () => {
  test("defaults to a bounded, jittered at-least-once delivery policy", () => {
    const config = loadConfig(validEnvironment);

    expect(config.webhookMaxAttempts).toBe(8);
    expect(config.webhookRetryBackoffMs).toBe(2_000);
    expect(config.webhookRetryMaxBackoffMs).toBe(300_000);
    expect(config.webhookRetryJitterRatio).toBe(0.25);
    expect(config.webhookTimeoutMs).toBe(10_000);
    expect(config.webhookBatchSize).toBe(20);
    expect(config.webhookPollIntervalMs).toBe(1_000);
    expect(config.webhookLeaseMs).toBe(60_000);
    expect(config.webhookSecretOverlapSeconds).toBe(86_400);
  });

  test("accepts an immediate-cutover rotation overlap of zero", () => {
    expect(
      loadConfig({ ...validEnvironment, WEBHOOK_SECRET_OVERLAP_SECONDS: "0" })
        .webhookSecretOverlapSeconds,
    ).toBe(0);
  });

  test("rejects a claim lease that does not outlast the delivery timeout", () => {
    // Otherwise an in-flight delivery can be claimed a second time and the
    // consumer receives the same delivery id twice for one attempt.
    expect(() =>
      loadConfig({
        ...validEnvironment,
        WEBHOOK_TIMEOUT_MS: "30000",
        WEBHOOK_LEASE_MS: "30000",
      }),
    ).toThrow(/WEBHOOK_LEASE_MS/);
  });
});

describe("representation render configuration", () => {
  test("defaults leave the lease outlasting the render timeout", () => {
    const config = loadConfig(validEnvironment);
    expect(config.renderMaxAttempts).toBe(5);
    expect(config.renderBatchSize).toBe(10);
    expect(config.renderLeaseMs).toBeGreaterThan(config.renderTimeoutMs);
  });

  test("rejects a claim lease that does not outlast the render timeout", () => {
    // Otherwise a render still drawing can be claimed a second time, and two
    // workers race to write the same PDF.
    expect(() =>
      loadConfig({
        ...validEnvironment,
        RENDER_TIMEOUT_MS: "60000",
        RENDER_LEASE_MS: "60000",
      }),
    ).toThrow(/RENDER_LEASE_MS/);
  });
});

describe("key rotation configuration", () => {
  /**
   * `compose.yaml` passes every optional variable as `${NAME:-}`, so an unset
   * one arrives as an EMPTY STRING rather than being absent. Treating that as
   * invalid took the API down at startup over a feature nobody had enabled --
   * which is the most expensive possible way to be strict.
   */
  test("empty rotation variables mean 'not configured', not 'invalid'", () => {
    const config = loadConfig({
      ...validEnvironment,
      TIMBRE_KEY_CURRENT_ID: "",
      TIMBRE_KEY_CURRENT: "",
      TIMBRE_KEY_PREVIOUS: "",
    });

    expect(config.currentKeyId).toBeUndefined();
    expect(config.currentKey).toBeUndefined();
    expect(config.previousKeys).toEqual([]);
  });

  test("absent rotation variables are equally fine", () => {
    const config = loadConfig(validEnvironment);

    expect(config.currentKeyId).toBeUndefined();
    expect(config.previousKeys).toEqual([]);
  });

  test("a configured current key is parsed", () => {
    const key = Buffer.alloc(32, 3).toString("base64");

    const config = loadConfig({
      ...validEnvironment,
      TIMBRE_KEY_CURRENT_ID: "2026-08-primary",
      TIMBRE_KEY_CURRENT: key,
    });

    expect(config.currentKeyId).toBe("2026-08-primary");
    expect(config.currentKey).toHaveLength(32);
  });

  test("a current key of the wrong length is refused", () => {
    expect(() =>
      loadConfig({
        ...validEnvironment,
        TIMBRE_KEY_CURRENT_ID: "short",
        TIMBRE_KEY_CURRENT: Buffer.alloc(16, 3).toString("base64"),
      }),
    ).toThrow();
  });

  test("previous keys are parsed from JSON", () => {
    const key = Buffer.alloc(32, 4).toString("base64");

    const config = loadConfig({
      ...validEnvironment,
      TIMBRE_KEY_CURRENT_ID: "now",
      TIMBRE_KEY_CURRENT: Buffer.alloc(32, 5).toString("base64"),
      TIMBRE_KEY_PREVIOUS: JSON.stringify([{ id: "then", key }]),
    });

    expect(config.previousKeys).toHaveLength(1);
    expect(config.previousKeys[0]?.id).toBe("then");
  });

  test("malformed previous keys are refused rather than silently dropped", () => {
    expect(() =>
      loadConfig({ ...validEnvironment, TIMBRE_KEY_PREVIOUS: "not json" }),
    ).toThrow();
  });
});
