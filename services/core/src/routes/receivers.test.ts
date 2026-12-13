import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { AuthEnvironment } from "../middleware/auth";
import type { ReceiverValidationResult } from "../fiscal/v4.4/receiver";
import {
  createReceiverRoutes,
  type ReceiverRouteDependencies,
} from "./receivers";

function result(
  overrides: Partial<ReceiverValidationResult> = {},
): ReceiverValidationResult {
  return {
    status: "valid",
    source: "registry",
    checkedAt: "2026-07-22T12:00:00.000Z",
    ...overrides,
  };
}

function dependencies(
  overrides: Partial<ReceiverRouteDependencies> = {},
): ReceiverRouteDependencies {
  return {
    defaultPolicy: "required",
    validateReceiver: async () => result(),
    ...overrides,
  };
}

function appFor(routeDependencies: ReceiverRouteDependencies) {
  const app = new Hono<AuthEnvironment>();
  app.use("*", async (context, next) => {
    context.set("project", { id: "project-1", name: "Project", rateLimit: 10, environment: "production" });
    await next();
  });
  app.route("/receivers", createReceiverRoutes(routeDependencies));
  return app;
}

function request(body: unknown) {
  return new Request("http://localhost/receivers/validate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /receivers/validate", () => {
  test("returns the validation result for a well-formed identificacion", async () => {
    const app = appFor(dependencies({ validateReceiver: async () => result() }));

    const response = await app.request(
      request({ identificacion: { tipo: "02", numero: "3101123456" } }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result());
  });

  test("forwards the caller-supplied policy override to validateReceiver", async () => {
    let receivedPolicy: string | undefined;
    const app = appFor(
      dependencies({
        validateReceiver: async (_identificacion, policy) => {
          receivedPolicy = policy;
          return result({ status: "unknown", source: "local" });
        },
      }),
    );

    const response = await app.request(
      request({
        identificacion: { tipo: "02", numero: "3101123456" },
        policy: "disabled",
      }),
    );

    expect(response.status).toBe(200);
    expect(receivedPolicy).toBe("disabled");
  });

  test("falls back to the configured default policy when none is supplied", async () => {
    let receivedPolicy: string | undefined;
    const app = appFor(
      dependencies({
        defaultPolicy: "best_effort",
        validateReceiver: async (_identificacion, policy) => {
          receivedPolicy = policy;
          return result();
        },
      }),
    );

    await app.request(
      request({ identificacion: { tipo: "02", numero: "3101123456" } }),
    );

    expect(receivedPolicy).toBe("best_effort");
  });

  test("rejects a request with an invalid Tipo code with 400", async () => {
    const app = appFor(dependencies());

    const response = await app.request(
      request({ identificacion: { tipo: "99", numero: "3101123456" } }),
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("invalid_payload");
  });

  test("rejects a request with an unsupported policy value with 400", async () => {
    const app = appFor(dependencies());

    const response = await app.request(
      request({
        identificacion: { tipo: "02", numero: "3101123456" },
        policy: "always",
      }),
    );

    expect(response.status).toBe(400);
  });

  test("rejects a request missing identificacion with 400", async () => {
    const app = appFor(dependencies());

    const response = await app.request(request({}));

    expect(response.status).toBe(400);
  });
});
