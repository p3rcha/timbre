import { describe, expect, test } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";

import { CatalogUnavailableError } from "../cabys/store";
import { ExpectedTotalMismatchError } from "../fiscal/v4.4/calculator";
import { CallerSuppliedTaxError } from "../fiscal/v4.4/invoice-schema";
import { RegimeUnsupportedError } from "../fiscal/v4.4/tax/derive";
import { TariffAmbiguousError } from "../fiscal/v4.4/tax/tariff-table";
import { ExonerationAuthorizationFormatError } from "../hacienda/exoneration-client";
import {
  CabysUnknownError,
  ExonerationCabysNotCoveredError,
  ExonerationExpiredError,
  ExonerationNotFoundError,
  ExonerationUnavailableError,
  IssuerNotFoundError,
  type QuoteResult,
} from "../invoices/quote-service";
import type { AuthEnvironment } from "../middleware/auth";
import { createQuoteRoutes } from "./quotes";

/**
 * The HTTP surface of the quote endpoint, with an injected fake service: no
 * database, no catalog, no auth middleware. What is asserted here is the
 * mapping from a refusal to a status code, which is the part of the contract
 * an integrator writes code against.
 */

const ISSUER_ID = "22222222-2222-4222-8222-222222222222";
const CATALOG_VERSION = "11111111-1111-4111-8111-111111111111";

const QUOTE: QuoteResult = {
  catalogVersion: CATALOG_VERSION,
  lines: [
    {
      numeroLinea: 1,
      montoTotal: "10000.00000",
      subTotal: "10000.00000",
      baseImponible: "10000.00000",
      impuesto: [
        {
          codigo: "01",
          codigoTarifaIVA: "08",
          monto: "1300.00000",
          montoExoneracion: "0.00000",
          montoNeto: "1300.00000",
        },
      ],
      impuestoAsumidoEmisorFabrica: "0.00000",
      impuestoNeto: "1300.00000",
      montoTotalLinea: "11300.00000",
      kind: "mercancia",
      status: "gravado",
    },
  ],
  resumen: {
    codigoTipoMoneda: { codigoMoneda: "CRC", tipoCambio: "1.00000" },
    totalServGravados: "0.00000",
    totalServExentos: "0.00000",
    totalServExonerado: "0.00000",
    totalServNoSujeto: "0.00000",
    totalMercanciasGravadas: "10000.00000",
    totalMercanciasExentas: "0.00000",
    totalMercExonerada: "0.00000",
    totalMercNoSujeta: "0.00000",
    totalGravado: "10000.00000",
    totalExento: "0.00000",
    totalExonerado: "0.00000",
    totalNoSujeto: "0.00000",
    totalVenta: "10000.00000",
    totalDescuentos: "0.00000",
    totalVentaNeta: "10000.00000",
    totalDesgloseImpuesto: [
      { codigo: "01", codigoTarifaIVA: "08", totalMontoImpuesto: "1300.00000" },
    ],
    totalImpuesto: "1300.00000",
    totalImpAsumEmisorFabrica: "0.00000",
    totalIVADevuelto: "0.00000",
    totalOtrosCargos: "0.00000",
    totalComprobante: "11300.00000",
  },
  provenance: [
    {
      scope: "line[1]",
      cabys: "2312000000300",
      catalogVersion: CATALOG_VERSION,
      catalogRate: "13.00",
      rule: "R-RATE-13",
      confidence: "confirmed",
      codigoTarifaIVA: "08",
      overrides: [],
    },
  ],
  warnings: [],
};

const VALID_BODY = {
  issuerId: ISSUER_ID,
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
};

/**
 * The quote routes as `server.ts` mounts them: behind a middleware that puts
 * the authenticated project on the context, and inside a parent app whose
 * `onError` is the gateway's own. Mounting matters -- a sub-app's error
 * handler only survives `app.route()` because Hono wraps it, and the refusal
 * this endpoint has to produce from inside the request validator depends on
 * exactly that.
 */
function mounted(
  quote: (projectId: string, request: unknown) => Promise<QuoteResult> = async () =>
    QUOTE,
) {
  const app = new OpenAPIHono<AuthEnvironment>();
  app.use("*", async (context, next) => {
    context.set("project", { id: "project-1", name: "Project", rateLimit: 10, environment: "production" });
    await next();
  });
  app.route("/", createQuoteRoutes({ quote }));
  return app;
}

