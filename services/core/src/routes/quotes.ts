import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";

import { ExpectedTotalMismatchError } from "../fiscal/v4.4/calculator";
import {
  codigoImpuestoSchema,
  codigoTarifaIvaSchema,
  monedaSchema,
} from "../fiscal/v4.4/codes";
import { ExonerationAuthorizationFormatError } from "../hacienda/exoneration-client";
import { quoteRequestSchema, type QuoteResult } from "../invoices/quote-service";
import { taxProvenanceSchema } from "../invoices/schemas";
import type { AuthEnvironment } from "../middleware/auth";
import { apiErrorSchema, validationApiErrorSchema } from "../types";

/**
 * `POST /core/v1/quotes` -- price a sale with no fiscal side effects.
 *
 * Every refusal this endpoint can answer with is a 422 from the design
 * spec's error contract, because an authoritative engine refuses rather than
 * warns. The one exception is a catalog outage, which is a 503: the caller
 * did nothing wrong and retrying is the right response, exactly as
 * `routes/catalogs.ts` already treats it.
 */

// ---------------------------------------------------------------------------
// Response shape -- a mirror of `calculator.ts`'s output types
// ---------------------------------------------------------------------------

const calculatedTaxSchema = z
  .strictObject({
    codigo: codigoImpuestoSchema,
    codigoTarifaIVA: codigoTarifaIvaSchema.optional(),
    monto: z.string(),
    montoExoneracion: z.string(),
    montoNeto: z.string(),
  })
  .openapi("QuotedTax");

const calculatedSurtidoSchema = z
  .strictObject({
    montoTotalSurtido: z.string(),
    subTotalSurtido: z.string(),
    baseImponibleSurtido: z.string(),
    impuestoSurtido: z.array(calculatedTaxSchema),
  })
  .openapi("QuotedSurtidoComponent");

const quotedLineSchema = z
  .strictObject({
    numeroLinea: z.number().int(),
    montoTotal: z.string(),
    subTotal: z.string(),
    baseImponible: z.string(),
    impuesto: z.array(calculatedTaxSchema),
    impuestoAsumidoEmisorFabrica: z.string(),
    impuestoNeto: z.string(),
    montoTotalLinea: z.string(),
    /**
     * Never present on a quote: CAByS bundle (surtido) lines are refused by
     * `saleLineSchema`. Declared because the calculator's line type carries
     * it, so the two cannot drift.
     */
    surtido: z.array(calculatedSurtidoSchema).optional(),
    kind: z.enum(["servicio", "mercancia"]).openapi({
      description:
        "Goods-vs-services classification, derived from the CAByS catalog, never from the caller.",
    }),
    status: z.enum(["gravado", "exento", "exonerado", "noSujeto"]),
  })
  .openapi("QuotedLine");

const quotedResumenSchema = z
  .strictObject({
    codigoTipoMoneda: z.strictObject({
      codigoMoneda: monedaSchema,
      tipoCambio: z.string(),
    }),
    totalServGravados: z.string(),
    totalServExentos: z.string(),
    totalServExonerado: z.string(),
    totalServNoSujeto: z.string(),
    totalMercanciasGravadas: z.string(),
    totalMercanciasExentas: z.string(),
    totalMercExonerada: z.string(),
    totalMercNoSujeta: z.string(),
    totalGravado: z.string(),
    totalExento: z.string(),
    totalExonerado: z.string(),
    totalNoSujeto: z.string(),
    totalVenta: z.string(),
    totalDescuentos: z.string(),
    totalVentaNeta: z.string(),
    totalDesgloseImpuesto: z.array(
      z.strictObject({
        codigo: codigoImpuestoSchema,
        codigoTarifaIVA: codigoTarifaIvaSchema.optional(),
        totalMontoImpuesto: z.string(),
      }),
    ),
    totalImpuesto: z.string(),
    totalImpAsumEmisorFabrica: z.string(),
    totalIVADevuelto: z.string(),
    totalOtrosCargos: z.string(),
    medioPago: z
      .array(
        z.strictObject({
          tipoMedioPago: z.string().optional(),
          medioPagoOtros: z.string().optional(),
          totalMedioPago: z.string().optional(),
        }),
      )
      .optional(),
    totalComprobante: z.string(),
  })
  .openapi("QuotedResumen");

const quoteResponseSchema = z
  .strictObject({
    catalogVersion: z.uuid().openapi({
      description:
        "The single CAByS catalog version every line resolved against. A quote never spans two versions.",
    }),
    lines: z.array(quotedLineSchema),
    resumen: quotedResumenSchema,
    provenance: z.array(taxProvenanceSchema),
    warnings: z.array(
      z.strictObject({
        code: z.string(),
        message: z.string(),
        scope: z.string().optional(),
      }),
    ),
  })
  .openapi("QuoteResponse");

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

/**
 * Every refusal the quote path can produce, and the status it answers with.
 *
 * `cabys_withdrawn` is listed and dormant: nothing raises it until the
 * catalog establishes what Hacienda's `estado` column means, and it is kept here so
 * the contract a caller reads is the whole contract rather than the subset
 * that happens to be reachable today.
 */
