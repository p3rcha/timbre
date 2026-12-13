import { z } from "zod";

import {
  identificacionTipoSchema,
  condicionVentaSchema,
  CONDICION_VENTA_CREDIT_CODES,
  codigoComercialTipoSchema,
  unidadMedidaSchema,
  tipoTransaccionSchema,
  codigoDescuentoSchema,
  codigoImpuestoSchema,
  CODIGO_IMPUESTO_ESPECIFICO_CODES,
  codigoTarifaIvaSchema,
  tipoExoneracionSchema,
  nombreInstitucionSchema,
  ivaCobradoFabricaSchema,
  tipoDocOtrosCargosSchema,
  tipoMedioPagoSchema,
  tipoDocReferenciaSchema,
  codigoReferenciaSchema,
  monedaSchema,
} from "./codes";

/**
 * Strict, versioned Zod schemas for the FE v4.4 FacturaElectronica **input**
 * contract — i.e. what a Timbre API caller submits to have signed and
 * transmitted. Public names are English camelCase; every object boundary is
 * `.strict()` (unknown keys rejected).
 *
 * Design notes:
 *  - Money / rates / quantities (xs:decimal) are represented as **decimal
 *    strings** (validated by regex against the matrix's total/fraction digit
 *    limits), never JS numbers, to avoid float precision loss.
 *  - Small bounded integers that are counts/codes (numeroLinea, plazoCredito,
 *    articulo, inciso) are plain numbers; potentially-large integer strings
 *    (telephone numbers, up to 20 digits) stay strings.
 *  - Conditional "required when code == 99 / specific code" rules are enforced
 *    with `.superRefine`; cross-field rules that need sibling context live at
 *    the enclosing object.
 *  - ds:Signature (matrix FE44-V-181) is intentionally NOT modeled here: the
 *    enveloped XAdES signature is produced by the signing stage, not supplied
 *    by the caller, so it is not part of the input contract.
 */

// ---------------------------------------------------------------------------
// Primitive helpers
// ---------------------------------------------------------------------------

/**
 * A non-negative decimal encoded as a string, bounded by the XSD's
 * `totalDigits` / `fractionDigits`. The integer part is capped at
 * (totalDigits - fractionDigits) digits and the fractional part at
 * fractionDigits digits, which together enforce the total-digit ceiling.
 */
function decimalString(totalDigits: number, fractionDigits: number) {
  const integerDigits = totalDigits - fractionDigits;
  const pattern =
    fractionDigits > 0
      ? new RegExp(`^\\d{1,${integerDigits}}(\\.\\d{1,${fractionDigits}})?$`)
      : new RegExp(`^\\d{1,${totalDigits}}$`);
  return z
    .string()
    .regex(
      pattern,
      `must be a decimal string with up to ${integerDigits} integer and ${fractionDigits} fraction digits`,
    );
}

/** DecimalDineroType: xs:decimal totalDigits=18 fractionDigits=5, min 0. */
const money = () => decimalString(18, 5);

/**
 * The same bound, exported, so Timbre's own English-named contracts (the quote
 * envelope, and whatever follows it) can hold money to the XSD's limits
 * without restating the pattern and letting the two drift apart.
 */
export const moneySchema = money();

/** xs:dateTime (date + time, optional fractional seconds, optional timezone). */
const xsdDateTime = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?([+-]\d{2}:\d{2}|Z)?$/,
    "must be an xs:dateTime (e.g. 2026-07-22T14:30:00-06:00)",
  );

