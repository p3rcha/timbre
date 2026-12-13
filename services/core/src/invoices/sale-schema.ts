import { z } from "zod";

import {
  CONDICION_VENTA_CREDIT_CODES,
  condicionVentaSchema,
  monedaSchema,
} from "../fiscal/v4.4/codes";
import {
  emisorSchema,
  informacionReferenciaSchema,
  medioPagoSchema,
  moneySchema,
  otrosCargosSchema,
  otrosSchema,
  receptorSchema,
  saleLinesSchema,
} from "../fiscal/v4.4/invoice-schema";

/**
 * What a caller submits to have an electronic invoice issued.
 *
 * This REPLACES `electronicInvoiceV44InputSchema` as the caller's contract.
 * Keeping both was rejected in the design spec as incoherent: the old contract
 * requires the caller to supply `baseImponible` and `impuestoNeto`, which is
 * exactly what server authority contradicts. `electronicInvoiceV44InputSchema`
 * survives unchanged as the shape `calculateInvoice()` and the XML generator
 * consume -- the invoice service ASSEMBLES one from this envelope plus the
 * derivation result -- it is simply no longer what a caller writes.
 *
 * Three fields the old contract required are absent here, deliberately:
 * `clave`, `numeroConsecutivo` and `fechaEmision`. The server has always been
 * the sole authority on all three and has always overwritten whatever the
 * caller sent, so requiring a caller to fabricate a 50-character clave that is
 * discarded milliseconds later was a footgun the old contract only carried
 * because it mirrored the XSD field-for-field. This one does not.
 *
 * Field naming follows the seam the quote envelope already established (see
 * `quote-service.ts`): what Timbre derives or interprets is English and of
 * Timbre's own design (`lines`, `currency`, `exoneration`, `otherCharges`,
 * `expectedTotal`), while blocks passed VERBATIM into the XSD keep their
 * Hacienda names (`emisor`, `receptor`, `condicionVenta`,
 * `informacionReferencia`, `otros`), because their contents are Hacienda's
 * vocabulary and translating the keys alone would only obscure that.
 */

// ---------------------------------------------------------------------------
// The request contract
// ---------------------------------------------------------------------------

export const saleInvoiceSchema = z
  .strictObject({
    proveedorSistemas: z.string().max(20),
    codigoActividadEmisor: z.string().length(6),
    codigoActividadReceptor: z.string().length(6).optional(),
    emisor: emisorSchema,
    /**
     * Required for an FE and optional for TE/NC/ND, exactly as each type's
     * XSD has it. Omitting it on a type that requires one is refused with
     * `receptor_required` before a consecutive is consumed; omitting it on a
     * tiquete is the normal case -- a walk-in customer who gives no cedula.
     */
    receptor: receptorSchema.optional(),
    condicionVenta: condicionVentaSchema,
    condicionVentaOtros: z.string().min(5).max(100).optional(),
    plazoCredito: z.number().int().min(0).max(99_999).optional(),
    /**
     * The BUYER's exoneration authorization. It belongs to the document, not
     * to a line: it is resolved ONCE at finalization and then applied per line
     * by CAByS coverage. Placed at the top level for the same reason the quote
     * envelope places it there -- it is a property of the buyer and the
     * document's date, not of any single line.
     *
     * `3..40` characters is the XSD's own bound on `Exoneracion/NumeroDocumento`
     * and the whole of what Hacienda has published about the field. No tighter
     * pattern: a guessed shape was shipped and reverted during development,
     * and a local refusal would deny an exonerated buyer before Hacienda ever
     * got to answer. See `docs/fiscal/hacienda-public-apis.md` §3.
     */
    exoneration: z
      .strictObject({ authorizationNumber: z.string().min(3).max(40) })
      .optional(),
    /**
     * The sale itself. Every tax and monetary field of the resulting
     * `LineaDetalle` is derived from the pinned CAByS catalog, the issuer's
     * regime and any exoneration -- supplying one is refused with
     * `tax_supplied_by_caller`, never reconciled.
     */
    lines: saleLinesSchema,
    /**
     * Charges owed to a third party (freight, service charge, ...). Passed to
     * the calculator verbatim in its XSD shape: unlike a sale line, Timbre
     * derives nothing about them, so there is nothing to translate.
     */
    otherCharges: z.array(otrosCargosSchema).max(15).optional(),
    /**
     * The invoice currency and its exchange rate to colones. Both are echoed
     * back verbatim: no amount is ever converted, so this cannot move a total.
     * The rate is required alongside the code because Timbre holds no rate
     * table and will not guess one. Defaults to CRC at par.
     */
    currency: z
      .strictObject({ code: monedaSchema, exchangeRate: moneySchema })
      .optional(),
    /**
     * How the invoice is paid. Inert to every derived amount -- it echoes into
     * the ResumenFactura and the XML unchanged -- but it is a real fiscal
     * field, so unlike the quote envelope this one carries it.
     */
    paymentMethods: z.array(medioPagoSchema).max(4).optional(),
    /** `TotalIVADevuelto`: IVA returned to the buyer, subtracted from the total. */
    ivaReturned: moneySchema.optional(),
    informacionReferencia: z.array(informacionReferenciaSchema).max(10).optional(),
    otros: otrosSchema.optional(),
    /**
     * The total the caller expects. Never an override -- issuance is refused
     * when it disagrees, which is what makes it the caller's cross-check during
     * the migration to server-derived tax.
     */
    expectedTotal: moneySchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.condicionVenta === "99" && value.condicionVentaOtros === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["condicionVentaOtros"],
        message: "condicionVentaOtros is required when condicionVenta is 99",
      });
    }
    if (
      (CONDICION_VENTA_CREDIT_CODES as readonly string[]).includes(
        value.condicionVenta,
      ) &&
      value.plazoCredito === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["plazoCredito"],
        message: "plazoCredito is required for credit sales (condicionVenta 02, 08, 10)",
      });
    }
    // Mirrors `resumenFacturaSchema`'s rule (matrix FE44-V-168), which cannot
    // be inherited here because this envelope has no ResumenFactura for it to
    // hang off: with more than one payment method, each must state its amount.
    if (value.paymentMethods && value.paymentMethods.length > 1) {
      value.paymentMethods.forEach((medio, index) => {
        if (medio.totalMedioPago === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["paymentMethods", index, "totalMedioPago"],
            message:
              "totalMedioPago is required for each payment when more than one payment method is used",
          });
        }
      });
    }
  });

