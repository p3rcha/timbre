import { describe, expect, test } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import { join } from "node:path";
import { verifyFiscalArtifacts } from "../scripts/verify-fiscal-artifacts";
import type { AuthEnvironment } from "./middleware/auth";
import { registerApiDocumentation } from "./openapi";
import { createCatalogRoutes } from "./routes/catalogs";
import { createInvoiceRoutes } from "./routes/invoices";
import { createIssuerRoutes } from "./routes/issuers";
import { createQuoteRoutes } from "./routes/quotes";
import { createReceiverRoutes } from "./routes/receivers";
import { createWebhookRoutes } from "./routes/webhooks";
import { createApp } from "./server";

const scalarScript = "/docs/scalar.js";

interface OpenApiDocument {
  openapi: string;
  info: {
    title: string;
  };
  components?: {
    securitySchemes?: Record<string, unknown>;
    schemas?: Record<string, Record<string, unknown>>;
  };
  paths?: Record<string, unknown>;
}

/**
 * Every component schema the published contract names. A name that disappears
 * breaks every generated client, so losing one has to be an explicit edit here
 * rather than a silent diff.
 */
const publishedComponentSchemas = [
  "ActivityResponse",
  "ApiError",
  "BranchResponse",
  "BranchesResponse",
  "CabysCatalogVersionRef",
  "CabysFact",
  "CertificateMetadata",
  "CreateActivityRequest",
  "CreateBranchRequest",
  "CreateInvoiceRequest",
  "CreateTerminalRequest",
  "CreateWebhookEndpointRequest",
  "CreatedWebhookEndpointResponse",
  "CredentialVerification",
  "CredentialVerificationAttempt",
  "Environment",
  "EnvironmentCredentialResponse",
  "EnvironmentCredentialState",
  "HealthResponse",
  "InvoiceArtifactLink",
  "InvoiceDocumentType",
  "InvoiceEventResponse",
  "InvoiceEventsResponse",
  "InvoiceResponse",
  "InvoiceProvenanceResponse",
  "InvoiceRepresentation",
  "InvoiceStatus",
  "IssuableDocumentType",
  "IssuerBrandingResponse",
  "IssuerProfileResponse",
  "IssuerSummaryResponse",
  "IssuersResponse",
  "OnboardIssuerProfileRequest",
  "PutBrandingRequest",
  "QuoteRequest",
  "QuoteResponse",
  "QuotedLine",
  "QuotedResumen",
  "QuotedSurtidoComponent",
  "QuotedTax",
  "RotatedWebhookSecretResponse",
  "SaleInvoice",
  "SearchCabysResponse",
  "SetEnvironmentCredentialRequest",
  // Additive: the body of PUT /issuers/{issuerId}/active. Nothing already
  // published changed shape -- a new sibling path with a new request schema.
  "SetIssuerActiveRequest",
  "TaxProvenance",
  "TaxRegime",
  "TerminalResponse",
  "TerminalsResponse",
  "TestWebhookDeliveryResponse",
  "UploadCertificateRequest",
  "UpdateTaxRegimeRequest",
  "ValidateReceiverRequest",
  "ValidationApiError",
  "WebhookDeliveriesResponse",
  "WebhookDeliveryResponse",
  "WebhookDeliveryStatus",
  "WebhookEndpointResponse",
  "WebhookEndpointsResponse",
];

/**
 * The whole API mounted exactly as `startServer` mounts it. Generating the
 * document never invokes a handler, so the route dependencies are not stubbed
 * out -- only the schemas and the route metadata are ever read.
 */
function documentedApp() {
  const unusedDependencies = {} as never;
  return createApp({
    authMiddleware: (async (_context: unknown, next: () => Promise<void>) => {
      await next();
    }) as never,
    issuerRoutes: createIssuerRoutes(unusedDependencies),
    receiverRoutes: createReceiverRoutes(unusedDependencies),
    catalogRoutes: createCatalogRoutes(unusedDependencies),
    invoiceRoutes: createInvoiceRoutes(unusedDependencies),
    quoteRoutes: createQuoteRoutes(unusedDependencies),
    webhookRoutes: createWebhookRoutes(unusedDependencies),
    opsRoutes: null,
    controlRoutes: null,
    controlAuth: null,
    apiDocsEnabled: true,
  });
}

