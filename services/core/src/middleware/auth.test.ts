import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  createAuthMiddleware,
  hashApiKey,
  type AuthDependencies,
  type AuthEnvironment,
} from "./auth";

function createTestApp(overrides: Partial<AuthDependencies> = {}) {
  const dependencies: AuthDependencies = {
    findProjectByApiKeyHash: async (hash) =>
      hash.length === 64
        ? {
            id: "project-1",
            name: "Project",
            rateLimit: 2,
            environment: "production",
          }
        : null,
    incrementRateLimit: async () => 1,
    ...overrides,
  };
  const app = new Hono<AuthEnvironment>();

  app.use("*", createAuthMiddleware(dependencies, 60));
  app.get("/", (context) =>
    context.json({ projectId: context.get("project").id }),
  );
  return app;
}

describe("project authentication", () => {
  test("hashes API keys deterministically without retaining plaintext", async () => {
    const hash = await hashApiKey("high-entropy-test-key");

    expect(hash).toHaveLength(64);
    expect(hash).toBe(await hashApiKey("high-entropy-test-key"));
    expect(hash).not.toContain("high-entropy-test-key");
  });

  test("rejects a missing bearer key", async () => {
    const response = await createTestApp().request("/");

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: "unauthorized",
      message: "A valid bearer API key is required",
    });
  });

  test("attaches the authenticated project", async () => {
    const response = await createTestApp().request("/", {
      headers: { Authorization: "Bearer high-entropy-test-key" },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ projectId: "project-1" });
  });

  test("enforces the project rate limit", async () => {
    const response = await createTestApp({
      incrementRateLimit: async () => 3,
    }).request("/", {
      headers: { Authorization: "Bearer high-entropy-test-key" },
    });

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(await response.json()).toEqual({
      error: "rate_limit_exceeded",
      message: "Project rate limit exceeded",
    });
  });

  test("records a valid key's use, and never a rejected one's", async () => {
    const used: string[] = [];
    const app = createTestApp({
      recordApiKeyUse: async (hash) => {
        used.push(hash);
      },
      findProjectByApiKeyHash: async (hash) =>
        hash === (await hashApiKey("live-key"))
          ? {
              id: "project-1",
              name: "Project",
              rateLimit: 2,
              environment: "production",
            }
          : null,
    });

    await app.request("/", { headers: { Authorization: "Bearer live-key" } });
    await app.request("/", { headers: { Authorization: "Bearer dead-key" } });

    expect(used).toEqual([await hashApiKey("live-key")]);
  });

  test("a usage write that never settles does not hold up the request", async () => {
    const app = createTestApp({
      recordApiKeyUse: () => new Promise(() => {}),
    });

    const response = await app.request("/", {
      headers: { Authorization: "Bearer high-entropy-test-key" },
    });

    expect(response.status).toBe(200);
  });
});