/** Email shape per the XSD's CorreoElectronico pattern, capped at 160 chars. */
const email = z
  .string()
  .max(160)
  .regex(
    /^[\w]+([-+.'][\w]+)*@[\w]+([-.][\w]+)*\.[\w]+([-.][\w]+)*$/,
    "must be a valid email address",
  );

// ---------------------------------------------------------------------------
// Shared complex types
// ---------------------------------------------------------------------------

// IdentificacionType (FE44-V-010..012, FE44-2026-ID-001/002).
// April-2026: legal-entity ids may be ALPHANUMERIC — no numeric-only
// normalization. Per-type length rules (PDF "nota 4") are not enumerated in the
// conformance matrix, so they are intentionally deferred to the
// receiver validator; here we enforce the XSD bound (alphanumeric, maxLength 20) which
// is exactly what makes ID-001/002 pass.
export const identificacionSchema = z
  .strictObject({
    tipo: identificacionTipoSchema,
    numero: z
      .string()
      .regex(/^[0-9A-Za-z]{1,20}$/, "must be 1..20 alphanumeric characters"),
  });
export type Identificacion = z.infer<typeof identificacionSchema>;

// UbicacionType (FE44-V-015..020).
export const ubicacionSchema = z.strictObject({
  provincia: z.string().regex(/^[1-9]$/, "provincia must be a single digit 1..9"),
  canton: z.string().regex(/^\d{2}$/, "canton must be 2 digits"),
  distrito: z.string().regex(/^\d{2}$/, "distrito must be 2 digits"),
  barrio: z.string().min(5).max(50).optional(),
  otrasSenas: z.string().min(5).max(250),
});
export type Ubicacion = z.infer<typeof ubicacionSchema>;

// TelefonoType (FE44-V-021..023, FE44-2026-TEL-001).
// numTelefono keeps 3..20 digits so special numbers like 911 are accepted; we
// deliberately do NOT impose the ordinary 8-digit minimum.
export const telefonoSchema = z.strictObject({
  codigoPais: z.string().regex(/^\d{1,3}$/, "codigoPais must be up to 3 digits"),
  numTelefono: z
    .string()
    .regex(/^\d{3,20}$/, "numTelefono must be 3..20 digits (permits 911)"),
});
export type Telefono = z.infer<typeof telefonoSchema>;

// CodigoType — CodigoComercial (FE44-V-049..051).
export const codigoComercialSchema = z.strictObject({
  tipo: codigoComercialTipoSchema,
  codigo: z.string().min(1).max(20),
});
export type CodigoComercial = z.infer<typeof codigoComercialSchema>;

// ---------------------------------------------------------------------------
// Descuento (FE44-V-093..097)
// ---------------------------------------------------------------------------
export const descuentoSchema = z
  .strictObject({
    montoDescuento: money(),
    codigoDescuento: codigoDescuentoSchema,
    codigoDescuentoOTRO: z.string().min(5).max(100).optional(),
    naturalezaDescuento: z.string().min(3).max(80).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.codigoDescuento === "99" && value.codigoDescuentoOTRO === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["codigoDescuentoOTRO"],
        message: "codigoDescuentoOTRO is required when codigoDescuento is 99",
      });
    }
  });
export type Descuento = z.infer<typeof descuentoSchema>;

// ---------------------------------------------------------------------------
// Exoneracion (FE44-V-114..124)
// ---------------------------------------------------------------------------
export const exoneracionSchema = z
  .strictObject({
    tipoDocumentoEX1: tipoExoneracionSchema,
    tipoDocumentoOTRO: z.string().min(5).max(100).optional(),
    numeroDocumento: z.string().min(3).max(40),
    articulo: z.number().int().min(0).max(999_999).optional(),
    inciso: z.number().int().min(0).max(999_999).optional(),
    nombreInstitucion: nombreInstitucionSchema,
    nombreInstitucionOtros: z.string().min(5).max(160).optional(),
    fechaEmisionEX: xsdDateTime,
    tarifaExonerada: decimalString(4, 2),
    montoExoneracion: money(),
  })
  .superRefine((value, ctx) => {
    if (value.tipoDocumentoEX1 === "99" && value.tipoDocumentoOTRO === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["tipoDocumentoOTRO"],
        message: "tipoDocumentoOTRO is required when tipoDocumentoEX1 is 99",
      });
    }
    if (
      value.nombreInstitucion === "99" &&
      value.nombreInstitucionOtros === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["nombreInstitucionOtros"],
        message: "nombreInstitucionOtros is required when nombreInstitucion is 99",
      });
    }
  });
export type Exoneracion = z.infer<typeof exoneracionSchema>;

// ---------------------------------------------------------------------------
// DatosImpuestoEspecifico (FE44-V-107..112)
// ---------------------------------------------------------------------------
export const datosImpuestoEspecificoSchema = z.strictObject({
  cantidadUnidadMedida: decimalString(7, 2),
  porcentaje: decimalString(4, 2).optional(),
  proporcion: decimalString(10, 5).optional(),
  volumenUnidadConsumo: decimalString(7, 2).optional(),
  impuestoUnidad: money(),
});
export type DatosImpuestoEspecifico = z.infer<
  typeof datosImpuestoEspecificoSchema
