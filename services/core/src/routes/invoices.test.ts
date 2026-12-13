import { describe, expect, test } from "bun:test";
import type { CalculatedInvoiceSnapshot } from "../fiscal/v4.4/calculator";
import { OpenAPIHono } from "@hono/zod-openapi";
import { Hono } from "hono";

import fixtureDocument from "../../test/fixtures/fiscal/fe-complete.json";
import { saleInvoiceSchema } from "../invoices/sale-schema";
import {
  REPRESENTATION_PDF_ARTIFACT,
  artifactContentType,
  artifactExtension,
} from "../invoices/artifacts";
import { InvoiceServiceError } from "../invoices/service";
import type {
  InvoiceOperationResult,
  StoredInvoice,
  StoredInvoiceArtifact,
  StoredInvoiceEvent,
} from "../invoices/service";
import type { AuthEnvironment } from "../middleware/auth";
import {
  createInvoiceRoutes,
  type InvoiceRouteDependencies,
} from "./invoices";

const INVOICE_ID = "5a60ffbb-b48f-4912-9f0f-291ecf4f9315";
const ISSUER_ID = "22222222-2222-4222-8222-222222222222";
/**
 * A sale-shaped document: identity blocks lifted from the repository's complete
 * FE fixture, and a single line carrying only what Timbre cannot derive.
 */
const VALID_INVOICE = saleInvoiceSchema.parse({
  proveedorSistemas: fixtureDocument.proveedorSistemas,
  codigoActividadEmisor: fixtureDocument.codigoActividadEmisor,
  emisor: fixtureDocument.emisor,
  receptor: fixtureDocument.receptor,
  condicionVenta: "01",
  lines: [
    {
      lineNumber: 1,
      cabys: "2312000000300",
      detail: "Harina de arroz",
      quantity: "2",
      unitOfMeasure: "Unid",
      unitPrice: "5000",
    },
  ],
});

function storedInvoice(overrides: Partial<StoredInvoice> = {}): StoredInvoice {
  return {
    id: INVOICE_ID,
    projectId: "project-1",
    issuerId: ISSUER_ID,
    environment: "sandbox",
    documentType: "FE",
    status: "draft",
    branchCode: "001",
    terminalCode: "00001",
    idempotencyKey: null,
    requestFingerprint: null,
    clave: null,
    numeroConsecutivo: null,
    totalComprobante: null,
    currency: null,
    receiverValidation: null,
    cabysCatalogVersionId: null,
    createdAt: new Date("2026-07-22T20:30:00Z"),
    finalizedAt: null,
    ...overrides,
  };
}

function storedArtifact(
  overrides: Partial<StoredInvoiceArtifact> = {},
): StoredInvoiceArtifact {
  return {
    invoiceId: INVOICE_ID,
    artifactType: "signed_xml",
    content: new TextEncoder().encode("<FacturaElectronica>signed</FacturaElectronica>"),
    sha256: "b".repeat(64),
    createdAt: new Date("2026-07-22T20:30:00Z"),
    clave: "50601072600310112345600100001010000000001112345678",
    ...overrides,
  };
}

function dependencies(
  overrides: Partial<InvoiceRouteDependencies> = {},
): InvoiceRouteDependencies {
  return {
    createInvoice: async (): Promise<InvoiceOperationResult> => ({
      invoice: storedInvoice(),
      replay: false,
    }),
    finalizeInvoice: async (): Promise<InvoiceOperationResult> => ({
      invoice: storedInvoice({ status: "queued", clave: "CLAVE" }),
      replay: false,
    }),
    getInvoice: async () => storedInvoice(),
    getInvoiceDeliverables: async () => ({
      representation: { status: "awaiting_acceptance" },
      artifacts: [],
    }),
    getInvoiceProvenance: async () => ({
      cabysCatalogVersionId: null,
      provenance: [],
    }),
    getArtifact: async () => storedArtifact(),
    listEvents: async () => [],
    retryInvoice: async () => storedInvoice({ status: "queued" }),
    ...overrides,
  };
}

function appFor(routeDependencies: InvoiceRouteDependencies) {
  const app = new Hono<AuthEnvironment>();
  app.use("*", async (context, next) => {
    context.set("project", { id: "project-1", name: "Project", rateLimit: 10, environment: "production" });
    await next();
  });
  app.route("/invoices", createInvoiceRoutes(routeDependencies));
  return app;
}

