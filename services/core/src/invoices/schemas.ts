import { z } from "@hono/zod-openapi";

import { receiverValidationResultSchema } from "../fiscal/v4.4/receiver";
import { codigoTarifaIvaSchema } from "../fiscal/v4.4/codes";
import { saleInvoiceSchema } from "./sale-schema";

/**
 * API-facing request/response schemas for the electronic-invoice lifecycle.
 * Kept in a dedicated module mirroring `issuers/schemas.ts` so the
 * OpenAPI/HTTP surface stays decoupled from the service and persistence layers.
 */

export const environmentSchema = z
  .enum(["sandbox", "production"])
  .openapi("Environment");

/**
 * Every lifecycle state an invoice can be observed in. `draft`/`finalized`/
 * `queued` are produced by this service; the remaining values are produced by
 * the fiscal worker state machine (`invoices/processor.ts`) and are reported
 * verbatim on the invoice-read endpoints.
 */
export const invoiceStatusSchema = z
  .enum([
    "draft",
    "finalized",
    "queued",
    "generated",
    "signed",
    "submitted",
    "processing",
    "accepted",
    "rejected",
    "retry_pending",
    "permanent_error",
  ])
  .openapi("InvoiceStatus");

export const invoiceDocumentTypeSchema = z
  .enum(["FE", "TE", "NC", "ND"])
  .openapi("InvoiceDocumentType");

/**
 * What may actually be ISSUED today: all four sale documents. `fiscal/v4.4/xml-generator.ts` renders each against its own
 * root and namespace, and `xml-validator.ts` validates it against its own
 * vendored XSD before signing.
 *
 * It stays a separate enum from `invoiceDocumentTypeSchema` above even though
 * the two currently list the same values, because they answer different
 * questions: that one is "what can be read back", this one is "what can be
 * created". The repository vendors XSDs it does not generate
 * (`FacturaElectronicaCompra`, `FacturaElectronicaExportacion`,
 * `ReciboElectronicoPago`), so the two will diverge again the moment one of
 * those becomes storable before it becomes issuable — and collapsing them now
 * would make that a silent mis-render rather than a refusal at the door.
 */
export const issuableDocumentTypeSchema = z
  .enum(["FE", "TE", "NC", "ND"])
  .openapi("IssuableDocumentType", {
    description:
      "Document type to issue. FE (Factura Electronica), TE (Tiquete Electronico -- its schema declares no codigoActividadReceptor and no line transactionType, so either is refused), NC (Nota de Credito) and ND (Nota de Debito). Both notes require at least one informacionReferencia entry whose numero is the 50-character clave of the document being corrected.",
  });

/**
 * The create-invoice request. `invoice` carries the sale-shaped document
 * contract (`invoices/sale-schema.ts`); the routing metadata (`issuerId`,
 * `branchCode`, `terminalCode`, `documentType`) selects the numbering
 * sequence, which is not expressible in the fiscal body itself.
 *
 * `invoice` no longer carries `clave`, `numeroConsecutivo` or `fechaEmision`:
 * the server has always been the sole authority on all three and has always
 * overwritten whatever a caller sent, so the sale-shaped contract simply stops
 * asking for them. The authoritative values are returned on the finalized
 * invoice.
 */
export const createInvoiceSchema = z
  .strictObject({
    issuerId: z.uuid().openapi({
      description: "Issuer profile that owns this invoice.",
      example: "22222222-2222-4222-8222-222222222222",
    }),
    environment: environmentSchema.optional().openapi({
      description:
        "Optional environment assertion. When present it must equal the project's fixed environment; a mismatch is rejected.",
    }),
    branchCode: z.string().regex(/^\d{1,3}$/).openapi({
      description: "Numbering branch (sucursal) code, 1-3 digits.",
      example: "001",
    }),
    terminalCode: z.string().regex(/^\d{1,5}$/).openapi({
      description: "Numbering terminal (punto de venta) code, 1-5 digits.",
      example: "00001",
    }),
    documentType: issuableDocumentTypeSchema.default("FE"),
    finalize: z.boolean().default(false).openapi({
      description:
        "When true, the invoice is created, numbered, frozen, and enqueued in one call. When false (default) a mutable draft is created.",
    }),
    /**
     * `saleInvoiceSchema` is built in `invoices/sale-schema.ts`, which imports
     * plain `zod` and has no HTTP dependency, so it is named with zod's own
     * `.meta({ id })` rather than the `.openapi()` that `@hono/zod-openapi`
     * monkey-patches onto schemas at construction time -- see the note in
     * `routes/receivers.ts`.
     */
    invoice: saleInvoiceSchema.meta({ id: "SaleInvoice" }),
  })
  .openapi("CreateInvoiceRequest");