>;

// ---------------------------------------------------------------------------
// Impuesto (FE44-V-101..114)
// ---------------------------------------------------------------------------
export const impuestoSchema = z
  .strictObject({
    codigo: codigoImpuestoSchema,
    codigoImpuestoOTRO: z.string().min(5).max(100).optional(),
    codigoTarifaIVA: codigoTarifaIvaSchema.optional(),
    tarifa: decimalString(4, 2).optional(),
    factorCalculoIVA: decimalString(5, 4).optional(),
    datosImpuestoEspecifico: datosImpuestoEspecificoSchema.optional(),
    monto: money(),
    exoneracion: exoneracionSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.codigo === "99" && value.codigoImpuestoOTRO === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["codigoImpuestoOTRO"],
        message: "codigoImpuestoOTRO is required when Impuesto codigo is 99",
      });
    }
    if (
      (CODIGO_IMPUESTO_ESPECIFICO_CODES as readonly string[]).includes(
        value.codigo,
      ) &&
      value.datosImpuestoEspecifico === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["datosImpuestoEspecifico"],
        message:
          "datosImpuestoEspecifico is required for impuesto codes 03, 04, 05, 06 (nota 8)",
      });
    }
  });
export type Impuesto = z.infer<typeof impuestoSchema>;

// ---------------------------------------------------------------------------
// DetalleSurtido — CABYS bundle (FE44-V-060..090)
// ---------------------------------------------------------------------------
export const codigoComercialSurtidoSchema = z.strictObject({
  tipoSurtido: codigoComercialTipoSchema,
  codigoSurtido: z.string().min(1).max(20),
});

export const datosImpuestoEspecificoSurtidoSchema = z.strictObject({
  cantidadUnidadMedidaSurtido: decimalString(7, 2),
  porcentajeSurtido: decimalString(4, 2).optional(),
  proporcionSurtido: decimalString(10, 5).optional(),
  volumenUnidadConsumoSurtido: decimalString(7, 2).optional(),
  impuestoUnidadSurtido: money(),
});

export const impuestoSurtidoSchema = z
  .strictObject({
    codigoImpuestoSurtido: codigoImpuestoSchema,
    codigoImpuestoOTROSurtido: z.string().min(5).max(100).optional(),
    codigoTarifaIVASurtido: codigoTarifaIvaSchema.optional(),
    tarifaSurtido: decimalString(4, 2).optional(),
    datosImpuestoEspecificoSurtido: datosImpuestoEspecificoSurtidoSchema.optional(),
    montoImpuestoSurtido: money(),
  })
  .superRefine((value, ctx) => {
    if (
      value.codigoImpuestoSurtido === "99" &&
      value.codigoImpuestoOTROSurtido === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["codigoImpuestoOTROSurtido"],
        message: "codigoImpuestoOTROSurtido is required when the code is 99",
      });
    }
    if (
      value.codigoImpuestoSurtido === "01" &&
      value.codigoTarifaIVASurtido === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["codigoTarifaIVASurtido"],
        message: "codigoTarifaIVASurtido is required when the surtido tax code is 01",
      });
    }
    if (
      (CODIGO_IMPUESTO_ESPECIFICO_CODES as readonly string[]).includes(
        value.codigoImpuestoSurtido,
      ) &&
      value.datosImpuestoEspecificoSurtido === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["datosImpuestoEspecificoSurtido"],
        message:
          "datosImpuestoEspecificoSurtido is required for surtido tax codes 03, 04, 05, 06",
      });
    }
  });

export const descuentoSurtidoSchema = z
  .strictObject({
    montoDescuentoSurtido: money(),
    codigoDescuentoSurtido: codigoDescuentoSchema,
    descuentoSurtidoOtros: z.string().min(3).max(80).optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.codigoDescuentoSurtido === "99" &&
      value.descuentoSurtidoOtros === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["descuentoSurtidoOtros"],
        message: "descuentoSurtidoOtros is required when codigoDescuentoSurtido is 99",
      });
    }
  });

