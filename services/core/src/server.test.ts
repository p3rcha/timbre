import { describe, expect, test } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import type { AuthEnvironment } from "./middleware/auth";
import { createIssuerRoutes } from "./routes/issuers";
import { createApp } from "./server";

interface OpenApiOperation {
  parameters?: Array<{
    in: string;
    name: string;
    required?: boolean;
  }>;
  requestBody?: {
    required?: boolean;
  };
  responses: Record<string, unknown>;
  security?: Array<Record<string, string[]>>;
}

interface OpenApiDocument {
  openapi: string;
  components?: {
    securitySchemes?: Record<string, unknown>;
  };
  paths?: Record<
    string,
    {
      get?: OpenApiOperation;
      post?: OpenApiOperation;
    }
  >;
}

function documentedIssuerRoutes(): OpenAPIHono<AuthEnvironment> {
  return createIssuerRoutes({
    resolveAccountId: async () => "account-1",
    onboardIssuerProfile: async () => {
      throw new Error("not used in this test");
    },
    listIssuers: async () => {
      throw new Error("not used in this test");
    },
    getIssuerProfile: async () => null,
    setIssuerActive: async () => {
      throw new Error("not used in this test");
    },
    uploadCertificate: async () => {
      throw new Error("not used in this test");
    },
    updateTaxRegime: async () => {
      throw new Error("not used in this test");
    },
    addActivity: async () => {
      throw new Error("not used in this test");
    },
    listActivities: async () => [],
    setEnvironmentCredential: async () => {
      throw new Error("not used in this test");
    },
    createBranch: async () => {
      throw new Error("not used in this test");
    },
    createTerminal: async () => {
      throw new Error("not used in this test");
    },
    listBranches: async () => [],
    listTerminals: async () => [],
    getEnvironmentCredentialState: async () => ({
      configured: false,
      haciendaUsername: null,
      verification: null,
    }),
    getBranding: async () => ({
      logoContentType: null,
      logoSha256: null,
      accentColor: null,
      contactPhone: null,
      contactEmail: null,
      contactWebsite: null,
      headerStyle: null,
      logoPosition: null,
      footerNote: null,
      paymentInstructions: null,
      showLineCodes: false,
      qrEnabled: false,
      updatedAt: null,
    }),
    putBranding: async () => {
      throw new Error("not used in this test");
    },
  });
}

