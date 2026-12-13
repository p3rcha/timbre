import { expect, test } from "bun:test";
import { loadConfig } from "./config";
import {
  invoiceProcessorPolicy,
  webhookDeliveryPolicy,
} from "./worker";

const baseEnvironment = {
  DATABASE_URL: "postgres://postgres:postgres@localhost:5432/timbre",
  REDIS_URL: "redis://localhost:6379",
  TIMBRE_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
};

test("derives the fiscal state machine's policy from validated config", () => {
  const policy = invoiceProcessorPolicy(loadConfig(baseEnvironment));

  expect(policy).toEqual({
    maxAttempts: 8,
    backoffMs: 5_000,
    maxBackoffMs: 300_000,
    jitterRatio: 0.25,
    pollIntervalMs: 15_000,
    pollMaxAttempts: 160,
  });
});

test("the fiscal retry budget is independent of the document worker's", () => {
  const policy = invoiceProcessorPolicy(
    loadConfig({
      ...baseEnvironment,
      WORKER_MAX_ATTEMPTS: "10",
      INVOICE_MAX_ATTEMPTS: "3",
      INVOICE_POLL_MAX_ATTEMPTS: "5",
    }),
  );

  expect(policy.maxAttempts).toBe(3);
  expect(policy.pollMaxAttempts).toBe(5);
});

test("derives the webhook delivery policy from validated config", () => {
  expect(webhookDeliveryPolicy(loadConfig(baseEnvironment))).toEqual({
    maxAttempts: 8,
    backoffMs: 2_000,
    maxBackoffMs: 300_000,
    jitterRatio: 0.25,
    timeoutMs: 10_000,
    batchSize: 20,
    allowLoopbackHttp: false,
  });
});

test("the webhook retry budget is independent of the fiscal one", () => {
  // A consumer's outage must not consume the budget that governs submissions to
  // Hacienda, or vice versa.
  const config = loadConfig({
    ...baseEnvironment,
    INVOICE_MAX_ATTEMPTS: "3",
    WEBHOOK_MAX_ATTEMPTS: "12",
  });

  expect(invoiceProcessorPolicy(config).maxAttempts).toBe(3);
  expect(webhookDeliveryPolicy(config).maxAttempts).toBe(12);
});
