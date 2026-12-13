import { describe, expect, test } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import { createMiddleware } from "hono/factory";

import { createControlPlaneService } from "../control/service";
import type { ControlPlaneRepository } from "../control/service";
import { createControlPlaneAuth } from "../middleware/control-plane-auth";
import { createApp } from "../server";
import { createControlRoutes } from "./control";
import type { AuthEnvironment } from "../middleware/auth";

/**
 * The control plane, through the real gateway.
 *
 * The service's own tests cover what may be created. What can only be checked
 * here is the thing that would be catastrophic and is invisible in isolation:
 * **the two credentials must not cross**. The gateway applies the project-key
 * middleware to `/core/v1/*`, and the control routes are registered before
 * it precisely so they escape that. A later edit reordering those two lines
 * would either lock the control plane behind a customer key or -- far worse --
 * expose provisioning to one.
 */

const CONTROL_TOKEN = "k".repeat(48);

function emptyRepository(): ControlPlaneRepository {
  const accounts: {
    id: string;
    name: string;
    maxIssuers: number;
    monthlyDocumentLimit: number | null;
    representationEnabled: boolean;
    createdAt: Date;
  }[] = [];
  let counter = 0;
  return {
    async insertAccount(input) {
      const account = {
        id: `acct-${(counter += 1)}`,
        name: input.name,
        maxIssuers: input.maxIssuers,
        monthlyDocumentLimit: null,
        representationEnabled: true,
        createdAt: new Date(0),
      };
      accounts.push(account);
      return account;
    },
    async updateAccountAllowance(id, maxIssuers) {
      const account = accounts.find((row) => row.id === id);
      if (account === undefined) return null;
      account.maxIssuers = maxIssuers;
      return account;
    },
    async updateAccountDocumentAllowance(id, monthlyDocumentLimit) {
      const account = accounts.find((row) => row.id === id);
      if (account === undefined) return null;
      account.monthlyDocumentLimit = monthlyDocumentLimit;
      return account;
    },
    async updateAccountFeatures(id, features) {
      const account = accounts.find((row) => row.id === id);
      if (account === undefined) return null;
      account.representationEnabled = features.representationEnabled;
      return account;
    },
    async findAccount(id) {
      return accounts.find((row) => row.id === id) ?? null;
    },
    async listAccounts() {
      return accounts;
    },
    async insertProject() {
      throw new Error("not used");
    },
    async findProject() {
      return null;
    },
    async listProjects() {
      return [];
    },
    async insertApiKey() {
      throw new Error("not used");
    },
    async listApiKeys() {
      return [];
    },
    async revokeApiKey() {
      return null;
    },
  };
}

/** A stand-in for the customer surface, so a cross-credential test has a target. */
function customerRoutes() {
  const routes = new OpenAPIHono<AuthEnvironment>();
  routes.get("/", (context) => context.json({ reached: true }));
  return routes;
}

/** Accepts exactly one project key, and nothing else. */
const PROJECT_KEY = "a-real-project-key";
const projectAuth = createMiddleware<AuthEnvironment>(async (context, next) => {
  const header = context.req.header("Authorization");
  if (header !== `Bearer ${PROJECT_KEY}`) {
    return context.json({ error: "unauthorized" }, 401);
  }
  context.set("project", { id: "p1", name: "p", rateLimit: 1000, environment: "production" });
  await next();
});

function app(options: { controlPlane: boolean }) {
  return createApp({
    authMiddleware: projectAuth,
    controlAuth: options.controlPlane
      ? createControlPlaneAuth({ token: CONTROL_TOKEN })
      : null,
    controlRoutes: options.controlPlane
      ? createControlRoutes({
          service: createControlPlaneService({ repository: emptyRepository() }),
        })
      : null,
    issuerRoutes: null,
    receiverRoutes: null,
    catalogRoutes: null,
    invoiceRoutes: customerRoutes(),
    quoteRoutes: null,
    webhookRoutes: null,
    opsRoutes: null,
    apiDocsEnabled: false,
  });
}