function post(app: OpenAPIHono<AuthEnvironment>, body: unknown) {
  return app.request("/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function refusing(error: Error) {
  return mounted(async () => {
    throw error;
  });
}

describe("POST /quotes", () => {
  test("returns the priced sale and the catalog version behind it", async () => {
    let seen: unknown[] = [];
    const response = await post(
      mounted(async (...args) => {
        seen = args;
        return QUOTE;
      }),
      VALID_BODY,
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.catalogVersion).toBe(CATALOG_VERSION);
    expect(body.resumen.totalComprobante).toBe("11300.00000");
    expect(body.provenance[0].rule).toBe("R-RATE-13");
    // The project from the authenticated context scopes the quote, so one
    // project cannot price a sale against another project's issuer.
    expect(seen[0]).toBe("project-1");
    expect(seen[1]).toMatchObject({ issuerId: ISSUER_ID });
  });

  test("rejects a malformed payload with 400 and the offending issues", async () => {
    const response = await post(mounted(), { issuerId: ISSUER_ID, lines: [] });

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe("invalid_payload");
    expect(Array.isArray(body.issues)).toBe(true);
  });

  test("refuses an unknown CAByS code with 422 cabys_unknown", async () => {
    const response = await post(
      refusing(new CabysUnknownError("2312000000300", "line[1]", "2026-05-31")),
      VALID_BODY,
    );

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("cabys_unknown");
  });

  test("refuses an unmodelled rate with 422 tariff_ambiguous", async () => {
    const response = await post(
      refusing(new TariffAmbiguousError("7.00", ["13.00"])),
      VALID_BODY,
    );

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("tariff_ambiguous");
  });

  test("refuses an unmodelled regime with 422 regime_unsupported", async () => {
    const response = await post(
      refusing(new RegimeUnsupportedError("zona_franca")),
      VALID_BODY,
    );

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("regime_unsupported");
  });

  // The refusal that has to survive the request VALIDATOR, not the handler:
  // `saleLineSchema` throws it from inside its preprocess step, before the
  // handler runs. A caller migrating from the XSD-shaped contract must get
  // this named 422, never a 500 or the gateway's generic 503.
  test("refuses a caller-supplied tax field with 422 tax_supplied_by_caller", async () => {
    const response = await post(mounted(), {
      ...VALID_BODY,
      lines: [{ ...VALID_BODY.lines[0], esServicio: false }],
    });

    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.error).toBe("tax_supplied_by_caller");
    expect(body.message).toContain("esServicio");
  });

  test("maps a thrown CallerSuppliedTaxError from the service the same way", async () => {
    const response = await post(
      refusing(new CallerSuppliedTaxError("tax_supplied_by_caller: nope")),
      VALID_BODY,
    );

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("tax_supplied_by_caller");
  });

  test("refuses a disagreeing expectedTotal with 422 expected_total_mismatch", async () => {
    const response = await post(
      refusing(new ExpectedTotalMismatchError("10000", "11300.00000")),
      VALID_BODY,
    );

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("expected_total_mismatch");
  });

  // Every exoneration refusal is a 422: the request was well formed and the
  // tax rules declined it. Note especially the last one -- an outage at
  // `/fe/ex` refuses issuance rather than charging the full rate to a legally
  // exempt buyer, which is the availability cost the design spec accepts
  // knowingly.
  test.each([
    ["exoneration_not_found", new ExonerationNotFoundError()],
    [
      "exoneration_expired",
      new ExonerationExpiredError("2026-01-01", "2026-03-31", "2026-05-31"),
    ],
    [
      "exoneration_cabys_not_covered",
      new ExonerationCabysNotCoveredError(["2312000000300"]),
    ],
    ["exoneration_unavailable", new ExonerationUnavailableError("timeout")],
  ])("refuses %s with 422", async (code, error) => {
    const response = await post(refusing(error), VALID_BODY);

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe(code);
  });

  // The one exoneration outcome that is NOT a 422. No request to Hacienda was
  // made and retrying is pointless: this is a malformed body field, and 422
  // has to keep meaning "well-formed request the tax rules refuse".
  test("reports a malformed authorization number as 400, not 422", async () => {
    const response = await post(
      refusing(new ExonerationAuthorizationFormatError()),
      VALID_BODY,
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe("exoneration_authorization_malformed");
    // The offending value is the buyer's tax affairs and is never echoed.
    expect(body.message).not.toContain("AL-");
  });

  test("reports an unknown issuer as 404", async () => {
    const response = await post(
      refusing(new IssuerNotFoundError(ISSUER_ID)),
      VALID_BODY,
    );

    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe("issuer_not_found");
  });

  // An outage is not the caller's mistake: it is the one failure here that is
  // worth retrying, so it must not be dressed up as a 422 refusal.
  test("reports an unavailable catalog as 503, matching the catalog route", async () => {
    const response = await post(
      refusing(new CatalogUnavailableError("2019-01-01")),
      VALID_BODY,
    );

    expect(response.status).toBe(503);
    expect((await response.json()).error).toBe("catalog_unavailable");
  });

  // The 422 codes are the whole public contract of an authoritative engine:
  // an integrator writes their error handling against this list, so it has to
  // be in the document, not only in the handler.
  test("documents its refusal contract in the OpenAPI specification", async () => {
    const app = mounted();
    app.doc("/openapi.json", {
      openapi: "3.1.0",
      info: { title: "spec", version: "1" },
    });

    const document = await (await app.request("/openapi.json")).json();
    const operation = document.paths["/"].post;

    expect(Object.keys(operation.responses)).toEqual([
      "200",
      "400",
      "401",
      "404",
      "422",
      "503",
    ]);
    expect(operation.security).toEqual([{ BearerAuth: [] }]);
    expect(operation.responses["422"].description).toContain("cabys_unknown");
    expect(operation.responses["422"].description).toContain(
      "tax_supplied_by_caller",
    );
    expect(operation.responses["422"].description).toContain(
      "exoneration_unavailable",
    );
    expect(operation.responses["400"].description).toContain(
      "exoneration_authorization_malformed",
    );
    expect(document.components.schemas).toHaveProperty("QuoteRequest");
    expect(document.components.schemas).toHaveProperty("TaxProvenance");
  });

  // Only a refusal is turned into a status; anything else keeps travelling
  // and reaches the gateway's own handler, so a dependency failure can never
  // be mistaken for the caller having priced something impossible.
  test("lets an unexpected failure travel on to the gateway's error handler", async () => {
    const app = refusing(new Error("redis is on fire"));
    app.onError((_error, context) =>
      context.json({ error: "service_unavailable", message: "" }, 503),
    );

    const response = await post(app, VALID_BODY);
    expect(response.status).toBe(503);
    expect((await response.json()).error).toBe("service_unavailable");
  });
});