/** The document a Timbre API caller submits for issuance. */
export type SaleInvoiceInput = z.infer<typeof saleInvoiceSchema>;

// ---------------------------------------------------------------------------
// Drafts written before the cutover
// ---------------------------------------------------------------------------

/**
 * Document-level keys that exist ONLY in the pre-cutover, XSD-shaped contract.
 *
 * `saleInvoiceSchema` is a `strictObject` and declares none of them, so their
 * presence in a stored `input_snapshot` is proof the draft was written against
 * the old contract rather than this one.
 */
const PRE_DERIVATION_DOCUMENT_KEYS = [
  "clave",
  "numeroConsecutivo",
  "fechaEmision",
  "detalleServicio",
  "resumenFactura",
] as const;

/**
 * Thrown when a draft stored before the derivation cutover is finalized.
 *
 * This is the one failure mode of tax derivation that lands on STORED DATA
 * rather than on a request, and it needs its own name for exactly that reason.
 * Without it, an old draft reaches the sale-shaped parser and comes back with
 * a caller-facing complaint about fields the caller never sent on the request
 * being served -- an error that is not merely unhelpful but actively
 * misleading about where the problem is.
 *
 * There is deliberately no data migration behind this. Deriving tax for an old
 * draft would mean inventing the CAByS-to-rate mapping its author never
 * supplied, which is precisely the guessing tax derivation exists to end.
 * Recreating the draft costs a caller one request.
 */
export class DraftPredatesDerivationError extends Error {
  readonly code = "draft_predates_derivation";
  constructor(readonly foundKey: string) {
    super(
      `this draft was created before Timbre derived tax server-side (its stored payload still carries '${foundKey}'), and its tax cannot be re-derived from what it recorded; recreate it with the sale-shaped contract`,
    );
    this.name = "DraftPredatesDerivationError";
  }
}

/**
 * The pre-cutover document key a stored draft still carries, or `null` when it
 * is sale-shaped.
 */
export function preDerivationDraftKey(input: unknown): string | null {
  if (typeof input !== "object" || input === null) {
    return null;
  }
  return (
    PRE_DERIVATION_DOCUMENT_KEYS.find((key) => key in input) ?? null
  );
}