function post(path: string, token: string, body: unknown) {
  return app({ controlPlane: true }).request(path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("control plane - the two credentials do not cross", () => {
  test("the control token provisions an account", async () => {
    const response = await post("/core/v1/control/accounts", CONTROL_TOKEN, {
      name: "Café Central",
    });

    expect(response.status).toBe(201);
    expect((await response.json()).name).toBe("Café Central");
  });

  test("a PROJECT key cannot reach the control plane", async () => {
    // The escalation this split exists to prevent: one customer minting
    // credentials for every other one.
    const response = await post("/core/v1/control/accounts", PROJECT_KEY, {
      name: "Intruder",
    });

    expect(response.status).toBe(401);
  });

  test("the CONTROL token cannot reach the customer routes", async () => {
    // The other direction. The control credential provisions; it does not get
    // to act as a tenant, and certainly not as an arbitrary one.
    const response = await app({ controlPlane: true }).request("/core/v1/invoices", {
      headers: { authorization: `Bearer ${CONTROL_TOKEN}` },
    });

    expect(response.status).toBe(401);
  });

  test("the project key still reaches the customer routes", async () => {
    // Proof the ordering did not break the surface it sits in front of.
    const response = await app({ controlPlane: true }).request("/core/v1/invoices", {
      headers: { authorization: `Bearer ${PROJECT_KEY}` },
    });

    expect(response.status).toBe(200);
  });
});

describe("control plane - account features", () => {
  test("a body that names no feature is refused, not treated as a no-op", async () => {
    const response = await post(
      "/core/v1/control/accounts/acct-1/features",
      CONTROL_TOKEN,
      {},
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid_payload");
  });

  test("a feature value that is not a boolean is refused", async () => {
    const response = await post(
      "/core/v1/control/accounts/acct-1/features",
      CONTROL_TOKEN,
      { representationEnabled: "no" },
    );

    expect(response.status).toBe(400);
  });

  test("an unknown account answers 404", async () => {
    const response = await post(
      "/core/v1/control/accounts/missing/features",
      CONTROL_TOKEN,
      { representationEnabled: false },
    );

    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe("account_not_found");
  });

  test("a PROJECT key cannot switch an account's features", async () => {
    // A customer turning PDFs back on for a plan that does not include them
    // is the same escalation as minting their own allowance.
    const response = await post(
      "/core/v1/control/accounts/acct-1/features",
      PROJECT_KEY,
      { representationEnabled: true },
    );

    expect(response.status).toBe(401);
  });
});

describe("control plane - when it is not configured", () => {
  test("the surface does not exist at all", async () => {
    // Absent, not present-and-refusing: a self-hosted deployment with nothing
    // to provision should have nothing to probe.
    const response = await app({ controlPlane: false }).request(
      "/core/v1/control/accounts",
      {
        method: "POST",
        headers: { authorization: `Bearer ${CONTROL_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "x" }),
      },
    );

    expect(response.status).not.toBe(201);
    expect([401, 404]).toContain(response.status);
  });

  test("the customer surface is unaffected", async () => {
    const response = await app({ controlPlane: false }).request("/core/v1/invoices", {
      headers: { authorization: `Bearer ${PROJECT_KEY}` },
    });

    expect(response.status).toBe(200);
  });
});

describe("control plane - payload handling", () => {
  test("an unknown field is refused rather than ignored", async () => {
    const response = await post("/core/v1/control/accounts", CONTROL_TOKEN, {
      name: "x",
      tier: "enterprise",
    });

    expect(response.status).toBe(400);
  });

  test("maxIssuers is accepted, since the tier is the caller's to set", async () => {
    const response = await post("/core/v1/control/accounts", CONTROL_TOKEN, {
      name: "Contadores CR",
      maxIssuers: 50,
    });

    expect(response.status).toBe(201);
    expect((await response.json()).maxIssuers).toBe(50);
  });

  test("a blank name is refused", async () => {
    const response = await post("/core/v1/control/accounts", CONTROL_TOKEN, { name: "" });

    expect(response.status).toBe(400);
  });

  test("a project under a missing account is a 404, not a 500", async () => {
    const response = await post(
      "/core/v1/control/accounts/nope/projects",
      CONTROL_TOKEN,
      {
        name: "production",
        environment: "production",
        webhookUrl: "https://example.test/hook",
        rateLimit: 100,
      },
    );

    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe("account_not_found");
  });
});
