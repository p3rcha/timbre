import { describe, expect, test } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import { Hono } from "hono";

import type { AuthEnvironment } from "../middleware/auth";
import {
  WebhookServiceError,
  type WebhookDeliveryRecord,
  type WebhookEndpointRecord,
} from "../webhooks/service";
import {
  createWebhookRoutes,
  type WebhookRouteDependencies,
} from "./webhooks";

const ENDPOINT_ID = "eeeeeeee-0000-4000-8000-000000000001";
const INVOICE_ID = "11111111-1111-4111-8111-111111111111";
const CREATED_AT = new Date("2026-07-25T18:00:00.000Z");

function endpoint(
  overrides: Partial<WebhookEndpointRecord> = {},
): WebhookEndpointRecord {
  return {
    id: ENDPOINT_ID,
    projectId: "project-1",
    url: "https://consumer.example/hooks/timbre",
    description: null,
    active: true,
    createdAt: CREATED_AT,
    disabledAt: null,
    ...overrides,
  };
}

function delivery(
  overrides: Partial<WebhookDeliveryRecord> = {},
): WebhookDeliveryRecord {
  return {
    id: "dddddddd-0000-4000-8000-000000000001",
    endpointId: ENDPOINT_ID,
    invoiceId: INVOICE_ID,
    eventType: "invoice.accepted",
    status: "delivered",
    attempts: 1,
    nextAttemptAt: CREATED_AT,
    lastStatusCode: 200,
    lastResponseSample: "ok",
    lastError: null,
    lastDurationMs: 42,
    deliveredAt: CREATED_AT,
    createdAt: CREATED_AT,
    ...overrides,
  };
}

function dependencies(
  overrides: Partial<WebhookRouteDependencies> = {},
): WebhookRouteDependencies {
  return {
    createEndpoint: async () => ({
      endpoint: endpoint(),
      secret: "whsec_issued_once",
    }),
    listEndpoints: async () => [endpoint()],
    rotateSecret: async () => ({
      endpoint: endpoint(),
      secret: "whsec_rotated",
      previousSecretsExpireAt: new Date("2026-07-26T18:00:00.000Z"),
    }),
    disableEndpoint: async () =>
      endpoint({ active: false, disabledAt: CREATED_AT }),
    sendTestDelivery: async () => ({
      id: "dddddddd-0000-4000-8000-0000000000aa",
      endpointId: ENDPOINT_ID,
      eventType: "webhook.test",
      payload: "{}",
    }),
    listDeliveries: async () => [delivery()],
    redeliver: async () =>
      delivery({ status: "pending", attempts: 0, deliveredAt: null }),
    ...overrides,
  };
}

function appFor(routeDependencies: WebhookRouteDependencies) {
  const app = new Hono<AuthEnvironment>();
  app.use("*", async (context, next) => {
    context.set("project", { id: "project-1", name: "Project", rateLimit: 10, environment: "production" });
    await next();
  });
  app.route("/webhooks", createWebhookRoutes(routeDependencies));
  return app;
}