const REFUSAL_STATUS = {
  cabys_unknown: 422,
  cabys_withdrawn: 422,
  tariff_ambiguous: 422,
  tax_supplied_by_caller: 422,
  regime_unsupported: 422,
  expected_total_mismatch: 422,
  exoneration_not_found: 422,
  exoneration_expired: 422,
  exoneration_cabys_not_covered: 422,
  exoneration_unavailable: 422,
  /**
   * The one exoneration outcome that is NOT a 422. A number that could not be
   * an authorization number at all is a malformed body field like any other,
   * and no request to Hacienda was made. Keeping it at 400 keeps 422's meaning
   * clean: "a well-formed request the tax rules refuse".
   */
  exoneration_authorization_malformed: 400,
  issuer_not_found: 404,
  catalog_unavailable: 503,
} as const satisfies Record<string, 400 | 404 | 422 | 503>;

type RefusalCode = keyof typeof REFUSAL_STATUS;

function refusalCodeOf(error: unknown): RefusalCode | null {
  // `ExpectedTotalMismatchError` predates this endpoint and spells its code in
  // SCREAMING_CASE; every other refusal already carries the API's own code.
  if (error instanceof ExpectedTotalMismatchError) {
    return "expected_total_mismatch";
  }
  // Likewise the exoneration client's own error, which is shared with the
  // Hacienda layer and spells its code that layer's way.
  if (error instanceof ExonerationAuthorizationFormatError) {
    return "exoneration_authorization_malformed";
  }
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code in REFUSAL_STATUS
    ? (code as RefusalCode)
    : null;
}

/**
 * Render a refusal, or return `null` when the error is not one -- an
 * unexpected failure must keep travelling rather than be dressed up as a
 * caller mistake.
 */
function refusalResponse(context: Context, error: unknown) {
  const code = refusalCodeOf(error);
  if (!code) {
    return null;
  }
  return context.json(
    { error: code, message: (error as Error).message },
    REFUSAL_STATUS[code],
  );
}

const quoteRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["Quotes"],
  summary: "Price a sale without issuing anything",
  description:
    "Runs the same CAByS-driven tax derivation and monetary calculation a real invoice runs, and stops there: no consecutive is consumed, no clave allocated, no signature produced and no invoice stored. The response carries the full line breakdown, the ResumenFactura totals, the provenance behind every derived tariff, and the catalog version the answer depends on.",
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          /**
           * `quoteRequestSchema` is built in `invoices/quote-service`, which
           * imports plain `zod` and has no HTTP dependency, so it is named with
           * zod's own `.meta({ id })` rather than the `.openapi()` that
           * `@hono/zod-openapi` monkey-patches onto schemas at construction
           * time -- see the note in `routes/receivers.ts`.
           */
          schema: quoteRequestSchema.meta({ id: "QuoteRequest" }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "The priced sale.",
      content: { "application/json": { schema: quoteResponseSchema } },
    },
    400: {
      description:
        "The request payload is invalid, including `exoneration_authorization_malformed` -- a value that could not be an authorization number at all, so no lookup was attempted.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "The issuer is not available to this project.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    422: {
      description:
        "The sale cannot be priced: `cabys_unknown`, `cabys_withdrawn`, `tariff_ambiguous`, `tax_supplied_by_caller`, `regime_unsupported`, `expected_total_mismatch`, `exoneration_not_found`, `exoneration_expired`, `exoneration_cabys_not_covered` or `exoneration_unavailable`.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    503: {
      description: "No CAByS catalog version is effective on the quoted date.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

export interface QuoteRouteDependencies {
  quote(
    projectId: string,
    request: z.infer<typeof quoteRequestSchema>,
  ): Promise<QuoteResult>;
}

export function createQuoteRoutes(
  dependencies: QuoteRouteDependencies,
): OpenAPIHono<AuthEnvironment> {
  const routes = new OpenAPIHono<AuthEnvironment>();

  routes.openapi(
    quoteRoute,
    async (context) => {
      const body = context.req.valid("json");
      const project = context.get("project");
      try {
        const result = await dependencies.quote(project.id, body);
        return context.json(result, 200);
      } catch (error) {
        const refusal = refusalResponse(context, error);
        if (!refusal) {
          throw error;
        }
        return refusal as never;
      }
    },
    (result, context) => {
      if (result.success) {
        return;
      }
      return context.json(
        {
          error: "invalid_payload",
          message: "Request payload is invalid",
          issues: result.error.issues,
        },
        400,
      );
    },
  );

  /**
   * `saleLineSchema` refuses a caller-supplied tax field by THROWING a named
   * `CallerSuppliedTaxError` from inside its `z.preprocess`, so that a caller
   * migrating from the old contract is told what changed instead of being
   * handed zod's "unrecognized key". That throw happens inside the request
   * validator, before the handler above (or its 400 hook) ever runs, so this
   * is the only place it can be turned into the 422 the error contract
   * promises. Anything that is not a refusal is re-thrown and reaches the
   * gateway's own handler unchanged.
   */
  routes.onError((error, context) => {
    const response = refusalResponse(context, error);
    if (!response) {
      throw error;
    }
    return response;
  });

  return routes;
}