export const lineaDetalleSurtidoSchema = z.strictObject({
  codigoCABYSSurtido: z.string().length(13),
  codigoComercialSurtido: z.array(codigoComercialSurtidoSchema).max(5).optional(),
  cantidadSurtido: decimalString(16, 3),
  unidadMedidaSurtido: unidadMedidaSchema,
  unidadMedidaComercialSurtido: z.string().max(20).optional(),
  detalleSurtido: z.string().min(3).max(200),
  precioUnitarioSurtido: money(),
  montoTotalSurtido: money(),
  descuentoSurtido: z.array(descuentoSurtidoSchema).max(5).optional(),
  subTotalSurtido: money(),
  iVACobradoFabricaSurtido: ivaCobradoFabricaSchema.optional(),
  baseImponibleSurtido: money(),
  impuestoSurtido: z.array(impuestoSurtidoSchema).min(1).max(1000),
});

export const detalleSurtidoSchema = z.strictObject({
  lineaDetalleSurtido: z.array(lineaDetalleSurtidoSchema).min(1).max(20),
});
export type DetalleSurtido = z.infer<typeof detalleSurtidoSchema>;

// ---------------------------------------------------------------------------
// LineaDetalle (FE44-V-046..127)
// ---------------------------------------------------------------------------
export const lineaDetalleSchema = z
  .strictObject({
    numeroLinea: z.number().int().min(1).max(1000),
    codigoCABYS: z.string().length(13),
    /**
     * Timbre-specific classification field — NOT a Hacienda XSD/matrix field.
     *
     * The ResumenFactura summary splits sales into services (TotalServ*) vs.
     * goods (TotalMercancias*). `tax/derive.ts` resolves this from the CAByS catalog (the
     * first CAByS digit) before a line ever reaches the calculator, so a
     * caller no longer supplies it -- `saleLineSchema` below rejects it
     * outright with a named `tax_supplied_by_caller` error. It stays
     * `.optional()` here only because this schema's shape mirrors what
     * `calculateInvoice()` consumes at the type level; at runtime,
     * `classifyKind()` in calculator.ts throws
     * `MissingServiceClassificationError` if a line reaches it without this
     * populated. An absent value is a bug in whatever assembled the line, not
     * a caller condition to warn about and default past. It never affects
     * TotalComprobante (which is split-independent).
     */
    esServicio: z.boolean().optional(),
    codigoComercial: z.array(codigoComercialSchema).max(5).optional(),
    cantidad: decimalString(16, 3),
    unidadMedida: unidadMedidaSchema,
    tipoTransaccion: tipoTransaccionSchema.optional(),
    unidadMedidaComercial: z.string().max(20).optional(),
    detalle: z.string().min(3).max(200),
    numeroVINoSerie: z.array(z.string().max(17)).max(1000).optional(),
    registroMedicamento: z.string().max(100).optional(),
    formaFarmaceutica: z.string().max(3).optional(),
    detalleSurtido: detalleSurtidoSchema.optional(),
    precioUnitario: money(),
    montoTotal: money(),
    descuento: z.array(descuentoSchema).max(5).optional(),
    subTotal: money(),
    iVACobradoFabrica: ivaCobradoFabricaSchema.optional(),
    baseImponible: money(),
    impuesto: z.array(impuestoSchema).min(1).max(1000),
    impuestoAsumidoEmisorFabrica: money(),
    impuestoNeto: money(),
    montoTotalLinea: money(),
  })
  .superRefine((value, ctx) => {
    // When the line uses a surtido bundle, line-level Impuesto must NOT carry
    // CodigoTarifaIVA / Tarifa (matrix rule: the tax is the sum of component
    // taxes). Otherwise, an IVA line (codigo 01) requires CodigoTarifaIVA
    // (nota 8.1).
    const hasSurtido = value.detalleSurtido !== undefined;
    value.impuesto.forEach((tax, index) => {
      if (hasSurtido) {
        if (tax.codigoTarifaIVA !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["impuesto", index, "codigoTarifaIVA"],
            message:
              "codigoTarifaIVA must not be set on a line-level Impuesto when DetalleSurtido is present",
          });
        }
        if (tax.tarifa !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["impuesto", index, "tarifa"],
            message:
              "tarifa must not be set on a line-level Impuesto when DetalleSurtido is present",
          });
        }
      } else if (tax.codigo === "01" && tax.codigoTarifaIVA === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["impuesto", index, "codigoTarifaIVA"],
          message: "codigoTarifaIVA is required when Impuesto codigo is 01",
        });
      }
    });
  });
export type LineaDetalle = z.infer<typeof lineaDetalleSchema>;