function postJson(path: string, body?: unknown) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("webhook routes", () => {
  test("publishes the webhook OpenAPI contract with BearerAuth", () => {
    const routes = createWebhookRoutes(dependencies());
    expect(routes).toBeInstanceOf(OpenAPIHono);

    const document = routes.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Webhook routes", version: "1.0.0" },
    });

    expect(document.paths?.["/endpoints"]?.post?.security).toEqual([
      { BearerAuth: [] },
    ]);
    expect(document.paths?.["/endpoints"]?.get).toBeDefined();
    expect(document.paths?.["/endpoints/{id}/secrets"]?.post).toBeDefined();
    expect(document.paths?.["/endpoints/{id}"]?.delete).toBeDefined();
    expect(document.paths?.["/endpoints/{id}/test"]?.post).toBeDefined();
    expect(document.paths?.["/deliveries"]?.get).toBeDefined();
    expect(document.paths?.["/endpoints"]?.post?.tags).toEqual(["Webhooks"]);
  });

  test("creating an endpoint returns 201 with the secret", async () => {
    const commands: unknown[] = [];
    const app = appFor(
      dependencies({
        createEndpoint: async (projectId, command) => {
          commands.push({ projectId, command });
          return { endpoint: endpoint(), secret: "whsec_issued_once" };
        },
      }),
    );

    const response = await app.request(
      postJson("/webhooks/endpoints", {
        url: "https://consumer.example/hooks/timbre",
        description: "primary",
      }),
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      endpoint: {
        id: ENDPOINT_ID,
        url: "https://consumer.example/hooks/timbre",
        description: null,
        active: true,
        createdAt: "2026-07-25T18:00:00.000Z",
        disabledAt: null,
      },
      secret: "whsec_issued_once",
    });
    expect(commands).toEqual([
      {
        projectId: "project-1",
        command: {
          url: "https://consumer.example/hooks/timbre",
          description: "primary",
        },
      },
    ]);
  });

  test("an invalid destination maps to 422 and a duplicate to 409", async () => {
    const rejecting = (code: "invalid_endpoint_url" | "duplicate_endpoint") =>
      appFor(
        dependencies({
          createEndpoint: async () => {
            throw new WebhookServiceError(code, "nope");
          },
        }),
      );

    const invalid = await rejecting("invalid_endpoint_url").request(
      postJson("/webhooks/endpoints", { url: "https://consumer.example/hook" }),
    );
    expect(invalid.status).toBe(422);
    expect((await invalid.json()).error).toBe("invalid_endpoint_url");

    const duplicate = await rejecting("duplicate_endpoint").request(
      postJson("/webhooks/endpoints", { url: "https://consumer.example/hook" }),
    );
    expect(duplicate.status).toBe(409);
  });

  test("a malformed payload maps to 400 without reaching the service", async () => {
    let called = false;
    const app = appFor(
      dependencies({
        createEndpoint: async () => {
          called = true;
          return { endpoint: endpoint(), secret: "whsec" };
        },
      }),
    );

    const response = await app.request(
      postJson("/webhooks/endpoints", { url: "not-a-url", extra: true }),
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid_payload");
    expect(called).toBe(false);
  });

  test("listing endpoints never returns a secret field", async () => {
    const app = appFor(dependencies());

    const response = await app.request("/webhooks/endpoints");

    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).not.toContain("whsec");
    expect(JSON.parse(body).endpoints).toHaveLength(1);
  });

  test("rotating returns the new secret and the overlap deadline", async () => {
    const app = appFor(dependencies());

    const response = await app.request(
      postJson(`/webhooks/endpoints/${ENDPOINT_ID}/secrets?overlapSeconds=3600`),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      secret: "whsec_rotated",
      previousSecretsExpireAt: "2026-07-26T18:00:00.000Z",
    });
  });

  test("rotating with no overlap parameter uses the server default", async () => {
    const seen: unknown[] = [];
    const app = appFor(
      dependencies({
        rotateSecret: async (_projectId, _endpointId, options) => {
          seen.push(options);
          return {
            endpoint: endpoint(),
            secret: "whsec_rotated",
            previousSecretsExpireAt: CREATED_AT,
          };
        },
      }),
    );

    const response = await app.request(
      postJson(`/webhooks/endpoints/${ENDPOINT_ID}/secrets`),
    );

    expect(response.status).toBe(200);
    expect(seen).toEqual([{ overlapSeconds: undefined }]);
  });

  test("an unknown endpoint maps to 404 on every endpoint-scoped route", async () => {
    const notFound = () => {
      throw new WebhookServiceError("endpoint_not_found", "nope");
    };
    const app = appFor(
      dependencies({
        rotateSecret: async () => notFound(),
        disableEndpoint: async () => notFound(),
        sendTestDelivery: async () => notFound(),
      }),
    );

    for (const request of [
      postJson(`/webhooks/endpoints/${ENDPOINT_ID}/secrets`),
      postJson(`/webhooks/endpoints/${ENDPOINT_ID}/test`),
      new Request(`http://localhost/webhooks/endpoints/${ENDPOINT_ID}`, {
        method: "DELETE",
      }),
    ]) {
      const response = await app.request(request);
      expect(response.status).toBe(404);
      expect((await response.json()).error).toBe("endpoint_not_found");
    }
  });

  test("a non-UUID endpoint id maps to 400", async () => {
    const app = appFor(dependencies());

    const response = await app.request(
      postJson("/webhooks/endpoints/not-a-uuid/test"),
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid_path_parameter");
  });

  test("disabling an endpoint returns its deactivated state", async () => {
    const app = appFor(dependencies());

    const response = await app.request(
      new Request(`http://localhost/webhooks/endpoints/${ENDPOINT_ID}`, {
        method: "DELETE",
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      active: false,
      disabledAt: "2026-07-25T18:00:00.000Z",
    });
  });

  test("a test delivery returns 202 with its delivery id", async () => {
    const app = appFor(dependencies());

    const response = await app.request(
      postJson(`/webhooks/endpoints/${ENDPOINT_ID}/test`),
    );

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      deliveryId: "dddddddd-0000-4000-8000-0000000000aa",
      eventType: "webhook.test",
    });
  });

  test("testing a disabled endpoint maps to 409", async () => {
    const app = appFor(
      dependencies({
        sendTestDelivery: async () => {
          throw new WebhookServiceError("endpoint_disabled", "disabled");
        },
      }),
    );

    const response = await app.request(
      postJson(`/webhooks/endpoints/${ENDPOINT_ID}/test`),
    );

    expect(response.status).toBe(409);
  });

  test("listing deliveries applies the query filter and the default limit", async () => {
    const filters: unknown[] = [];
    const app = appFor(
      dependencies({
        listDeliveries: async (projectId, filter) => {
          filters.push({ projectId, filter });
          return [delivery()];
        },
      }),
    );

    const filtered = await app.request(
      `/webhooks/deliveries?invoiceId=${INVOICE_ID}&status=failed&limit=10`,
    );
    expect(filtered.status).toBe(200);
    expect((await filtered.json()).deliveries[0]).toMatchObject({
      id: "dddddddd-0000-4000-8000-000000000001",
      status: "delivered",
      lastStatusCode: 200,
    });

    const unfiltered = await app.request("/webhooks/deliveries");
    expect(unfiltered.status).toBe(200);

    expect(filters).toEqual([
      {
        projectId: "project-1",
        filter: { invoiceId: INVOICE_ID, status: "failed", limit: 10 },
      },
      {
        projectId: "project-1",
        filter: { invoiceId: undefined, status: undefined, limit: 50 },
      },
    ]);
  });

  test("an out-of-range limit maps to 400", async () => {
    const app = appFor(dependencies());

    const response = await app.request("/webhooks/deliveries?limit=9999");

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid_query_parameter");
  });

  test("redelivering a failed delivery returns 202 with the requeued row", async () => {
    const calls: unknown[] = [];
    const app = appFor(
      dependencies({
        redeliver: async (projectId, deliveryId) => {
          calls.push({ projectId, deliveryId });
          return delivery({ status: "pending", attempts: 0, deliveredAt: null });
        },
      }),
    );

    const response = await app.request(
      postJson("/webhooks/deliveries/dddddddd-0000-4000-8000-000000000001/redeliver"),
    );

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      id: "dddddddd-0000-4000-8000-000000000001",
      status: "pending",
      attempts: 0,
    });
    expect(calls).toEqual([
      {
        projectId: "project-1",
        deliveryId: "dddddddd-0000-4000-8000-000000000001",
      },
    ]);
  });

  test("redeliver maps the service's refusals to 404 and 409", async () => {
    const cases = [
      ["delivery_not_found", 404],
      ["delivery_not_failed", 409],
      ["endpoint_disabled", 409],
    ] as const;
    for (const [code, status] of cases) {
      const app = appFor(
        dependencies({
          redeliver: async () => {
            throw new WebhookServiceError(code, code);
          },
        }),
      );

      const response = await app.request(
        postJson("/webhooks/deliveries/dddddddd-0000-4000-8000-000000000001/redeliver"),
      );

      expect(response.status).toBe(status);
      expect((await response.json()).error).toBe(code);
    }
  });

  test("redeliver rejects a non-UUID delivery id", async () => {
    const app = appFor(dependencies());

    const response = await app.request(
      postJson("/webhooks/deliveries/not-a-uuid/redeliver"),
    );

    expect(response.status).toBe(400);
  });
});