describe("API documentation", () => {
  test("serves the OpenAPI 3.1 document with bearer authentication", async () => {
    const app = new OpenAPIHono<AuthEnvironment>();
    registerApiDocumentation(app);

    const response = await app.request("/openapi.json");
    const document = (await response.json()) as OpenApiDocument;

    expect(response.status).toBe(200);
    expect(document.openapi).toBe("3.1.0");
    expect(document.info.title).toBe("Timbre Core API");
    expect(document.components?.securitySchemes?.BearerAuth).toEqual({
      type: "http",
      scheme: "bearer",
      bearerFormat: "API key",
    });
    expect(document.paths).not.toHaveProperty("/openapi.json");
    expect(document.paths).not.toHaveProperty("/docs");
  });

  test("names every published component schema", async () => {
    const response = await documentedApp().request("/openapi.json");
    const document = (await response.json()) as OpenApiDocument;

    expect(Object.keys(document.components?.schemas ?? {}).sort()).toEqual(
      [...publishedComponentSchemas].sort(),
    );
  });

  test("keeps the annotations on schemas the HTTP layer does not own", async () => {
    const response = await documentedApp().request("/openapi.json");
    const document = (await response.json()) as OpenApiDocument;

    // Built in `fiscal/v4.4/`, annotated in `routes/receivers.ts`.
    const validateReceiverRequest = document.components?.schemas
      ?.ValidateReceiverRequest as {
      properties: Record<string, { description?: string; example?: unknown }>;
    };
    expect(validateReceiverRequest.properties.identificacion).toMatchObject({
      description: "The Receptor identification to validate.",
      example: { tipo: "02", numero: "3101123456" },
    });
    expect(validateReceiverRequest.properties.policy).toMatchObject({
      description:
        "Overrides the server's default receiver-validation policy for this request.",
      example: "required",
    });

    // Built in `invoices/quote-service`, named in `routes/quotes.ts`. The name
    // only survives as a component if the annotation took: an unnamed schema is
    // inlined into the path instead of referenced.
    expect(
      (document.paths?.["/core/v1/quotes"] as Record<string, never>)?.post,
    ).toMatchObject({
      requestBody: {
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/QuoteRequest" },
          },
        },
      },
    });
  });

  /**
   * `.openapi()` is monkey-patched onto `z.ZodType.prototype` by
   * `@hono/zod-openapi`, and zod v4 copies prototype extensions onto each schema
   * at *construction* time, so a schema built before that patch runs never gains
   * the method. Annotating an imported schema with `.openapi()` therefore only
   * works when some unrelated module happens to pull in `@hono/zod-openapi`
   * first -- it passes in isolation and throws in a full run.
   *
   * This has to be a subprocess: the hazardous order can only be created before
   * anything in this process has imported `@hono/zod-openapi`, and this file
   * has.
   */
  test("builds the document when the plain-zod schema modules load first", () => {
    const source = `
      const directory = ${JSON.stringify(import.meta.dir)};
      // The order a full-suite run produces: schemas built against plain zod,
      // before anything drags in @hono/zod-openapi.
      await import(directory + "/fiscal/v4.4/invoice-schema.ts");
      await import(directory + "/fiscal/v4.4/receiver.ts");
      await import(directory + "/invoices/quote-service.ts");

      const { createApp } = await import(directory + "/server.ts");
      const [catalogs, invoices, issuers, quotes, receivers, webhooks] =
        await Promise.all(
          ["catalogs", "invoices", "issuers", "quotes", "receivers", "webhooks"]
            .map((name) => import(directory + "/routes/" + name + ".ts")),
        );

      const app = createApp({
        authMiddleware: async (_context, next) => { await next(); },
        issuerRoutes: issuers.createIssuerRoutes({}),
        receiverRoutes: receivers.createReceiverRoutes({}),
        catalogRoutes: catalogs.createCatalogRoutes({}),
        invoiceRoutes: invoices.createInvoiceRoutes({}),
        quoteRoutes: quotes.createQuoteRoutes({}),
        webhookRoutes: webhooks.createWebhookRoutes({}),
        opsRoutes: null,
        controlRoutes: null,
        controlAuth: null,
        apiDocsEnabled: true,
      });

      const document = await (await app.request("/openapi.json")).json();
      console.log(JSON.stringify(Object.keys(document.components.schemas).sort()));
    `;

    const result = Bun.spawnSync(["bun", "-e", source], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `Loading the schema modules before @hono/zod-openapi broke the document:\n${result.stderr.toString()}`,
      );
    }

    expect(JSON.parse(result.stdout.toString()) as string[]).toEqual(
      [...publishedComponentSchemas].sort(),
    );
  });

  test("serves the Scalar bundle itself, byte for byte what the manifest pins", async () => {
    const app = new OpenAPIHono<AuthEnvironment>();
    registerApiDocumentation(app);

    const response = await app.request("/docs/scalar.js");
    const bytes = new Uint8Array(await response.arrayBuffer());

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/javascript");
    expect(bytes.byteLength).toBeGreaterThan(1_000_000);
    expect(new TextDecoder().decode(bytes.slice(0, 400))).toContain(
      "@scalar/api-reference 1.62.9",
    );
    await expect(
      verifyFiscalArtifacts(
        join(import.meta.dir, "../resources/scalar/manifest.json"),
      ),
    ).resolves.toContain("Verified 1 pinned artifact");
  });

  test("serves Scalar without embedding credentials", async () => {
    const app = new OpenAPIHono<AuthEnvironment>();
    registerApiDocumentation(app);

    const response = await app.request("/docs");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(html).toContain("/openapi.json");
    expect(html).toContain("Timbre Core API Reference");

    const scriptSources = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map(
      (match) => match[1],
    );
    // Same origin only: a reference page that needs the internet renders blank
    // on the networks self-hosted deployments tend to run on.
    expect(scriptSources).toEqual([scalarScript]);
    expect(html).not.toMatch(/https?:\/\/cdn\./);

    const configurationMatch = html.match(
      /Scalar\.createApiReference\('#app',\s*(\{[\s\S]*?\})\s*\)/,
    );
    if (!configurationMatch?.[1]) {
      throw new Error("Expected serialized Scalar configuration");
    }

    const configuration = JSON.parse(configurationMatch[1]) as Record<
      string,
      unknown
    >;
    expect(JSON.stringify(configuration)).not.toMatch(
      /"(?:authentication|auth|token|authorization|proxy|proxyUrl)"\s*:/i,
    );
  });
});