// ---------------------------------------------------------------------------
// SaleLine — the CALLER's contract for one line.
//
// `lineaDetalleSchema` above is unchanged and remains the shape the calculator
// and XML generator consume; it is simply no longer the caller's contract.
// `saleLineSchema` describes what a caller sends: a description of a sale, not
// a fiscal document. Every tax and monetary field is derived -- see
// `fiscal/v4.4/tax/derive.ts` and `calculator.ts` -- so supplying one is an
// error, not an override. A later task assembles a `LineaDetalle` from a
// `SaleLine` plus the derivation result.
//
// Unlike `lineaDetalleSchema`, which mirrors Hacienda's XSD field-for-field,
// `saleLineSchema` is a new contract of Timbre's own design,
// so its field names are English, not transliterated Spanish. The XSD code
// TABLES from ./codes (e.g. `codigoDescuentoSchema`) are still reused as-is:
// their VALUES are Hacienda's own codes ("01".."99"), not prose, so there is
// nothing to translate there -- only the keys that hold them change.
// ---------------------------------------------------------------------------

/** A discount on a `SaleLine`. English-named sibling of `descuentoSchema`. */
export const saleDiscountSchema = z
  .strictObject({
    amount: money(),
    code: codigoDescuentoSchema,
    /** Required when `code` is "99" (other). */
    otherDescription: z.string().min(5).max(100).optional(),
    nature: z.string().min(3).max(80).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.code === "99" && value.otherDescription === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["otherDescription"],
        message: "otherDescription is required when code is 99",
      });
    }
  });
export type SaleDiscount = z.infer<typeof saleDiscountSchema>;

/**
 * A commercial (e.g. SKU/GTIN) code on a `SaleLine`. English-named sibling of
 * `codigoComercialSchema`.
 */
export const saleCommercialCodeSchema = z.strictObject({
  type: codigoComercialTipoSchema,
  code: z.string().min(1).max(20),
});
export type SaleCommercialCode = z.infer<typeof saleCommercialCodeSchema>;

/**
 * Fields `lineaDetalleSchema` carries that a caller must never supply on a
 * `SaleLine`, because Timbre derives every one of them. Presence of any of
 * these keys means the caller is still speaking the old, XSD-shaped contract
 * -- spelled with THAT contract's (Spanish) field names, since that is what a
 * migrating caller would actually send; none of these names exist in
 * `saleLineSchema` itself. `esServicio` *was* a legitimate caller field under
 * the old contract (see `lineaDetalleSchema`'s own comment above), so a
 * migrating caller is likely to still send it -- it gets the same named
 * rejection as the tax fields, not zod's generic "unrecognized key".
 * `detalleSurtido` (CAByS bundle lines) is handled separately below: it is
 * not a value Timbre derives, it is a shape the engine does not support.
 */
const CALLER_MUST_NOT_SUPPLY = [
  "impuesto",
  "baseImponible",
  "impuestoNeto",
  "montoTotalLinea",
  "subTotal",
  "montoTotal",
  "impuestoAsumidoEmisorFabrica",
  "esServicio",
] as const;

/**
 * Thrown by `assertNoCallerSuppliedTax`. A named class with a stable `.code`
 * matching the design spec's error-contract table entry for
 * `tax_supplied_by_caller`, so a caller (or an internal route handler) can
 * branch on `.code` rather than pattern-matching the message.
 */
export class CallerSuppliedTaxError extends Error {
  readonly code = "tax_supplied_by_caller";
  constructor(message: string) {
    super(message);
    this.name = "CallerSuppliedTaxError";
  }
}

/**
 * Turn the strict-object rejection of a derived (or unsupported) field into a
 * named error, so a caller migrating from the old contract is told what
 * changed rather than being handed "unrecognized key".
 *
 * This has to run BEFORE the strict-object shape check, not inside a
 * `.superRefine`: `.strictObject()` reports its own "unrecognized_keys" issue
 * during the base parse, and a wrapping `.superRefine` never runs once that
 * issue exists, so the opaque zod message would win. `saleLineSchema` wires
 * this in via `z.preprocess`, which runs on the raw input ahead of shape
 * validation and therefore always gets first refusal.
 */