function createBody(overrides: Record<string, unknown> = {}) {
  return {
    issuerId: ISSUER_ID,
    branchCode: "001",
    terminalCode: "00001",
    invoice: VALID_INVOICE,
    ...overrides,
  };
}

function postCreate(body: unknown, idempotencyKey?: string) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  return new Request("http://localhost/invoices", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("invoice routes", () => {
  test("publishes the invoice OpenAPI contract with BearerAuth", () => {
    const routes = createInvoiceRoutes(dependencies());
    expect(routes).toBeInstanceOf(OpenAPIHono);

    const document = routes.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Invoice routes", version: "1.0.0" },
    });
    const create = document.paths?.["/"]?.post;
    const finalize = document.paths?.["/{id}/finalize"]?.post;
    const events = document.paths?.["/{id}/events"]?.get;
    const retry = document.paths?.["/{id}/retry"]?.post;

    expect(create?.security).toEqual([{ BearerAuth: [] }]);
    expect(create?.tags).toEqual(["Invoices"]);
    expect(finalize).toBeDefined();
    expect(events).toBeDefined();
    expect(retry).toBeDefined();
  });

  test("creates a draft and returns 201 with the environment", async () => {
    const app = appFor(dependencies());
    const response = await app.request(postCreate(createBody()));
    expect(response.status).toBe(201);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.status).toBe("draft");
    expect(body.environment).toBe("sandbox");
  });

  test("create-and-finalize returns 201 with a queued invoice", async () => {
    const app = appFor(
      dependencies({
        createInvoice: async () => ({
          invoice: storedInvoice({ status: "queued", clave: "CLAVE" }),
          warnings: [{ code: "X", message: "y" }],
          replay: false,
        }),
      }),
    );
    const response = await app.request(
      postCreate(createBody({ finalize: true })),
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.status).toBe("queued");
    expect(body.environment).toBe("sandbox");
    expect(body.warnings).toEqual([{ code: "X", message: "y" }]);
  });

  test("an idempotent replay returns 200", async () => {
    const app = appFor(
      dependencies({
        createInvoice: async () => ({
          invoice: storedInvoice(),
          replay: true,
        }),
      }),
    );
    const response = await app.request(
      postCreate(createBody(), "de0d4f6e-b6f5-4e7d-8a1a-126263f079fb"),
    );
    expect(response.status).toBe(200);
  });

  test("an idempotency conflict maps to 409", async () => {
    const app = appFor(
      dependencies({
        createInvoice: async () => {
          throw new InvoiceServiceError(
            "idempotency_conflict",
            "reused key with a different body",
          );
        },
      }),
    );
    const response = await app.request(
      postCreate(createBody(), "de0d4f6e-b6f5-4e7d-8a1a-126263f079fb"),
    );
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("idempotency_conflict");
  });

  test("an environment mismatch maps to 422", async () => {
    const app = appFor(
      dependencies({
        createInvoice: async () => {
          throw new InvoiceServiceError("environment_mismatch", "nope");
        },
      }),
    );
    const response = await app.request(
      postCreate(createBody({ environment: "production" })),
    );
    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("environment_mismatch");
  });

  test("an unknown issuer maps to 404", async () => {
    const app = appFor(
      dependencies({
        createInvoice: async () => {
          throw new InvoiceServiceError("issuer_not_found", "nope");
        },
      }),
    );
    const response = await app.request(postCreate(createBody()));
    expect(response.status).toBe(404);
  });

  test("an invalid Idempotency-Key maps to 400", async () => {
    const app = appFor(dependencies());
    const response = await app.request(postCreate(createBody(), "not-a-uuid"));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid_idempotency_key");
  });

  test("an invalid body maps to 400", async () => {
    const app = appFor(dependencies());
    const response = await app.request(postCreate({ issuerId: "not-a-uuid" }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid_payload");
  });

  test("finalize returns 200 and always includes environment", async () => {
    const app = appFor(dependencies());
    const response = await app.request(
      new Request(`http://localhost/invoices/${INVOICE_ID}/finalize`, {
        method: "POST",
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.status).toBe("queued");
    expect(body.environment).toBe("sandbox");
  });

  test("finalize maps invalid_transition to 409", async () => {
    const app = appFor(
      dependencies({
        finalizeInvoice: async () => {
          throw new InvoiceServiceError("invalid_transition", "not a draft");
        },
      }),
    );
    const response = await app.request(
      new Request(`http://localhost/invoices/${INVOICE_ID}/finalize`, {
        method: "POST",
      }),
    );
    expect(response.status).toBe(409);
  });

  test("GET returns 200 with environment, 404 when missing", async () => {
    const found = appFor(dependencies());
    const foundResponse = await found.request(
      `http://localhost/invoices/${INVOICE_ID}`,
    );
    expect(foundResponse.status).toBe(200);
    expect((await foundResponse.json()).environment).toBe("sandbox");

    const missing = appFor(dependencies({ getInvoice: async () => null }));
    const missingResponse = await missing.request(
      `http://localhost/invoices/${INVOICE_ID}`,
    );
    expect(missingResponse.status).toBe(404);
  });

  test("GET carries the emission date and the frozen ResumenFactura totals", async () => {
    const resumen = {
      codigoTipoMoneda: { codigoMoneda: "USD", tipoCambio: "512.34" },
      totalServGravados: "100.00000",
      totalServExentos: "0.00000",
      totalServExonerado: "0.00000",
      totalServNoSujeto: "0.00000",
      totalMercanciasGravadas: "0.00000",
      totalMercanciasExentas: "20.00000",
      totalMercExonerada: "0.00000",
      totalMercNoSujeta: "0.00000",
      totalGravado: "100.00000",
      totalExento: "20.00000",
      totalExonerado: "0.00000",
      totalNoSujeto: "0.00000",
      totalVenta: "120.00000",
      totalDescuentos: "0.00000",
      totalVentaNeta: "120.00000",
      totalDesgloseImpuesto: [
        { codigo: "01", codigoTarifaIVA: "08", totalMontoImpuesto: "13.00000" },
      ],
      totalImpuesto: "13.00000",
      totalImpAsumEmisorFabrica: "0.00000",
      totalIVADevuelto: "0.00000",
      totalOtrosCargos: "0.00000",
      totalComprobante: "133.00000",
    };
    const app = appFor(
      dependencies({
        getInvoice: async () =>
          storedInvoice({
            emissionDate: new Date("2026-09-30T23:30:00.000Z"),
            calculated: {
              resumen,
              lines: [],
              trace: [],
              warnings: [],
              totalComprobante: "133.00000",
              provenance: [],
            } as unknown as CalculatedInvoiceSnapshot,
          }),
      }),
    );

    const body = await (
      await app.request(`http://localhost/invoices/${INVOICE_ID}`)
    ).json();

    expect(body.emissionDate).toBe("2026-09-30T23:30:00.000Z");
    expect(body.summary).toMatchObject({
      currency: "USD",
      exchangeRate: "512.34",
      totalGravado: "100.00000",
      totalExento: "20.00000",
      totalImpuesto: "13.00000",
      totalComprobante: "133.00000",
      taxBreakdown: [
        { codigo: "01", codigoTarifaIVA: "08", totalMontoImpuesto: "13.00000" },
      ],
    });
  });

  test("GET answers a null summary for an invoice with no frozen calculation", async () => {
    const body = await (
      await appFor(dependencies()).request(
        `http://localhost/invoices/${INVOICE_ID}`,
      )
    ).json();

    expect(body.summary).toBeNull();
  });

  test("GET carries the PDF's state and the artifact links", async () => {
    const pdf = {
      type: "representation_pdf" as const,
      url: `/core/v1/invoices/${INVOICE_ID}/artifacts/representation_pdf`,
      sha256: "b".repeat(64),
      contentType: "application/pdf",
    };
    const app = appFor(
      dependencies({
        getInvoiceDeliverables: async () => ({
          representation: { status: "ready" },
          artifacts: [pdf],
        }),
      }),
    );

    const body = (await (
      await app.request(`http://localhost/invoices/${INVOICE_ID}`)
    ).json()) as Record<string, unknown>;

    expect(body.representation).toEqual({ status: "ready" });
    expect(body.artifacts).toEqual([pdf]);
  });

  test("GET says when the account's plan excludes the PDF, as a code", async () => {
    const app = appFor(
      dependencies({
        getInvoiceDeliverables: async () => ({
          representation: {
            status: "not_enabled",
            code: "representation_not_enabled",
            message: "PDF representation is not enabled for this account",
          },
          artifacts: [],
        }),
      }),
    );

    const body = (await (
      await app.request(`http://localhost/invoices/${INVOICE_ID}`)
    ).json()) as { representation: Record<string, unknown> };

    expect(body.representation.code).toBe("representation_not_enabled");
  });

  test("events returns 200 with environment and 404 when the invoice is missing", async () => {
    const events: StoredInvoiceEvent[] = [
      {
        id: "e1",
        type: "created",
        fromStatus: null,
        toStatus: "draft",
        detail: null,
        createdAt: new Date("2026-07-22T20:30:00Z"),
      },
    ];
    const app = appFor(dependencies({ listEvents: async () => events }));
    const response = await app.request(
      `http://localhost/invoices/${INVOICE_ID}/events`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.environment).toBe("sandbox");
    expect((body.events as unknown[]).length).toBe(1);

    const missing = appFor(dependencies({ getInvoice: async () => null }));
    const missingResponse = await missing.request(
      `http://localhost/invoices/${INVOICE_ID}/events`,
    );
    expect(missingResponse.status).toBe(404);
  });

  test("retry returns 200 and maps queue_unavailable to 503", async () => {
    const ok = appFor(dependencies());
    const okResponse = await ok.request(
      new Request(`http://localhost/invoices/${INVOICE_ID}/retry`, {
        method: "POST",
      }),
    );
    expect(okResponse.status).toBe(200);

    const down = appFor(
      dependencies({
        retryInvoice: async () => {
          throw new InvoiceServiceError("queue_unavailable", "queue down");
        },
      }),
    );
    const downResponse = await down.request(
      new Request(`http://localhost/invoices/${INVOICE_ID}/retry`, {
        method: "POST",
      }),
    );
    expect(downResponse.status).toBe(503);
  });
});

describe("GET /invoices/:id/provenance", () => {
  const PROVENANCE = [
    {
      scope: "line[1]",
      cabys: "8314300000000",
      catalogVersion: "cat-1",
      catalogRate: "13.00",
      rule: "R-RATE-13",
      confidence: "confirmed" as const,
      codigoTarifaIVA: "08" as const,
      overrides: [],
    },
  ];

  test("serves the frozen provenance for a 200 invoice", async () => {
    const response = await appFor(
      dependencies({
        getInvoiceProvenance: async () => ({
          cabysCatalogVersionId: "cat-version-uuid",
          provenance: PROVENANCE,
        }),
      }),
    ).request(new Request(`http://localhost/invoices/${INVOICE_ID}/provenance`));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.cabysCatalogVersionId).toBe("cat-version-uuid");
    expect(body.provenance[0].rule).toBe("R-RATE-13");
    expect(body.provenance[0].confidence).toBe("confirmed");
  });

  test("serves an empty list when the invoice predates derivation", async () => {
    const response = await appFor(
      dependencies({
        getInvoiceProvenance: async () => ({
          cabysCatalogVersionId: null,
          provenance: [],
        }),
      }),
    ).request(new Request(`http://localhost/invoices/${INVOICE_ID}/provenance`));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.cabysCatalogVersionId).toBeNull();
    expect(body.provenance).toEqual([]);
  });

  test("404s an unknown invoice", async () => {
    const response = await appFor(
      dependencies({ getInvoiceProvenance: async () => null }),
    ).request(new Request(`http://localhost/invoices/${INVOICE_ID}/provenance`));
    expect(response.status).toBe(404);
  });
});

