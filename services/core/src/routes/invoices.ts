import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { TaxProvenance } from "../fiscal/v4.4/tax/types";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import { CallerSuppliedTaxError } from "../fiscal/v4.4/invoice-schema";
import type { AuthEnvironment } from "../middleware/auth";
import {
  createInvoiceSchema,
  invoiceEventsResponseSchema,
  invoiceResponseSchema,
  invoiceProvenanceResponseSchema,
  type InvoiceResponse,
} from "../invoices/schemas";
import {
  INVOICE_ARTIFACT_TYPES,
  artifactContentType,
  artifactExtension,
  type InvoiceArtifactType,
} from "../invoices/artifacts";
import {
  InvoiceServiceError,
  type CreateInvoiceCommand,
  type InvoiceArtifactLink,
  type InvoiceOperationResult,
  type InvoiceRepresentation,
  type InvoiceServiceErrorCode,
  type StoredInvoice,
  type StoredInvoiceArtifact,
  type StoredInvoiceEvent,
} from "../invoices/service";
import { apiErrorSchema, idempotencyKeySchema, validationApiErrorSchema } from "../types";

export interface InvoiceRouteDependencies {
  getArtifact(
    projectId: string,
    invoiceId: string,
    artifactType: InvoiceArtifactType,
  ): Promise<StoredInvoiceArtifact>;
  createInvoice(
    projectId: string,
    command: CreateInvoiceCommand,
    idempotencyKey: string | null,
  ): Promise<InvoiceOperationResult>;
  finalizeInvoice(
    projectId: string,
    invoiceId: string,
  ): Promise<InvoiceOperationResult>;
  getInvoice(
    projectId: string,
    invoiceId: string,
  ): Promise<StoredInvoice | null>;
  getInvoiceDeliverables(
    projectId: string,
    invoice: Pick<StoredInvoice, "id" | "status">,
  ): Promise<{
    representation: InvoiceRepresentation;
    artifacts: InvoiceArtifactLink[];
  } | null>;
  getInvoiceProvenance(
    projectId: string,
    invoiceId: string,
  ): Promise<{
    cabysCatalogVersionId: string | null;
    provenance: TaxProvenance[];
  } | null>;
  listEvents(
    projectId: string,
    invoiceId: string,
  ): Promise<StoredInvoiceEvent[] | null>;
  retryInvoice(projectId: string, invoiceId: string): Promise<StoredInvoice>;
}

const ERROR_STATUS: Record<
  InvoiceServiceErrorCode,
  400 | 403 | 404 | 409 | 422 | 429 | 503
> = {
  issuer_not_found: 404,
  /*
   * 429, not 402 or 403. The request is well formed and the caller is
   * entitled to make it -- they have simply made it more times this month
   * than their allowance permits, and the same request succeeds next month.
   * That is what "too many requests" means, and it is the status every HTTP
   * client already knows to back off from rather than to treat as a bug in
   * its own payload.
   */
  document_limit_reached: 429,
  unsupported_document_type: 422,
  informacion_referencia_required: 422,
  unsupported_field_for_document_type: 422,
  receptor_required: 422,
  invoice_not_found: 404,
  artifact_not_found: 404,
  /*
   * 403, not 404: the document exists and is accepted, and no amount of
   * waiting produces this file. A 404 would read as "not yet" and invite a
   * poll that never ends.
   */
  representation_not_enabled: 403,
  environment_mismatch: 422,
  receiver_invalid: 422,
  receiver_unconfirmed: 422,
  expected_total_mismatch: 422,
  sequence_not_found: 409,
  consecutive_overflow: 409,
  invalid_identification: 422,
  idempotency_conflict: 409,
  invalid_transition: 409,
  queue_unavailable: 503,
  // --- tax derivation ----------------------------------------------------
  // 422 throughout, matching the design spec's error contract and the quote
  // endpoint: a well-formed request the tax rules refuse. Two exceptions,
  // both deliberate and both about keeping 422's meaning clean.
  cabys_unknown: 422,
  tariff_ambiguous: 422,
  tax_supplied_by_caller: 422,
  regime_unsupported: 422,
  exoneration_not_found: 422,
  exoneration_expired: 422,
  exoneration_cabys_not_covered: 422,
  exoneration_unavailable: 422,
  /**
   * The draft is well-formed for the contract it was written against; what it
   * cannot be is issued, and no edit to this request would change that. Still
   * 422 rather than 409, because the obstacle is what the stored document
   * says, not which state it is in.
   */
  draft_predates_derivation: 422,
  /**
   * A value that could not be an authorization number at all is a malformed
   * body field like any other, and no request to Hacienda was made.
   */
  exoneration_authorization_malformed: 400,
  /**
   * No catalog version covers the emission date. The caller did nothing
   * wrong and retrying is the right response, exactly as `routes/catalogs.ts`
   * and the quote endpoint already treat it.
   */
  catalog_unavailable: 503,
};

