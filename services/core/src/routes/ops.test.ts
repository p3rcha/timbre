import { Hono } from "hono";
import { describe, expect, test } from "bun:test";
import type { AuthEnvironment } from "../middleware/auth";
import { createOpsRoutes, type OpsRouteDependencies } from "./ops";

const SUMMARY = {
  invoices: {
    byStatus: { processing: 2, accepted: 5 },
    nonTerminalCount: 2,
    oldestNonTerminalAgeMs: 120_000,
    stuckCount: 1,
    stuckOldestAgeMs: 3_600_000,
    stuckIds: ["0189c4a1-0000-4000-8000-000000000001"],
  },
  webhookDeliveries: {
    pending: 3,
    failed: 1,
    oldestPendingAgeMs: 45_000,
  },
  representations: {
    pending: 2,
    failed: 1,
    oldestPendingAgeSeconds: 90,
  },
};

function dependencies(
  overrides: Partial<OpsRouteDependencies> = {},
): OpsRouteDependencies {
  return {
    opsSummary: async () => SUMMARY,
    stuckThresholdMs: 1_800_000,
    stuckSampleLimit: 20,
    ...overrides,
  };
}

function app(deps: OpsRouteDependencies = dependencies()) {
  const application = new Hono<AuthEnvironment>();
  application.use("*", async (context, next) => {
    context.set("project", { id: "project-1", name: "Project", rateLimit: 10, environment: "production" });
    await next();
  });
  application.route("/ops", createOpsRoutes(deps));
  return application;
}

describe("GET /ops/summary", () => {
  test("serves the operational picture with a generated timestamp", async () => {
    const response = await app().request("/ops/summary");

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.invoices.byStatus.processing).toBe(2);
    expect(body.invoices.stuckCount).toBe(1);
    expect(body.invoices.stuckIds).toHaveLength(1);
    expect(body.webhookDeliveries.pending).toBe(3);
    expect(body.representations.pending).toBe(2);
    expect(body.representations.failed).toBe(1);
    expect(body.representations.oldestPendingAgeSeconds).toBe(90);
    expect(typeof body.generatedAt).toBe("string");
  });

  test("reports null, not zero, when nothing is pending a render", async () => {
    const response = await app(
      dependencies({
        opsSummary: async () => ({
          ...SUMMARY,
          representations: { pending: 0, failed: 0, oldestPendingAgeSeconds: null },
        }),
      }),
    ).request("/ops/summary");

    const body = await response.json();
    expect(body.representations.pending).toBe(0);
    expect(body.representations.oldestPendingAgeSeconds).toBeNull();
  });

  test("passes the operator's threshold override down", async () => {
    let received: number | undefined;
    const response = await app(
      dependencies({
        opsSummary: async (input) => {
          received = input.stuckThresholdMs;
          return SUMMARY;
        },
      }),
    ).request("/ops/summary?stuckThresholdMs=60000");

    expect(response.status).toBe(200);
    expect(received).toBe(60_000);
  });

  test("uses the configured threshold when no override is sent", async () => {
    let received: number | undefined;
    await app(
      dependencies({
        opsSummary: async (input) => {
          received = input.stuckThresholdMs;
          return SUMMARY;
        },
      }),
    ).request("/ops/summary");
    expect(received).toBe(1_800_000);
  });

  test("rejects an out-of-bounds threshold as 400 before touching the store", async () => {
    let called = false;
    const response = await app(
      dependencies({
        opsSummary: async () => {
          called = true;
          return SUMMARY;
        },
      }),
    ).request("/ops/summary?stuckThresholdMs=1");

    expect(response.status).toBe(400);
    expect(called).toBe(false);
  });
});