export const invoiceRepresentationSchema = z
  .object({
    status: z
      .enum([
        "awaiting_acceptance",
        "pending",
        "ready",
        "failed",
        "not_enabled",
        "not_applicable",
      ])
      .openapi({
        description:
          "`awaiting_acceptance`: Hacienda has not accepted the document yet. " +
          "`pending`: accepted, the PDF is being drawn; " +
          "`invoice.representation_ready` fires when it is stored. " +
          "`ready`: stored, its link is in `artifacts`. " +
          "`failed`: the render was given up on; the XML artifacts are unaffected. " +
          "`not_enabled`: the account did not include PDFs when the document was accepted. " +
          "`not_applicable`: rejected or permanently failed, so there is no valid document to represent.",
      }),
    code: z.literal("representation_not_enabled").optional().openapi({
      description:
        "Stable code to translate for a person. Present only with `not_enabled`.",
    }),
    message: z.string().optional().openapi({
      description: "English, for a developer. Never shown to a person.",
    }),
  })
  .openapi("InvoiceRepresentation");

export const invoiceArtifactLinkSchema = z
  .object({
    type: z.enum([
      "generated_xml",
      "signed_xml",
      "hacienda_response_xml",
      "representation_pdf",
    ]),
    url: z.string().openapi({
      description:
        "Path of the download route, relative to the API host. Fetch it with " +
        "the same API key as any other read.",
      example:
        "/core/v1/invoices/5a60ffbb-b48f-4912-9f0f-291ecf4f9315/artifacts/representation_pdf",
    }),
    sha256: z.string().openapi({
      description: "SHA-256 recorded when the artifact was written; the download's `ETag`.",
    }),
    contentType: z.string(),
  })
  .openapi("InvoiceArtifactLink");

/**
 * The document's ResumenFactura, exactly as it was computed and frozen at
 * finalization: the totals Hacienda received in the signed XML, not a
 * recomputation. Money is a decimal string in the document's own currency;
 * `exchangeRate` is the TipoCambio the document declared (1 for CRC), which
 * is what converts it to colones for a tax return.
 */
export const invoiceSummarySchema = z
  .object({
    currency: z.string(),
    exchangeRate: z.string(),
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
    totalImpuesto: z.string(),
    totalImpAsumEmisorFabrica: z.string(),
    totalIVADevuelto: z.string(),
    totalOtrosCargos: z.string(),
    totalComprobante: z.string(),
    taxBreakdown: z
      .array(
        z.object({
          codigo: z.string(),
          codigoTarifaIVA: z.string().nullable(),
          totalMontoImpuesto: z.string(),
        }),
      )
      .openapi({ description: "TotalDesgloseImpuesto: tax per code and IVA rate." }),
  })
  .openapi("InvoiceSummary");