export function assertNoCallerSuppliedTax(line: unknown, scope: string): void {
  if (typeof line !== "object" || line === null) return;
  // detalleSurtido gets a distinct explanation: it isn't a value Timbre
  // derives that the caller should remove and trust us for, it's a shape
  // the derivation does not support at all.
  if ("detalleSurtido" in line) {
    throw new CallerSuppliedTaxError(
      `tax_supplied_by_caller: ${scope} supplied 'detalleSurtido'. CAByS bundle (surtido) lines are not supported by the tax derivation -- submit each component as its own sale line instead.`,
    );
  }
  for (const field of CALLER_MUST_NOT_SUPPLY) {
    if (field in line) {
      throw new CallerSuppliedTaxError(
        `tax_supplied_by_caller: ${scope} supplied '${field}', which Timbre derives. Remove it; there is no override.`,
      );
    }
  }
}

export const saleLineSchema = z.preprocess(
  (value) => {
    assertNoCallerSuppliedTax(value, "sale line");
    return value;
  },
  z
    .strictObject({
      lineNumber: z.number().int().min(1).max(1000),
      /** 13-digit CAByS code. Resolved against the pinned catalog at fechaEmision. */
      cabys: z.string().length(13).regex(/^\d{13}$/),
      detail: z.string().min(3).max(200),
      quantity: decimalString(16, 3),
      unitOfMeasure: unidadMedidaSchema,
      unitOfMeasureCommercial: z.string().max(20).optional(),
      unitPrice: money(),
      discounts: z.array(saleDiscountSchema).max(5).optional(),
      commercialCode: z.array(saleCommercialCodeSchema).max(5).optional(),
      transactionType: tipoTransaccionSchema.optional(),
      serialNumbers: z.array(z.string().max(17)).max(1000).optional(),
      medicineRegistry: z.string().max(100).optional(),
      pharmaceuticalForm: z.string().max(3).optional(),
      /**
       * A fact about the product's upstream tax treatment that the catalog
       * does not carry, so it stays caller-supplied.
       */
      ivaCollectedAtFactory: ivaCobradoFabricaSchema.optional(),
    })
    .superRefine((value, ctx) => {
      if (value.unitOfMeasure === "Otros" && value.unitOfMeasureCommercial === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["unitOfMeasureCommercial"],
          message: "unitOfMeasureCommercial is required when unitOfMeasure is Otros",
        });
      }
    }),
);
export type SaleLine = z.infer<typeof saleLineSchema>;

/**
 * The `lines` array of a sale, quoted or issued.
 *
 * Defined ONCE and shared by `quoteRequestSchema` and `saleInvoiceSchema` for
 * the same reason `deriveSaleLines` is shared: a rule that lives in only one
 * of the two envelopes is a rule under which a quote and its invoice can
 * disagree.
 *
 * `numeroLinea` is the primary key of a document's lines --
 * `electronic_invoice_lines_invoice_linea_unique` in `db/schema.ts` enforces
 * it in Postgres. Without this check a duplicate quotes cleanly with a 200,
 * then reaches that unique index inside the numbering-and-freeze transaction:
 * the transaction rolls back so no consecutive is lost, but the caller is
 * handed a 500 for what is plainly a malformed payload, and the quote that
 * preceded it was an answer to a document that could never be issued.
 */
export const saleLinesSchema = z
  .array(saleLineSchema)
  .min(1)
  .max(1000)
  .superRefine((lines, ctx) => {
    const seen = new Set<number>();
    lines.forEach((line, index) => {
      if (seen.has(line.lineNumber)) {
        ctx.addIssue({
          code: "custom",
          path: [index, "lineNumber"],
          message: `lineNumber ${line.lineNumber} is used by more than one line; each line of a document must number itself uniquely`,
        });
        return;
      }
      seen.add(line.lineNumber);
    });
  });

export const detalleServicioSchema = z.strictObject({
  lineaDetalle: z.array(lineaDetalleSchema).min(1).max(1000),
});
export type DetalleServicio = z.infer<typeof detalleServicioSchema>;

// ---------------------------------------------------------------------------
// Emisor / Receptor (FE44-V-008..041)
// ---------------------------------------------------------------------------
export const emisorSchema = z.strictObject({
  nombre: z.string().min(5).max(100),
  identificacion: identificacionSchema,
  registrofiscal8707: z.string().max(12).optional(),
  nombreComercial: z.string().min(3).max(80).optional(),
  ubicacion: ubicacionSchema,
  telefono: telefonoSchema.optional(),
  correoElectronico: z.array(email).min(1).max(4),
});
export type Emisor = z.infer<typeof emisorSchema>;