function jsonError<Status extends ContentfulStatusCode>(
  context: Context,
  error: string,
  message: string,
  status: Status,
  issues?: unknown[],
) {
  return context.json(
    issues !== undefined ? { error, message, issues } : { error, message },
    status,
  );
}

function handleServiceError(context: Context, error: unknown) {
  if (!(error instanceof InvoiceServiceError)) {
    throw error;
  }
  return jsonError(
    context,
    error.code,
    error.message,
    ERROR_STATUS[error.code],
  ) as never;
}

function invoiceResponse(
  invoice: StoredInvoice,
  warnings?: InvoiceResponse["warnings"],
): InvoiceResponse {
  return {
    id: invoice.id,
    status: invoice.status,
    environment: invoice.environment,
    documentType: invoice.documentType,
    issuerId: invoice.issuerId,
    branchCode: invoice.branchCode,
    terminalCode: invoice.terminalCode,
    idempotencyKey: invoice.idempotencyKey,
    clave: invoice.clave,
    numeroConsecutivo: invoice.numeroConsecutivo,
    totalComprobante: invoice.totalComprobante,
    currency: invoice.currency,
    cabysCatalogVersionId: invoice.cabysCatalogVersionId,
    receiverValidation: invoice.receiverValidation,
    ...(warnings && warnings.length > 0 ? { warnings } : {}),
    createdAt: invoice.createdAt.toISOString(),
    finalizedAt: invoice.finalizedAt ? invoice.finalizedAt.toISOString() : null,
    emissionDate: invoice.emissionDate
      ? invoice.emissionDate.toISOString()
      : null,
    summary: summaryOf(invoice.calculated),
  };
}

/** The frozen ResumenFactura, renamed only where it nests. */
function summaryOf(
  calculated: StoredInvoice["calculated"],
): InvoiceResponse["summary"] {
  if (!calculated) return null;
  const { resumen } = calculated;
  return {
    currency: resumen.codigoTipoMoneda.codigoMoneda,
    exchangeRate: resumen.codigoTipoMoneda.tipoCambio,
    totalServGravados: resumen.totalServGravados,
    totalServExentos: resumen.totalServExentos,
    totalServExonerado: resumen.totalServExonerado,
    totalServNoSujeto: resumen.totalServNoSujeto,
    totalMercanciasGravadas: resumen.totalMercanciasGravadas,
    totalMercanciasExentas: resumen.totalMercanciasExentas,
    totalMercExonerada: resumen.totalMercExonerada,
    totalMercNoSujeta: resumen.totalMercNoSujeta,
    totalGravado: resumen.totalGravado,
    totalExento: resumen.totalExento,
    totalExonerado: resumen.totalExonerado,
    totalNoSujeto: resumen.totalNoSujeto,
    totalVenta: resumen.totalVenta,
    totalDescuentos: resumen.totalDescuentos,
    totalVentaNeta: resumen.totalVentaNeta,
    totalImpuesto: resumen.totalImpuesto,
    totalImpAsumEmisorFabrica: resumen.totalImpAsumEmisorFabrica,
    totalIVADevuelto: resumen.totalIVADevuelto,
    totalOtrosCargos: resumen.totalOtrosCargos,
    totalComprobante: resumen.totalComprobante,
    taxBreakdown: resumen.totalDesgloseImpuesto.map((entry) => ({
      codigo: entry.codigo,
      codigoTarifaIVA: entry.codigoTarifaIVA ?? null,
      totalMontoImpuesto: entry.totalMontoImpuesto,
    })),
  };
}

/** `<clave>-<artifact>.<ext>`, falling back to the invoice id before numbering. */
function artifactFilename(artifact: StoredInvoiceArtifact): string {
  const extension = artifactExtension(
    artifact.artifactType as InvoiceArtifactType,
  );
  return `${artifact.clave ?? artifact.invoiceId}-${artifact.artifactType}.${extension}`;
}

const idParamSchema = z.object({
  id: z.uuid().openapi({
    param: { name: "id", in: "path" },
    description: "UUID of the electronic invoice.",
    example: "5a60ffbb-b48f-4912-9f0f-291ecf4f9315",
  }),
});

const createInvoiceRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["Invoices"],
  summary: "Create an electronic invoice (draft or create-and-finalize)",
  description:
    "The caller describes a SALE; Timbre decides its tax. Each line carries only " +
    "what the server cannot know (`cabys`, `quantity`, `unitPrice`, unit of " +
    "measure, discounts, commercial codes), and the CAByS catalog in force at the " +
    "emission date, the issuer's tax regime and any buyer exoneration produce the " +
    "`Impuesto` block, the goods-vs-services split and every monetary total. " +
    "Supplying a tax or derived monetary field is refused with " +
    "`tax_supplied_by_caller` -- there is no override. `POST /core/v1/quotes` " +
    "runs the identical derivation with no fiscal side effects, which is the way " +
    "to see the tax before committing to a fiscal number.",
  security: [{ BearerAuth: [] }],
  request: {
    headers: z.object({
      "Idempotency-Key": idempotencyKeySchema.optional().openapi({
        param: { name: "Idempotency-Key", in: "header", required: false },
        description:
          "Optional UUID making invoice creation idempotent within the project.",
      }),
    }),
    body: {
      required: true,
      content: { "application/json": { schema: createInvoiceSchema } },
    },
  },
  responses: {
    200: {
      description: "An idempotent replay returned the existing invoice.",
      content: { "application/json": { schema: invoiceResponseSchema } },
    },
    201: {
      description: "The invoice (draft or finalized) was created.",
      content: { "application/json": { schema: invoiceResponseSchema } },
    },
    400: {
      description:
        "The request payload or idempotency key is invalid, including " +
        "`exoneration_authorization_malformed` -- a value that could not be an " +
        "authorization number at all, so no lookup was attempted.",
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
    409: {
      description: "Idempotency conflict, numbering conflict, or exhausted sequence.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    422: {
      description:
        "The invoice is refused, and no consecutive was consumed: a compliance " +
        "rule (environment, receiver, `expected_total_mismatch`) or a tax rule " +
        "-- `cabys_unknown`, `cabys_withdrawn`, `tariff_ambiguous`, " +
        "`tax_supplied_by_caller`, `regime_unsupported`, `exoneration_not_found`, " +
        "`exoneration_expired`, `exoneration_cabys_not_covered`, " +
        "`exoneration_unavailable`.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    503: {
      description:
        "`catalog_unavailable`: no CAByS catalog version is effective on the " +
        "emission date, so no tax can be derived. Nothing was written.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const finalizeInvoiceRoute = createRoute({
  method: "post",
  path: "/{id}/finalize",
  tags: ["Invoices"],
  summary: "Finalize a draft invoice (number, freeze, enqueue)",
  security: [{ BearerAuth: [] }],
  request: { params: idParamSchema },
  responses: {
    200: {
      description: "The draft was finalized and enqueued.",
      content: { "application/json": { schema: invoiceResponseSchema } },
    },
    400: {
      description: "The invoice id path parameter is invalid.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "The invoice does not exist for this project.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    409: {
      description: "The invoice is not a draft, or a numbering conflict occurred.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    422: {
      description:
        "Finalization is refused, and no consecutive was consumed: a compliance " +
        "rule, a tax rule (the same codes the create endpoint lists), or " +
        "`draft_predates_derivation` -- a draft written before Timbre derived tax " +
        "server-side, whose tax cannot be re-derived from what it recorded.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    503: {
      description:
        "`catalog_unavailable`: no CAByS catalog version is effective on the " +
        "emission date. The draft is untouched and can be finalized later.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const getInvoiceRoute = createRoute({
  method: "get",
  path: "/{id}",
  tags: ["Invoices"],
  summary: "Retrieve an electronic invoice",
  security: [{ BearerAuth: [] }],
  request: { params: idParamSchema },
  responses: {
    200: {
      description: "The requested invoice.",
      content: { "application/json": { schema: invoiceResponseSchema } },
    },
    400: {
      description: "The invoice id path parameter is invalid.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "The invoice does not exist for this project.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const provenanceRoute = createRoute({
  method: "get",
  path: "/{id}/provenance",
  tags: ["Invoices"],
  summary: "Read the frozen tax provenance of an invoice",
  description:
    "Why every line was taxed the way it was -- rule, confidence and catalog version per line, exactly as derivation recorded them at finalization. The catalog moves; this snapshot does not, which is what makes it useful for auditing a PAST invoice. Null catalog version on invoices issued before derivation existed.",
  security: [{ BearerAuth: [] }],
  request: { params: idParamSchema },
  responses: {
    200: {
      description: "The invoice's frozen derivation record.",
      content: {
        "application/json": { schema: invoiceProvenanceResponseSchema },
      },
    },
    400: {
      description: "The invoice id path parameter is invalid.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "The invoice does not exist for this project.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const listEventsRoute = createRoute({
  method: "get",
  path: "/{id}/events",
  tags: ["Invoices"],
  summary: "List an invoice's append-only lifecycle events",
  security: [{ BearerAuth: [] }],
  request: { params: idParamSchema },
  responses: {
    200: {
      description: "The invoice's lifecycle events.",
      content: { "application/json": { schema: invoiceEventsResponseSchema } },
    },
    400: {
      description: "The invoice id path parameter is invalid.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "The invoice does not exist for this project.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const retryInvoiceRoute = createRoute({
  method: "post",
  path: "/{id}/retry",
  tags: ["Invoices"],
  summary: "Re-enqueue a finalized invoice that is not yet queued",
  security: [{ BearerAuth: [] }],
  request: { params: idParamSchema },
  responses: {
    200: {
      description: "The invoice was (re-)enqueued.",
      content: { "application/json": { schema: invoiceResponseSchema } },
    },
    400: {
      description: "The invoice id path parameter is invalid.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "The invoice does not exist for this project.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    409: {
      description: "The invoice is not in a retryable state.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    503: {
      description: "The invoice is finalized but could not be enqueued.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const artifactParamSchema = idParamSchema.extend({
  artifactType: z.enum(INVOICE_ARTIFACT_TYPES).openapi({
    param: { name: "artifactType", in: "path" },
    description:
      "Which fiscal artifact to download: the generated (unsigned) FE XML, " +
      "the XAdES-signed XML that was submitted, Hacienda's own signed " +
      "response, or the printable PDF representation of an accepted document.",
    example: "signed_xml",
  }),
});

const downloadArtifactRoute = createRoute({
  method: "get",
  path: "/{id}/artifacts/{artifactType}",
  tags: ["Invoices"],
  summary: "Download a stored fiscal artifact",
  description:
    "Returns the artifact's exact stored bytes. `ETag` carries the SHA-256 " +
    "recorded when the artifact was written, so a caller can verify it received " +
    "the same document Timbre signed and submitted. Every download appends an " +
    "`artifact_downloaded` event to the invoice's audit log.",
  security: [{ BearerAuth: [] }],
  request: { params: artifactParamSchema },
  responses: {
    200: {
      description:
        "The artifact's exact stored bytes. XML for the three fiscal " +
        "documents, PDF for the representation.",
      content: {
        "application/xml": { schema: z.string() },
        "application/pdf": { schema: z.string() },
      },
    },
    400: {
      description: "The invoice id or artifact type path parameter is invalid.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    403: {
      description:
        "`representation_not_enabled`: the PDF was requested and the account " +
        "did not include PDFs when the document was accepted. Waiting will " +
        "not produce it.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description:
        "The invoice does not exist for this project, or has not produced that artifact yet.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

function invalidRequestHook(
  result:
    | { success: true }
    | { success: false; target: string; error: { issues: unknown[] } },
  context: Context,
) {
  if (result.success) {
    return;
  }
  if (result.target === "header") {
    return jsonError(
      context,
      "invalid_idempotency_key",
      "Idempotency-Key must be a UUID",
      400,
    );
  }
  if (result.target === "param") {
    return jsonError(
      context,
      "invalid_path_parameter",
      "Path parameter is invalid",
      400,
    );
  }
  return jsonError(
    context,
    "invalid_payload",
    "Request payload is invalid",
    400,
    result.error.issues,
  );
}

export function createInvoiceRoutes(
  dependencies: InvoiceRouteDependencies,
): OpenAPIHono<AuthEnvironment> {
  const routes = new OpenAPIHono<AuthEnvironment>();

  routes.openapi(
    createInvoiceRoute,
    async (context) => {
      const body = context.req.valid("json");
      const headers = context.req.valid("header");
      const idempotencyKey = headers["Idempotency-Key"] ?? null;
      const project = context.get("project");

      const command: CreateInvoiceCommand = {
        issuerId: body.issuerId,
        environment: body.environment,
        branchCode: body.branchCode,
        terminalCode: body.terminalCode,
        documentType: body.documentType,
        finalize: body.finalize,
        invoice: body.invoice,
      };

      try {
        const result = await dependencies.createInvoice(
          project.id,
          command,
          idempotencyKey,
        );
        return context.json(
          invoiceResponse(result.invoice, result.warnings),
          result.replay ? 200 : 201,
        );
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  routes.openapi(
    finalizeInvoiceRoute,
    async (context) => {
      const { id } = context.req.valid("param");
      const project = context.get("project");
      try {
        const result = await dependencies.finalizeInvoice(project.id, id);
        return context.json(
          invoiceResponse(result.invoice, result.warnings),
          200,
        );
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  routes.openapi(
    getInvoiceRoute,
    async (context) => {
      const { id } = context.req.valid("param");
      const project = context.get("project");
      const invoice = await dependencies.getInvoice(project.id, id);
      if (!invoice) {
        return jsonError(
          context,
          "invoice_not_found",
          "Invoice does not exist for this project",
          404,
        );
      }
      const deliverables = await dependencies.getInvoiceDeliverables(
        project.id,
        invoice,
      );
      return context.json(
        {
          ...invoiceResponse(invoice),
          ...(deliverables ?? {}),
        },
        200,
      );
    },
    invalidRequestHook,
  );

  routes.openapi(
    provenanceRoute,
    async (context) => {
      const { id } = context.req.valid("param");
      const project = context.get("project");
      const provenance = await dependencies.getInvoiceProvenance(
        project.id,
        id,
      );
      if (!provenance) {
        return jsonError(
          context,
          "invoice_not_found",
          "Invoice does not exist for this project",
          404,
        );
      }
      return context.json(
        {
          cabysCatalogVersionId: provenance.cabysCatalogVersionId,
          provenance: provenance.provenance,
        },
        200,
      );
    },
    invalidRequestHook,
  );

  routes.openapi(
    listEventsRoute,
    async (context) => {
      const { id } = context.req.valid("param");
      const project = context.get("project");
      // Fetch the invoice first so the response can carry its environment
      // (the authenticated project context does not hold the environment) and
      // to scope the 404 to this project.
      const invoice = await dependencies.getInvoice(project.id, id);
      if (!invoice) {
        return jsonError(
          context,
          "invoice_not_found",
          "Invoice does not exist for this project",
          404,
        );
      }
      const events = (await dependencies.listEvents(project.id, id)) ?? [];
      return context.json(
        {
          environment: invoice.environment,
          invoiceId: id,
          events: events.map((event) => ({
            id: event.id,
            type: event.type,
            fromStatus: event.fromStatus,
            toStatus: event.toStatus,
            detail: event.detail ?? null,
            createdAt: event.createdAt.toISOString(),
          })),
        },
        200,
      );
    },
    invalidRequestHook,
  );

  routes.openapi(
    downloadArtifactRoute,
    async (context) => {
      const { id, artifactType } = context.req.valid("param");
      const project = context.get("project");
      try {
        const artifact = await dependencies.getArtifact(
          project.id,
          id,
          artifactType,
        );
        // The stored bytes are returned verbatim: for `signed_xml` any
        // re-serialization would break the XAdES signature over them.
        return context.body(artifact.content as unknown as ArrayBuffer, 200, {
          "Content-Type": artifactContentType(
            artifact.artifactType as InvoiceArtifactType,
          ),
          "Content-Disposition": `attachment; filename="${artifactFilename(artifact)}"`,
          ETag: `"${artifact.sha256}"`,
        }) as never;
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  routes.openapi(
    retryInvoiceRoute,
    async (context) => {
      const { id } = context.req.valid("param");
      const project = context.get("project");
      try {
        const invoice = await dependencies.retryInvoice(project.id, id);
        return context.json(invoiceResponse(invoice), 200);
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  /**
   * `saleLineSchema` refuses a caller-supplied tax field by THROWING a named
   * `CallerSuppliedTaxError` from inside its `z.preprocess`, so that a caller
   * migrating from the pre-derivation contract is told what changed instead of
   * being handed zod's "unrecognized key". zod propagates that throw straight
   * out of `safeParse`, and Hono's `compose` catches it at the innermost
   * dispatch frame -- so neither the handler's own `try/catch` nor
   * `invalidRequestHook` above ever sees it, and a wrapping middleware does
   * not help either. This handler is the only place it can become the 422 the
   * error contract promises; without it, the single migration-facing error of
   * tax derivation would surface as the gateway's generic 503 on the
   * endpoint that matters most. `app.route()` preserves a sub-app's error
   * handler by wrapping each handler, so mounting does not lose it.
   *
   * Anything that is not this refusal keeps travelling and reaches the
   * gateway's own handler unchanged: an unexpected failure must never be
   * dressed up as a caller mistake.
   */
  routes.onError((error, context) => {
    if (!(error instanceof CallerSuppliedTaxError)) {
      throw error;
    }
    return jsonError(
      context,
      error.code,
      error.message,
      ERROR_STATUS[error.code],
    );
  });

  return routes;
}