describe("GET /invoices/:id/artifacts/:artifactType", () => {
  test("returns the stored bytes as XML with the hash as an ETag", async () => {
    const app = appFor(dependencies());

    const response = await app.request(
      `/invoices/${INVOICE_ID}/artifacts/signed_xml`,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/xml; charset=utf-8",
    );
    expect(response.headers.get("etag")).toBe(`"${"b".repeat(64)}"`);
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="50601072600310112345600100001010000000001112345678-signed_xml.xml"',
    );
    expect(await response.text()).toBe(
      "<FacturaElectronica>signed</FacturaElectronica>",
    );
  });

  test("passes the requested artifact type through to the service", async () => {
    const requested: string[] = [];
    const app = appFor(
      dependencies({
        getArtifact: async (_projectId, _invoiceId, artifactType) => {
          requested.push(artifactType);
          return storedArtifact({ artifactType });
        },
      }),
    );

    for (const artifactType of [
      "generated_xml",
      "signed_xml",
      "hacienda_response_xml",
    ]) {
      const response = await app.request(
        `/invoices/${INVOICE_ID}/artifacts/${artifactType}`,
      );
      expect(response.status).toBe(200);
    }
    expect(requested).toEqual([
      "generated_xml",
      "signed_xml",
      "hacienda_response_xml",
    ]);
  });

  test("a PDF the plan excludes is 403 representation_not_enabled, not a 404 to poll", async () => {
    const app = appFor(
      dependencies({
        getArtifact: async () => {
          throw new InvoiceServiceError(
            "representation_not_enabled",
            "PDF representation is not enabled for this account",
          );
        },
      }),
    );

    const response = await app.request(
      `/invoices/${INVOICE_ID}/artifacts/representation_pdf`,
    );

    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe("representation_not_enabled");
  });

  test("rejects an unknown artifact type without calling the service", async () => {
    let called = false;
    const app = appFor(
      dependencies({
        getArtifact: async () => {
          called = true;
          return storedArtifact();
        },
      }),
    );

    const response = await app.request(
      `/invoices/${INVOICE_ID}/artifacts/private_key`,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "invalid_path_parameter",
      message: "Path parameter is invalid",
    });
    expect(called).toBe(false);
  });

  test("maps a missing artifact to 404 with its own error code", async () => {
    const app = appFor(
      dependencies({
        getArtifact: async () => {
          throw new InvoiceServiceError(
            "artifact_not_found",
            "The invoice has no 'hacienda_response_xml' artifact yet",
          );
        },
      }),
    );

    const response = await app.request(
      `/invoices/${INVOICE_ID}/artifacts/hacienda_response_xml`,
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: "artifact_not_found",
    });
  });

  test("maps another project's invoice to 404", async () => {
    const app = appFor(
      dependencies({
        getArtifact: async () => {
          throw new InvoiceServiceError(
            "invoice_not_found",
            "Invoice does not exist for this project",
          );
        },
      }),
    );

    const response = await app.request(
      `/invoices/${INVOICE_ID}/artifacts/signed_xml`,
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "invoice_not_found" });
  });

  test("serves the PDF representation with its own content type and extension", async () => {
    const app = appFor(
      dependencies({
        getArtifact: async (_projectId, _invoiceId, artifactType) =>
          storedArtifact({ artifactType }),
      }),
    );

    const response = await app.request(
      `/invoices/${INVOICE_ID}/artifacts/${REPRESENTATION_PDF_ARTIFACT}`,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="50601072600310112345600100001010000000001112345678-representation_pdf.pdf"',
    );
  });

  test("404s a PDF representation that has not been generated yet, same as any other artifact", async () => {
    const app = appFor(
      dependencies({
        getArtifact: async () => {
          throw new InvoiceServiceError(
            "artifact_not_found",
            `The invoice has no '${REPRESENTATION_PDF_ARTIFACT}' artifact yet`,
          );
        },
      }),
    );

    const response = await app.request(
      `/invoices/${INVOICE_ID}/artifacts/${REPRESENTATION_PDF_ARTIFACT}`,
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "artifact_not_found" });
  });
});