describe("gateway", () => {
  test("an unexpected failure is answered 503 and handed to the error reporter", async () => {
    const reported: { error: unknown; context: unknown }[] = [];
    const failure = new Error("redis went away");
    const response = await createApp({
      authMiddleware: async () => {
        throw failure;
      },
      issuerRoutes: null,
      receiverRoutes: null,
      catalogRoutes: null,
      invoiceRoutes: null,
      quoteRoutes: null,
      webhookRoutes: null,
      opsRoutes: null,
      controlRoutes: null,
      controlAuth: null,
      apiDocsEnabled: false,
      errorReporter: {
        exception: (error, context) => reported.push({ error, context }),
        message: () => {},
        flush: async () => {},
      },
    }).request("/core/v1/invoices");

    expect(response.status).toBe(503);
    expect(reported).toEqual([
      { error: failure, context: { path: "/core/v1/invoices" } },
    ]);
  });

  test("exposes an unauthenticated health endpoint", async () => {
    let authCalls = 0;
    const response = await createApp({
      authMiddleware: async (_, next) => {
        authCalls += 1;
        await next();
      },
      issuerRoutes: null,
      receiverRoutes: null,
      catalogRoutes: null,
      invoiceRoutes: null,
      quoteRoutes: null,
      webhookRoutes: null,
      opsRoutes: null,
      controlRoutes: null,
      controlAuth: null,
      apiDocsEnabled: false,
    }).request("/health");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(authCalls).toBe(0);
  });

  test("does not register documentation routes when API docs are disabled", async () => {
    let authCalls = 0;
    const app = createApp({
      authMiddleware: async (_, next) => {
        authCalls += 1;
        await next();
      },
      issuerRoutes: null,
      receiverRoutes: null,
      catalogRoutes: null,
      invoiceRoutes: null,
      quoteRoutes: null,
      webhookRoutes: null,
      opsRoutes: null,
      controlRoutes: null,
      controlAuth: null,
      apiDocsEnabled: false,
    });

    const docsResponse = await app.request("/docs");
    const specificationResponse = await app.request("/openapi.json");

    expect(docsResponse.status).toBe(404);
    expect(specificationResponse.status).toBe(404);
    expect(authCalls).toBe(0);
  });

  test("serves the mounted API specification and Scalar when API docs are enabled", async () => {
    const app = createApp({
      authMiddleware: async (_, next) => {
        await next();
      },
      issuerRoutes: documentedIssuerRoutes(),
      receiverRoutes: null,
      catalogRoutes: null,
      invoiceRoutes: null,
      quoteRoutes: null,
      webhookRoutes: null,
      opsRoutes: null,
      controlRoutes: null,
      controlAuth: null,
      apiDocsEnabled: true,
    });

    const specificationResponse = await app.request("/openapi.json");
    const document = (await specificationResponse.json()) as OpenApiDocument;
    const health = document.paths?.["/health"]?.get;
    const onboardIssuer = document.paths?.["/core/v1/issuers"]?.post;

    expect(specificationResponse.status).toBe(200);
    expect(document.openapi).toBe("3.1.0");
    expect(health?.responses).toHaveProperty("200");
    expect(document.components?.securitySchemes?.BearerAuth).toEqual({
      type: "http",
      scheme: "bearer",
      bearerFormat: "API key",
    });
    expect(onboardIssuer?.security).toEqual([{ BearerAuth: [] }]);
    expect(onboardIssuer?.requestBody?.required).toBe(true);
    expect(document.paths).not.toHaveProperty("/docs");
    expect(document.paths).not.toHaveProperty("/openapi.json");

    const docsResponse = await app.request("/docs");
    expect(docsResponse.status).toBe(200);
    expect(docsResponse.headers.get("content-type")).toContain("text/html");
  });

  test("protects and mounts internal issuer routes", async () => {
    const routes = new OpenAPIHono<AuthEnvironment>();
    routes.get("/", (context) =>
      context.json({ projectId: context.get("project").id }),
    );
    const response = await createApp({
      authMiddleware: async (context, next) => {
        context.set("project", {
          id: "project-1",
          name: "Project",
          rateLimit: 10,
          environment: "production",
        });
        await next();
      },
      issuerRoutes: routes,
      receiverRoutes: null,
      catalogRoutes: null,
      invoiceRoutes: null,
      quoteRoutes: null,
      webhookRoutes: null,
      opsRoutes: null,
      controlRoutes: null,
      controlAuth: null,
      apiDocsEnabled: false,
    }).request("/core/v1/issuers");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ projectId: "project-1" });
  });

  test("protects and mounts internal receiver routes", async () => {
    const routes = new OpenAPIHono<AuthEnvironment>();
    routes.get("/", (context) =>
      context.json({ projectId: context.get("project").id }),
    );
    const response = await createApp({
      authMiddleware: async (context, next) => {
        context.set("project", {
          id: "project-1",
          name: "Project",
          rateLimit: 10,
          environment: "production",
        });
        await next();
      },
      issuerRoutes: null,
      receiverRoutes: routes,
      catalogRoutes: null,
      invoiceRoutes: null,
      quoteRoutes: null,
      webhookRoutes: null,
      opsRoutes: null,
      controlRoutes: null,
      controlAuth: null,
      apiDocsEnabled: false,
    }).request("/core/v1/receivers");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ projectId: "project-1" });
  });

  test("protects and mounts internal catalog routes", async () => {
    const routes = new OpenAPIHono<AuthEnvironment>();
    routes.get("/", (context) =>
      context.json({ projectId: context.get("project").id }),
    );
    const response = await createApp({
      authMiddleware: async (context, next) => {
        context.set("project", {
          id: "project-1",
          name: "Project",
          rateLimit: 10,
          environment: "production",
        });
        await next();
      },
      issuerRoutes: null,
      receiverRoutes: null,
      catalogRoutes: routes,
      invoiceRoutes: null,
      quoteRoutes: null,
      webhookRoutes: null,
      opsRoutes: null,
      controlRoutes: null,
      controlAuth: null,
      apiDocsEnabled: false,
    }).request("/core/v1/catalogs");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ projectId: "project-1" });
  });

  test("protects and mounts internal invoice routes", async () => {
    const routes = new OpenAPIHono<AuthEnvironment>();
    routes.get("/", (context) =>
      context.json({ projectId: context.get("project").id }),
    );
    const response = await createApp({
      authMiddleware: async (context, next) => {
        context.set("project", {
          id: "project-1",
          name: "Project",
          rateLimit: 10,
          environment: "production",
        });
        await next();
      },
      issuerRoutes: null,
      receiverRoutes: null,
      catalogRoutes: null,
      invoiceRoutes: routes,
      quoteRoutes: null,
      webhookRoutes: null,
      opsRoutes: null,
      controlRoutes: null,
      controlAuth: null,
      apiDocsEnabled: false,
    }).request("/core/v1/invoices");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ projectId: "project-1" });
  });

  test("protects and mounts internal quote routes", async () => {
    const routes = new OpenAPIHono<AuthEnvironment>();
    routes.get("/", (context) =>
      context.json({ projectId: context.get("project").id }),
    );
    const response = await createApp({
      authMiddleware: async (context, next) => {
        context.set("project", {
          id: "project-1",
          name: "Project",
          rateLimit: 10,
          environment: "production",
        });
        await next();
      },
      issuerRoutes: null,
      receiverRoutes: null,
      catalogRoutes: null,
      invoiceRoutes: null,
      quoteRoutes: routes,
      webhookRoutes: null,
      opsRoutes: null,
      controlRoutes: null,
      controlAuth: null,
      apiDocsEnabled: false,
    }).request("/core/v1/quotes");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ projectId: "project-1" });
  });

  test("protects and mounts internal webhook routes", async () => {
    const routes = new OpenAPIHono<AuthEnvironment>();
    routes.get("/endpoints", (context) =>
      context.json({ projectId: context.get("project").id }),
    );
    const app = createApp({
      authMiddleware: async (context, next) => {
        const authorized = context.req.header("Authorization") === "Bearer ok";
        if (!authorized) {
          return context.json({ error: "unauthorized", message: "no" }, 401);
        }
        context.set("project", {
          id: "project-1",
          name: "Project",
          rateLimit: 10,
          environment: "production",
        });
        await next();
      },
      issuerRoutes: null,
      receiverRoutes: null,
      catalogRoutes: null,
      invoiceRoutes: null,
      quoteRoutes: null,
      webhookRoutes: routes,
      opsRoutes: null,
      controlRoutes: null,
      controlAuth: null,
      apiDocsEnabled: false,
    });

    const authenticated = await app.request("/core/v1/webhooks/endpoints", {
      headers: { Authorization: "Bearer ok" },
    });
    expect(authenticated.status).toBe(200);
    expect(await authenticated.json()).toEqual({ projectId: "project-1" });

    // Webhook configuration holds signing secrets: it must sit behind the same
    // bearer gate as every other internal route.
    const anonymous = await app.request("/core/v1/webhooks/endpoints");
    expect(anonymous.status).toBe(401);
  });
});