export const invoiceResponseSchema = z
  .object({
    id: z.uuid(),
    status: invoiceStatusSchema,
    /** Present on every response, per the contract. */
    environment: environmentSchema,
    documentType: invoiceDocumentTypeSchema,
    issuerId: z.uuid(),
    branchCode: z.string(),
    terminalCode: z.string(),
    idempotencyKey: z.string().nullable(),
    clave: z.string().nullable(),
    numeroConsecutivo: z.string().nullable(),
    totalComprobante: z.string().nullable(),
    currency: z.string().nullable(),
    /**
     * The CAByS catalog version whose rates produced this invoice's tax.
     *
     * Returned because "the server decides" owes the caller transparency about
     * WHICH catalog decided: an integrator asking why the tax on the same sale
     * moved between March and April can answer it from two invoice reads,
     * without a snapshot dump. Null on a draft (tax is derived at
     * finalization, not before) and on invoices issued before derivation
     * existed.
     */
    cabysCatalogVersionId: z.uuid().nullable().openapi({
      description:
        "The CAByS catalog version every line's tax was derived against, pinned at finalization. Null on a draft, and on invoices issued before server-side tax derivation existed.",
    }),
    receiverValidation: receiverValidationResultSchema.nullable(),
    warnings: z
      .array(
        z.object({
          code: z.string(),
          message: z.string(),
          scope: z.string().optional(),
        }),
      )
      .optional(),
    createdAt: z.string(),
    finalizedAt: z.string().nullable(),
    emissionDate: z.string().nullable().optional().openapi({
      description:
        "FechaEmision, the date Hacienda files the document under. Null on a draft.",
    }),
    summary: invoiceSummarySchema.nullable().optional().openapi({
      description:
        "The frozen ResumenFactura totals. Null on a draft and on invoices issued before server-side calculation existed.",
    }),
    representation: invoiceRepresentationSchema.optional().openapi({
      description:
        "The printable PDF's state. Returned by `GET /invoices/{id}`.",
    }),
    artifacts: z.array(invoiceArtifactLinkSchema).optional().openapi({
      description:
        "Every artifact stored so far, as download links in fiscal-lifecycle " +
        "order: the signed XML, Hacienda's response and the PDF are what a " +
        "buyer is owed. Returned by `GET /invoices/{id}`.",
    }),
  })
  .openapi("InvoiceResponse");

export const taxProvenanceSchema = z
  .strictObject({
    scope: z.string(),
    cabys: z.string(),
    catalogVersion: z.string(),
    catalogRate: z.string(),
    rule: z.string().openapi({
      description:
        "Identifier of the mapping rule that produced this line's tariff, e.g. R-RATE-13.",
      example: "R-RATE-13",
    }),
    confidence: z.enum(["confirmed", "provisional"]).openapi({
      description:
        "How well the rule is grounded in an authoritative source. A `provisional` rule resolves normally but stays findable by rule id for later audit.",
    }),
    codigoTarifaIVA: codigoTarifaIvaSchema,
    overrides: z.array(
      z.strictObject({ rule: z.string(), detail: z.string() }),
    ).openapi({
      description:
        "Context rules that fired and changed what the rate table alone would give (issuer regime, factory-collected IVA).",
    }),
  })
  .openapi("TaxProvenance");

export const invoiceProvenanceResponseSchema = z
  .object({
    cabysCatalogVersionId: z.uuid().nullable().openapi({
      description:
        "The catalog version every entry below resolved against; null on invoices issued before derivation existed.",
    }),
    provenance: z.array(taxProvenanceSchema),
  })
  .openapi("InvoiceProvenanceResponse");

export const invoiceEventResponseSchema = z
  .object({
    id: z.uuid(),
    type: z.string(),
    fromStatus: invoiceStatusSchema.nullable(),
    toStatus: invoiceStatusSchema.nullable(),
    detail: z.unknown().nullable(),
    createdAt: z.string(),
  })
  .openapi("InvoiceEventResponse");

export const invoiceEventsResponseSchema = z
  .object({
    environment: environmentSchema,
    invoiceId: z.uuid(),
    events: z.array(invoiceEventResponseSchema),
  })
  .openapi("InvoiceEventsResponse");

export type CreateInvoiceRequest = z.infer<typeof createInvoiceSchema>;
export type InvoiceResponse = z.infer<typeof invoiceResponseSchema>;
export type InvoiceEventResponse = z.infer<typeof invoiceEventResponseSchema>;
export type InvoiceEventsResponse = z.infer<typeof invoiceEventsResponseSchema>;