describe("artifact content types", () => {
  test("a PDF artifact is served as a PDF, not as XML", () => {
    expect(artifactContentType(REPRESENTATION_PDF_ARTIFACT)).toBe(
      "application/pdf",
    );
    expect(artifactExtension(REPRESENTATION_PDF_ARTIFACT)).toBe("pdf");
  });

  test("the three XML artifacts are unchanged", () => {
    expect(artifactContentType("signed_xml")).toBe(
      "application/xml; charset=utf-8",
    );
    expect(artifactExtension("signed_xml")).toBe("xml");
  });
});

describe("issuable document types", () => {
  test("accepts every type the generator now covers, and passes it through", async () => {
    for (const documentType of ["FE", "TE", "NC", "ND"]) {
      let receivedType: string | undefined;
      const app = appFor(
        dependencies({
          createInvoice: async (_projectId, command) => {
            receivedType = command.documentType;
            return { invoice: storedInvoice(), replay: false };
          },
        }),
      );

      const response = await app.request(
        postCreate(createBody({ documentType })),
      );
      expect(response.status).toBe(201);
      expect(receivedType).toBe(documentType);
    }
  });

  test("refuses a type outside the family at the schema, before any consecutive is consumed", async () => {
    // FEC (Factura Electronica de Compra) and FEE (Exportacion) are real v4.4
    // documents with no generator here; the enum is what keeps one from
    // reaching the service and being numbered as something else.
    for (const documentType of ["FEC", "FEE", "REP"]) {
      let called = false;
      const app = appFor(
        dependencies({
          createInvoice: async () => {
            called = true;
            return { invoice: storedInvoice(), replay: false };
          },
        }),
      );
      const response = await app.request(postCreate(createBody({ documentType })));
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("invalid_payload");
      expect(called).toBe(false);
    }
  });

  test("still accepts FE, explicitly or by default", async () => {
    const app = appFor(dependencies());

    expect(
      (await app.request(postCreate(createBody({ documentType: "FE" })))).status,
    ).toBe(201);
    expect((await app.request(postCreate(createBody()))).status).toBe(201);
  });

  test("maps the service's unsupported_document_type to 422", async () => {
    const app = appFor(
      dependencies({
        createInvoice: async () => {
          throw new InvoiceServiceError(
            "unsupported_document_type",
            "Only 'FE' can be issued today",
          );
        },
      }),
    );

    const response = await app.request(postCreate(createBody()));

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("unsupported_document_type");
  });
});