export const receptorSchema = z.strictObject({
  nombre: z.string().min(3).max(100),
  identificacion: identificacionSchema,
  nombreComercial: z.string().min(3).max(80).optional(),
  ubicacion: ubicacionSchema.optional(),
  otrasSenasExtranjero: z.string().min(5).max(300).optional(),
  telefono: telefonoSchema.optional(),
  correoElectronico: email.optional(),
});
export type Receptor = z.infer<typeof receptorSchema>;

// ---------------------------------------------------------------------------
// OtrosCargos (FE44-V-128..137)
// ---------------------------------------------------------------------------
export const otrosCargosSchema = z
  .strictObject({
    tipoDocumentoOC: tipoDocOtrosCargosSchema,
    tipoDocumentoOTROS: z.string().min(5).max(100).optional(),
    identificacionTercero: identificacionSchema.optional(),
    nombreTercero: z.string().min(5).max(100).optional(),
    detalle: z.string().max(160),
    porcentajeOC: decimalString(9, 5).optional(),
    montoCargo: money(),
  })
  .superRefine((value, ctx) => {
    if (value.tipoDocumentoOC === "99" && value.tipoDocumentoOTROS === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["tipoDocumentoOTROS"],
        message: "tipoDocumentoOTROS is required when tipoDocumentoOC is 99",
      });
    }
  });
export type OtrosCargos = z.infer<typeof otrosCargosSchema>;

// ---------------------------------------------------------------------------
// ResumenFactura (FE44-V-138..169)
// ---------------------------------------------------------------------------
export const codigoTipoMonedaSchema = z.strictObject({
  codigoMoneda: monedaSchema,
  tipoCambio: money(),
});

export const totalDesgloseImpuestoSchema = z.strictObject({
  codigo: codigoImpuestoSchema,
  codigoTarifaIVA: codigoTarifaIvaSchema.optional(),
  totalMontoImpuesto: money(),
});

export const medioPagoSchema = z
  .strictObject({
    tipoMedioPago: tipoMedioPagoSchema.optional(),
    medioPagoOtros: z.string().min(3).max(100).optional(),
    totalMedioPago: money().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.tipoMedioPago === "99" && value.medioPagoOtros === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["medioPagoOtros"],
        message: "medioPagoOtros is required when tipoMedioPago is 99",
      });
    }
  });
export type MedioPago = z.infer<typeof medioPagoSchema>;

export const resumenFacturaSchema = z
  .strictObject({
    codigoTipoMoneda: codigoTipoMonedaSchema,
    totalServGravados: money().optional(),
    totalServExentos: money().optional(),
    totalServExonerado: money().optional(),
    totalServNoSujeto: money().optional(),
    totalMercanciasGravadas: money().optional(),
    totalMercanciasExentas: money().optional(),
    totalMercExonerada: money().optional(),
    totalMercNoSujeta: money().optional(),
    totalGravado: money().optional(),
    totalExento: money().optional(),
    totalExonerado: money().optional(),
    totalNoSujeto: money().optional(),
    totalVenta: money(),
    totalDescuentos: money().optional(),
    totalVentaNeta: money(),
    totalDesgloseImpuesto: z.array(totalDesgloseImpuestoSchema).max(1000).optional(),
    totalImpuesto: money().optional(),
    totalImpAsumEmisorFabrica: money().optional(),
    totalIVADevuelto: money().optional(),
    totalOtrosCargos: money().optional(),
    medioPago: z.array(medioPagoSchema).max(4).optional(),
    totalComprobante: money(),
  })
  .superRefine((value, ctx) => {
    // TotalMedioPago becomes obligatory when more than one payment method is
    // used (matrix FE44-V-168).
    if (value.medioPago && value.medioPago.length > 1) {
      value.medioPago.forEach((medio, index) => {
        if (medio.totalMedioPago === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["medioPago", index, "totalMedioPago"],
            message:
              "totalMedioPago is required for each payment when more than one MedioPago is used",
          });
        }
      });
    }
  });
export type ResumenFactura = z.infer<typeof resumenFacturaSchema>;

// ---------------------------------------------------------------------------
// InformacionReferencia (FE44-V-170..177)
// ---------------------------------------------------------------------------
export const informacionReferenciaSchema = z
  .strictObject({
    tipoDocIR: tipoDocReferenciaSchema,
    tipoDocRefOTRO: z.string().min(5).max(100).optional(),
    numero: z.string().max(50).optional(),
    fechaEmisionIR: xsdDateTime,
    codigo: codigoReferenciaSchema.optional(),
    codigoReferenciaOTRO: z.string().min(5).max(100).optional(),
    razon: z.string().max(180).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.tipoDocIR === "99" && value.tipoDocRefOTRO === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["tipoDocRefOTRO"],
        message: "tipoDocRefOTRO is required when tipoDocIR is 99",
      });
    }
    if (value.codigo === "99" && value.codigoReferenciaOTRO === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["codigoReferenciaOTRO"],
        message: "codigoReferenciaOTRO is required when reference codigo is 99",
      });
    }
  });
export type InformacionReferencia = z.infer<typeof informacionReferenciaSchema>;

// ---------------------------------------------------------------------------
// Otros (FE44-V-178..180)
// ---------------------------------------------------------------------------
export const otroTextoSchema = z.strictObject({
  valor: z.string().max(500),
  codigo: z.string().optional(),
});

export const otrosSchema = z.strictObject({
  otroTexto: z.array(otroTextoSchema).optional(),
  otroContenido: z.array(otroTextoSchema).optional(),
});
export type Otros = z.infer<typeof otrosSchema>;

// ---------------------------------------------------------------------------
// Root: FacturaElectronica input contract (FE44-V-001..007 + children)
// ---------------------------------------------------------------------------
export const electronicInvoiceV44InputSchema = z
  .strictObject({
    clave: z.string().regex(/^[a-zA-Z0-9]{50}$/, "clave must be 50 alphanumerics"),
    proveedorSistemas: z.string().max(20),
    codigoActividadEmisor: z.string().length(6),
    codigoActividadReceptor: z.string().length(6).optional(),
    numeroConsecutivo: z.string().regex(/^\d{20}$/, "numeroConsecutivo must be 20 digits"),
    fechaEmision: xsdDateTime,
    emisor: emisorSchema,
    /**
     * Optional because three of the four v4.4 roots make it so: only
     * `FacturaElectronica` declares `Receptor` with `minOccurs` 1. A tiquete
     * sold to a walk-in customer has no receiver to name, and both notes
     * inherit the relaxation. Which types actually require one is enforced
     * per document type in `invoices/service.ts`, not here -- this schema
     * describes the shape all four share.
     */
    receptor: receptorSchema.optional(),
    condicionVenta: condicionVentaSchema,
    condicionVentaOtros: z.string().min(5).max(100).optional(),
    plazoCredito: z.number().int().min(0).max(99_999).optional(),
    detalleServicio: detalleServicioSchema.optional(),
    otrosCargos: z.array(otrosCargosSchema).max(15).optional(),
    resumenFactura: resumenFacturaSchema,
    informacionReferencia: z.array(informacionReferenciaSchema).max(10).optional(),
    otros: otrosSchema.optional(),
    /**
     * Timbre-specific API safety field — NOT part of the Hacienda XSD/matrix.
     *
     * The caller may state the TotalComprobante it expects. Before an invoice
     * receives a permanent fiscal number, the authoritative calculator
     * (`calculateInvoice`) recomputes every total and rejects the request when
     * its own TotalComprobante disagrees with this value, catching client-side
     * calculation bugs early. It is stripped before XML generation and never
     * serialized into the signed comprobante. A future reader should not look
     * for it in the conformance matrix — it is not there by design.
     */
    expectedTotal: money().optional(),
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
  });

/** The full document input type a Timbre API caller submits. */
export type ElectronicInvoiceV44Input = z.infer<
  typeof electronicInvoiceV44InputSchema
>;

/**
 * Normalized snapshot.
 *
 * At the domain-contract stage there is no input-only convenience to resolve
 * away (no coercions, no defaults, decimals are already canonical strings), so
 * the normalized snapshot is structurally identical to the validated input.
 * The *calculated* normalized snapshot (derived totals, filled-in computed
 * fields) is produced by the calculator, not here. Both names are
 * exported as the brief requires; they are intentionally aliases for now.
 */
export const normalizedElectronicInvoiceV44Schema = electronicInvoiceV44InputSchema;
export type ElectronicInvoiceV44Normalized = ElectronicInvoiceV44Input;