describe("tax derivation refusals", () => {
  /**
   * The migration-facing error of tax derivation, and the one most easily
   * lost: `saleLineSchema` THROWS `CallerSuppliedTaxError` out of its
   * `z.preprocess`, which Hono catches at the innermost dispatch frame -- past
   * the handler's own try/catch and past the 400 hook. Without the route's
   * `onError` this surfaces as the gateway's generic 503, telling a caller
   * their request failed for reasons unknown rather than telling them the one
   * thing they need to hear: stop sending tax.
   */
  test("a caller-supplied tax field is 422 tax_supplied_by_caller, never 503", async () => {
    let called = false;
    const app = appFor(
      dependencies({
        createInvoice: async () => {
          called = true;
          return { invoice: storedInvoice(), replay: false };
        },
      }),
    );

    const response = await app.request(
      postCreate(
        createBody({
          invoice: {
            ...VALID_INVOICE,
            lines: [
              {
                ...VALID_INVOICE.lines[0],
                impuesto: [{ codigo: "01", monto: "1300.00000" }],
              },
            ],
          },
        }),
      ),
    );

    expect(response.status).toBe(422);
    const body = (await response.json()) as Record<string, string>;
    expect(body.error).toBe("tax_supplied_by_caller");
    expect(body.message).toContain("impuesto");
    // The refusal happened in the request validator; the service was never
    // reached, so nothing could have been numbered.
    expect(called).toBe(false);
  });

  test("`esServicio` gets the same named refusal, not zod's unrecognized key", async () => {
    const app = appFor(dependencies());
    const response = await app.request(
      postCreate(
        createBody({
          invoice: {
            ...VALID_INVOICE,
            lines: [{ ...VALID_INVOICE.lines[0], esServicio: true }],
          },
        }),
      ),
    );

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("tax_supplied_by_caller");
  });

  test("maps every derivation refusal the service raises to its documented status", async () => {
    const cases = [
      ["cabys_unknown", 422],
      ["tariff_ambiguous", 422],
      ["regime_unsupported", 422],
      ["exoneration_not_found", 422],
      ["exoneration_expired", 422],
      ["exoneration_cabys_not_covered", 422],
      ["exoneration_unavailable", 422],
      ["draft_predates_derivation", 422],
      ["exoneration_authorization_malformed", 400],
      ["catalog_unavailable", 503],
    ] as const;

    for (const [code, status] of cases) {
      const app = appFor(
        dependencies({
          createInvoice: async () => {
            throw new InvoiceServiceError(code, `refused: ${code}`);
          },
        }),
      );
      const response = await app.request(postCreate(createBody()));
      expect(response.status).toBe(status);
      expect((await response.json()).error).toBe(code);
    }
  });

  test("a draft that predates the cutover is refused at finalize", async () => {
    const app = appFor(
      dependencies({
        finalizeInvoice: async () => {
          throw new InvoiceServiceError(
            "draft_predates_derivation",
            "this draft was created before Timbre derived tax server-side",
          );
        },
      }),
    );

    const response = await app.request(
      new Request(`http://localhost/invoices/${INVOICE_ID}/finalize`, {
        method: "POST",
      }),
    );

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("draft_predates_derivation");
  });
});
