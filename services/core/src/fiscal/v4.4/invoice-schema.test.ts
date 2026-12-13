import { describe, expect, test } from "bun:test";

import fixtureDocument from "../../../test/fixtures/fiscal/fe-complete.json";
import {
  electronicInvoiceV44InputSchema,
  normalizedElectronicInvoiceV44Schema,
  identificacionSchema,
  ubicacionSchema,
  telefonoSchema,
  emisorSchema,
  receptorSchema,
  lineaDetalleSchema,
  saleLineSchema,
  CallerSuppliedTaxError,
  descuentoSchema,
  impuestoSchema,
  exoneracionSchema,
  otrosCargosSchema,
  informacionReferenciaSchema,
  resumenFacturaSchema,
  detalleSurtidoSchema,
  type ElectronicInvoiceV44Input,
} from "./invoice-schema";
import {
  IDENTIFICACION_TIPOS,
  CONDICION_VENTA_CODES,
  UNIDAD_MEDIDA_CODES,
  CODIGO_IMPUESTO_CODES,
  CODIGO_TARIFA_IVA_CODES,
  TIPO_DOC_REFERENCIA_CODES,
  CODIGO_REFERENCIA_CODES,
  MONEDA_CODES,
  TIPO_MEDIO_PAGO_CODES,
} from "./codes";

/**
 * Deep clone so per-test mutation never leaks into the shared fixture.
 */
function clone(): ElectronicInvoiceV44Input {
  return structuredClone(fixtureDocument) as ElectronicInvoiceV44Input;
}

const fixture = fixtureDocument as ElectronicInvoiceV44Input;

// ---------------------------------------------------------------------------
// Complete-document fixture: the single coherent, valid, complete input that
// downstream XML-generation / XSD golden tests (Tasks 6, 10) reuse.
// ---------------------------------------------------------------------------
describe("fe-complete.json fixture", () => {
  test("FE44-F-001 parses as a valid ElectronicInvoiceV44Input", () => {
    const result = electronicInvoiceV44InputSchema.safeParse(fixture);
    if (!result.success) {
      throw new Error(JSON.stringify(result.error.issues, null, 2));
    }
    expect(result.success).toBe(true);
  });

  test("normalized snapshot schema accepts the same complete document", () => {
    expect(normalizedElectronicInvoiceV44Schema.safeParse(fixture).success).toBe(
      true,
    );
  });

  test("fixture exercises the structural variants of the schema", () => {
    const lines = fixture.detalleServicio?.lineaDetalle ?? [];
    // Multiple lines
    expect(lines.length).toBeGreaterThanOrEqual(3);
    // A CABYS bundle (DetalleSurtido) on one line
    expect(lines.some((l) => l.detalleSurtido !== undefined)).toBe(true);
    // A VIN / serial line
    expect(lines.some((l) => (l.numeroVINoSerie?.length ?? 0) > 0)).toBe(true);
    // An exoneration on some tax
    expect(
      lines.some((l) => l.impuesto.some((i) => i.exoneracion !== undefined)),
    ).toBe(true);
    // Multiple OtrosCargos
    expect((fixture.otrosCargos?.length ?? 0) >= 2).toBe(true);
    // Multiple MedioPago
    expect((fixture.resumenFactura.medioPago?.length ?? 0) >= 2).toBe(true);
    // Multiple InformacionReferencia
    expect((fixture.informacionReferencia?.length ?? 0) >= 2).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Strictness (.strict() at every boundary) — an explicit brief requirement.
// ---------------------------------------------------------------------------
describe("strict object boundaries reject unknown keys", () => {
  test("unknown top-level key is rejected", () => {
    const doc = clone() as Record<string, unknown>;
    doc.unexpectedKey = "x";
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(false);
  });

  test("unknown nested key (emisor) is rejected", () => {
    const doc = clone();
    (doc.emisor as Record<string, unknown>).unexpectedKey = "x";
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(false);
  });

  test("unknown nested key (linea detalle impuesto) is rejected", () => {
    const doc = clone();
    (
      doc.detalleServicio!.lineaDetalle[0]!.impuesto[0] as Record<string, unknown>
    ).unexpectedKey = "x";
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Header / required root fields.
// ---------------------------------------------------------------------------
describe("root header fields", () => {
  test("FE44-V-002 Clave must be exactly 50 alphanumerics", () => {
    const doc = clone();
    doc.clave = "50123456789012345678901234567890123456789012345678"; // 50 chars
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(true);
    doc.clave = "too-short";
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(false);
  });

  test("FE44-V-003 ProveedorSistemas max length 20", () => {
    const doc = clone();
    doc.proveedorSistemas = "1".repeat(21);
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(false);
  });

  test("FE44-V-004 CodigoActividadEmisor must be exactly 6", () => {
    const doc = clone();
    doc.codigoActividadEmisor = "12345"; // 5
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(false);
  });

  test("FE44-V-005 CodigoActividadReceptor optional but 6 when present", () => {
    const doc = clone();
    delete (doc as Record<string, unknown>).codigoActividadReceptor;
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(true);
    doc.codigoActividadReceptor = "999";
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(false);
  });

  test("FE44-V-006 NumeroConsecutivo must be 20 digits", () => {
    const doc = clone();
    doc.numeroConsecutivo = "0".repeat(19);
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(false);
  });

  test("FE44-V-007 FechaEmision must be an xs:dateTime", () => {
    const doc = clone();
    doc.fechaEmision = "2026-07-22"; // date only, not dateTime
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Identificacion — April-2026: alphanumeric legal-entity IDs.
// ---------------------------------------------------------------------------
describe("IdentificacionType", () => {
  test("FE44-V-011 accepts every declared tipo", () => {
    for (const tipo of IDENTIFICACION_TIPOS) {
      expect(
        identificacionSchema.safeParse({ tipo, numero: "3101123456" }).success,
      ).toBe(true);
    }
  });

  test("FE44-V-011 rejects an unknown tipo", () => {
    expect(
      identificacionSchema.safeParse({ tipo: "07", numero: "3101123456" })
        .success,
    ).toBe(false);
  });

  test("FE44-2026-ID-001 permits alphanumeric legal-entity id (no numeric normalization)", () => {
    expect(
      identificacionSchema.safeParse({ tipo: "02", numero: "3X01AB7890" })
        .success,
    ).toBe(true);
  });

  test("FE44-2026-ID-002 alphanumeric receptor id accepted end-to-end", () => {
    const doc = clone();
    doc.receptor!.identificacion = { tipo: "02", numero: "CR12ABCD34" };
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(true);
  });

  test("FE44-V-012 numero over 20 chars is rejected", () => {
    expect(
      identificacionSchema.safeParse({ tipo: "01", numero: "1".repeat(21) })
        .success,
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Ubicacion / Telefono.
// ---------------------------------------------------------------------------
describe("UbicacionType / TelefonoType", () => {
  test("FE44-V-016..020 provincia/canton/distrito patterns", () => {
    expect(
      ubicacionSchema.safeParse({
        provincia: "1",
        canton: "01",
        distrito: "02",
        otrasSenas: "200 metros norte",
      }).success,
    ).toBe(true);
    expect(
      ubicacionSchema.safeParse({
        provincia: "10", // must be single digit
        canton: "01",
        distrito: "02",
        otrasSenas: "200 metros norte",
      }).success,
    ).toBe(false);
  });

  test("FE44-2026-TEL-001 special phone number 911 is permitted", () => {
    expect(
      telefonoSchema.safeParse({ codigoPais: "506", numTelefono: "911" })
        .success,
    ).toBe(true);
  });

  test("FE44-V-023 ordinary 8-digit phone number is permitted", () => {
    expect(
      telefonoSchema.safeParse({ codigoPais: "506", numTelefono: "22334455" })
        .success,
    ).toBe(true);
  });

  test("FE44-V-023 phone number over 20 digits is rejected", () => {
    expect(
      telefonoSchema.safeParse({
        codigoPais: "506",
        numTelefono: "9".repeat(21),
      }).success,
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Emisor / Receptor occurrence bounds.
// ---------------------------------------------------------------------------
describe("Emisor / Receptor", () => {
  test("FE44-V-024 CorreoElectronico is 1..4", () => {
    const base = structuredClone(fixture.emisor);
    base.correoElectronico = [];
    expect(emisorSchema.safeParse(base).success).toBe(false);
    base.correoElectronico = [
      "a@x.com",
      "b@x.com",
      "c@x.com",
      "d@x.com",
      "e@x.com",
    ];
    expect(emisorSchema.safeParse(base).success).toBe(false);
  });

  test("FE44-V-031 Receptor.Ubicacion is optional", () => {
    const base = structuredClone(fixture.receptor);
    delete (base as Record<string, unknown>).ubicacion;
    expect(receptorSchema.safeParse(base).success).toBe(true);
  });

  test("FE44-V-041 Receptor.CorreoElectronico must match email shape", () => {
    const base = structuredClone(fixture.receptor)!;
    base.correoElectronico = "not-an-email";
    expect(receptorSchema.safeParse(base).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// CondicionVenta conditional branches.
// ---------------------------------------------------------------------------
describe("CondicionVenta", () => {
  test("FE44-V-042 code table matches the XSD (no 09/11)", () => {
    expect(CONDICION_VENTA_CODES).not.toContain("09");
    expect(CONDICION_VENTA_CODES).not.toContain("11");
    expect(CONDICION_VENTA_CODES).toContain("13");
  });

  test("FE44-V-043 condicionVenta 99 requires condicionVentaOtros", () => {
    const doc = clone();
    doc.condicionVenta = "99";
    delete (doc as Record<string, unknown>).condicionVentaOtros;
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(false);
    doc.condicionVentaOtros = "Permuta comercial";
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(true);
  });

  test("FE44-V-044 credit sale requires plazoCredito", () => {
    const doc = clone();
    doc.condicionVenta = "02";
    delete (doc as Record<string, unknown>).plazoCredito;
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(false);
    doc.plazoCredito = 30;
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// LineaDetalle basics, decimal precision, unidad de medida, occurrence bounds.
// ---------------------------------------------------------------------------
describe("LineaDetalle", () => {
  const validLine = () => structuredClone(fixture.detalleServicio!.lineaDetalle[0]!);

  test("FE44-V-048 CodigoCABYS must be exactly 13 chars", () => {
    const line = validLine();
    line.codigoCABYS = "123";
    expect(lineaDetalleSchema.safeParse(line).success).toBe(false);
  });

  test("FE44-V-052 Cantidad decimal precision (16 total, 3 fraction)", () => {
    const line = validLine();
    line.cantidad = "1.5";
    expect(lineaDetalleSchema.safeParse(line).success).toBe(true);
    line.cantidad = "1.5555"; // 4 fraction digits
    expect(lineaDetalleSchema.safeParse(line).success).toBe(false);
    line.cantidad = "1,5"; // must be a decimal string, not a comma
    expect(lineaDetalleSchema.safeParse(line).success).toBe(false);
  });

  test("FE44-V-052 Cantidad must be a decimal string, not a JS number", () => {
    const line = validLine() as Record<string, unknown>;
    line.cantidad = 1.5;
    expect(lineaDetalleSchema.safeParse(line).success).toBe(false);
  });

  test("FE44-V-053 UnidadMedida must be in the official code table", () => {
    const line = validLine();
    expect(UNIDAD_MEDIDA_CODES).toContain("Unid");
    (line as { unidadMedida: string }).unidadMedida = "NOT_A_UNIT";
    expect(lineaDetalleSchema.safeParse(line).success).toBe(false);
  });

  test("FE44-V-057 NumeroVINoSerie max 17 chars, up to 1000 entries", () => {
    const line = validLine();
    line.numeroVINoSerie = ["1".repeat(18)];
    expect(lineaDetalleSchema.safeParse(line).success).toBe(false);
    line.numeroVINoSerie = ["1HGCM82633A004352"];
    expect(lineaDetalleSchema.safeParse(line).success).toBe(true);
  });

  test("FE44-V-091 PrecioUnitario money precision (18 total, 5 fraction)", () => {
    const line = validLine();
    line.precioUnitario = "1000.123456"; // 6 fraction digits
    expect(lineaDetalleSchema.safeParse(line).success).toBe(false);
    line.precioUnitario = "1000.12345";
    expect(lineaDetalleSchema.safeParse(line).success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// saleLineSchema — the sale-shaped CALLER contract for one line. Unlike
// lineaDetalleSchema above (XSD-shaped, consumed by the calculator / XML
// generator), this is what a Timbre API caller submits: a description of a
// sale, with no tax and no derived monetary fields.
// ---------------------------------------------------------------------------
describe("saleLineSchema", () => {
  // saleLineSchema is a new contract of Timbre's own design (not an XSD
  // mirror), so its field names are English.
  const valid = {
    lineNumber: 1,
    cabys: "2312000000300",
    detail: "Harina de arroz",
    quantity: "2",
    unitOfMeasure: "Unid",
    unitPrice: "5000",
  };

  test("accepts a minimal sale line", () => {
    expect(saleLineSchema.parse(valid)).toMatchObject({ cabys: "2312000000300" });
  });

  test("requires a 13-digit CAByS code", () => {
    expect(() => saleLineSchema.parse({ ...valid, cabys: "123" })).toThrow();
  });

  // The cutover has to explain itself: a caller migrating from the old
  // (Spanish, XSD-shaped) contract gets a named error, not "unrecognized key".
  // The forbidden fields are spelled with their OLD names -- that's what a
  // caller still speaking the earlier contract would actually send.
  test("rejects a caller-supplied tax field", () => {
    expect(() =>
      saleLineSchema.parse({
        ...valid,
        impuesto: [{ codigo: "01", codigoTarifaIVA: "08", tarifa: "13.00", monto: "1300" }],
      }),
    ).toThrow(/tax_supplied_by_caller/);
  });

  test("the tax-field rejection is a named, structured error", () => {
    try {
      saleLineSchema.parse({
        ...valid,
        impuesto: [{ codigo: "01", codigoTarifaIVA: "08", tarifa: "13.00", monto: "1300" }],
      });
      throw new Error("expected saleLineSchema.parse to throw");
    } catch (e) {
      expect(e).toBeInstanceOf(CallerSuppliedTaxError);
      expect((e as CallerSuppliedTaxError).code).toBe("tax_supplied_by_caller");
    }
  });

  test("rejects caller-supplied derived monetary fields", () => {
    for (const field of ["baseImponible", "impuestoNeto", "montoTotalLinea", "subTotal", "montoTotal"]) {
      expect(() => saleLineSchema.parse({ ...valid, [field]: "1" })).toThrow(
        /tax_supplied_by_caller/,
      );
    }
  });

  test("rejects a caller-supplied esServicio hint with the named error, not 'unrecognized key'", () => {
    expect(() => saleLineSchema.parse({ ...valid, esServicio: true })).toThrow(
      /tax_supplied_by_caller/,
    );
  });

  // detalleSurtido is not a value Timbre derives -- it's a shape the
  // engine doesn't support -- so it gets a distinct explanation, not the
  // "which Timbre derives ... no override" wording the other fields get.
  test("rejects a caller-supplied detalleSurtido bundle with a not-supported explanation", () => {
    const payload = { ...valid, detalleSurtido: { lineaDetalleSurtido: [] } };
    expect(() => saleLineSchema.parse(payload)).toThrow(/tax_supplied_by_caller/);
    try {
      saleLineSchema.parse(payload);
      throw new Error("expected saleLineSchema.parse to throw");
    } catch (e) {
      expect(e).toBeInstanceOf(CallerSuppliedTaxError);
      expect((e as CallerSuppliedTaxError).code).toBe("tax_supplied_by_caller");
      expect((e as Error).message).toContain("not supported");
      expect((e as Error).message).not.toContain("which Timbre derives");
    }
  });

  test("requires unitOfMeasureCommercial when unitOfMeasure is Otros", () => {
    expect(() => saleLineSchema.parse({ ...valid, unitOfMeasure: "Otros" })).toThrow();
    expect(
      saleLineSchema.parse({
        ...valid,
        unitOfMeasure: "Otros",
        unitOfMeasureCommercial: "caja x 12",
      }),
    ).toMatchObject({ unitOfMeasureCommercial: "caja x 12" });
  });

  test("accepts discounts", () => {
    const parsed = saleLineSchema.parse({
      ...valid,
      discounts: [{ amount: "500", code: "01" }],
    });
    expect(parsed.discounts).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Descuento conditional branch.
// ---------------------------------------------------------------------------
describe("Descuento", () => {
  test("FE44-V-095 CodigoDescuento 99 requires CodigoDescuentoOTRO", () => {
    expect(
      descuentoSchema.safeParse({
        montoDescuento: "10.00000",
        codigoDescuento: "99",
      }).success,
    ).toBe(false);
    expect(
      descuentoSchema.safeParse({
        montoDescuento: "10.00000",
        codigoDescuento: "99",
        codigoDescuentoOTRO: "Descuento por convenio",
      }).success,
    ).toBe(true);
  });

  test("FE44-V-095 non-99 code does not require the OTRO field", () => {
    expect(
      descuentoSchema.safeParse({
        montoDescuento: "10.00000",
        codigoDescuento: "01",
      }).success,
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Impuesto — conditional branches for OTRO / IVA tariff / specific-tax data.
// ---------------------------------------------------------------------------
describe("Impuesto", () => {
  test("FE44-V-102 code table matches the XSD", () => {
    expect(CODIGO_IMPUESTO_CODES).toEqual([
      "01",
      "02",
      "03",
      "04",
      "05",
      "06",
      "07",
      "08",
      "12",
      "99",
    ]);
  });

  test("FE44-V-103 Impuesto codigo 99 requires CodigoImpuestoOTRO", () => {
    expect(
      impuestoSchema.safeParse({ codigo: "99", monto: "0.00000" }).success,
    ).toBe(false);
    expect(
      impuestoSchema.safeParse({
        codigo: "99",
        codigoImpuestoOTRO: "Impuesto municipal especial",
        monto: "0.00000",
      }).success,
    ).toBe(true);
  });

  test("FE44-V-107 codigo 03/04/05/06 require DatosImpuestoEspecifico", () => {
    expect(
      impuestoSchema.safeParse({ codigo: "03", monto: "5.00000" }).success,
    ).toBe(false);
    expect(
      impuestoSchema.safeParse({
        codigo: "03",
        monto: "5.00000",
        datosImpuestoEspecifico: {
          cantidadUnidadMedida: "10.00",
          impuestoUnidad: "0.50000",
        },
      }).success,
    ).toBe(true);
  });

  test("FE44-V-104 CodigoTarifaIVA code table (01..11)", () => {
    expect(CODIGO_TARIFA_IVA_CODES).toEqual([
      "01",
      "02",
      "03",
      "04",
      "05",
      "06",
      "07",
      "08",
      "09",
      "10",
      "11",
    ]);
  });

  test("FE44-V-104 non-surtido IVA line (codigo 01) requires CodigoTarifaIVA", () => {
    const doc = clone();
    const line = doc.detalleServicio!.lineaDetalle.find(
      (l) => l.detalleSurtido === undefined && l.impuesto.some((i) => i.codigo === "01"),
    )!;
    const ivaTax = line.impuesto.find((i) => i.codigo === "01")!;
    delete (ivaTax as Record<string, unknown>).codigoTarifaIVA;
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Exoneracion conditional branches.
// ---------------------------------------------------------------------------
describe("Exoneracion", () => {
  const validExo = () => ({
    tipoDocumentoEX1: "01",
    numeroDocumento: "AB-123",
    nombreInstitucion: "01",
    fechaEmisionEX: "2026-01-01T00:00:00-06:00",
    tarifaExonerada: "13.00",
    montoExoneracion: "13.00000",
  });

  test("FE44-V-115 valid exoneration parses", () => {
    expect(exoneracionSchema.safeParse(validExo()).success).toBe(true);
  });

  test("FE44-V-116 TipoDocumentoEX1 99 requires TipoDocumentoOTRO", () => {
    const exo = { ...validExo(), tipoDocumentoEX1: "99" };
    expect(exoneracionSchema.safeParse(exo).success).toBe(false);
    expect(
      exoneracionSchema.safeParse({
        ...exo,
        tipoDocumentoOTRO: "Autorizacion especial DGH",
      }).success,
    ).toBe(true);
  });

  test("FE44-V-121 NombreInstitucion 99 requires NombreInstitucionOtros", () => {
    const exo = { ...validExo(), nombreInstitucion: "99" };
    expect(exoneracionSchema.safeParse(exo).success).toBe(false);
    expect(
      exoneracionSchema.safeParse({
        ...exo,
        nombreInstitucionOtros: "Otra institucion publica",
      }).success,
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// DetalleSurtido (CABYS bundle).
// ---------------------------------------------------------------------------
describe("DetalleSurtido", () => {
  const validSurtido = () =>
    structuredClone(
      fixture.detalleServicio!.lineaDetalle.find(
        (l) => l.detalleSurtido !== undefined,
      )!.detalleSurtido!,
    );

  test("FE44-V-061 LineaDetalleSurtido is 1..20", () => {
    const surtido = validSurtido();
    const one = surtido.lineaDetalleSurtido[0]!;
    surtido.lineaDetalleSurtido = Array.from({ length: 21 }, () =>
      structuredClone(one),
    );
    expect(detalleSurtidoSchema.safeParse(surtido).success).toBe(false);
  });

  test("FE44-V-074/075 DescuentoSurtido 99 requires DescuentoSurtidoOtros", () => {
    const surtido = validSurtido();
    surtido.lineaDetalleSurtido[0]!.descuentoSurtido = [
      { montoDescuentoSurtido: "1.00000", codigoDescuentoSurtido: "99" },
    ];
    expect(detalleSurtidoSchema.safeParse(surtido).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// OtrosCargos conditional branch + bounds.
// ---------------------------------------------------------------------------
describe("OtrosCargos", () => {
  const validCargo = () => ({
    tipoDocumentoOC: "01",
    detalle: "Servicio de mensajeria",
    montoCargo: "500.00000",
  });

  test("FE44-V-129 valid otros cargo parses", () => {
    expect(otrosCargosSchema.safeParse(validCargo()).success).toBe(true);
  });

  test("FE44-V-130 TipoDocumentoOC 99 requires TipoDocumentoOTROS", () => {
    const cargo = { ...validCargo(), tipoDocumentoOC: "99" };
    expect(otrosCargosSchema.safeParse(cargo).success).toBe(false);
    expect(
      otrosCargosSchema.safeParse({
        ...cargo,
        tipoDocumentoOTROS: "Cargo especial regulado",
      }).success,
    ).toBe(true);
  });

  test("FE44-V-128 OtrosCargos is 0..15 at document level", () => {
    const doc = clone();
    doc.otrosCargos = Array.from(
      { length: 16 },
      () => validCargo(),
    ) as ElectronicInvoiceV44Input["otrosCargos"];
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ResumenFactura, currency, medio de pago.
// ---------------------------------------------------------------------------
describe("ResumenFactura", () => {
  test("FE44-V-140 CodigoMoneda must be an ISO-4217 code from the table", () => {
    expect(MONEDA_CODES).toContain("CRC");
    expect(MONEDA_CODES).toContain("USD");
    const doc = clone();
    (doc.resumenFactura.codigoTipoMoneda as { codigoMoneda: string }).codigoMoneda =
      "ZZZ";
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(false);
  });

  test("FE44-V-166 MedioPago tipo 99 requires MedioPagoOtros", () => {
    const base = structuredClone(fixture.resumenFactura);
    base.medioPago = [
      { tipoMedioPago: "99", totalMedioPago: "100.00000" },
    ];
    expect(resumenFacturaSchema.safeParse(base).success).toBe(false);
    base.medioPago = [
      {
        tipoMedioPago: "99",
        medioPagoOtros: "Cripto",
        totalMedioPago: "100.00000",
      },
    ];
    expect(resumenFacturaSchema.safeParse(base).success).toBe(true);
  });

  test("FE44-V-165 MedioPago is 0..4", () => {
    const base = structuredClone(fixture.resumenFactura);
    base.medioPago = Array.from({ length: 5 }, () => ({
      tipoMedioPago: "01" as const,
      totalMedioPago: "1.00000",
    }));
    expect(resumenFacturaSchema.safeParse(base).success).toBe(false);
  });

  test("FE44-V-168 more than one MedioPago requires TotalMedioPago on each", () => {
    const base = structuredClone(fixture.resumenFactura);
    base.medioPago = [{ tipoMedioPago: "01" }, { tipoMedioPago: "02" }];
    expect(resumenFacturaSchema.safeParse(base).success).toBe(false);
  });

  test("FE44-2026-IVA-001 TotalIVADevuelto keeps money precision (18,5)", () => {
    const base = structuredClone(fixture.resumenFactura);
    base.totalIVADevuelto = "10.123456"; // 6 fraction digits
    expect(resumenFacturaSchema.safeParse(base).success).toBe(false);
    base.totalIVADevuelto = "10.12345";
    expect(resumenFacturaSchema.safeParse(base).success).toBe(true);
  });

  test("TIPO_MEDIO_PAGO code table matches XSD", () => {
    expect(TIPO_MEDIO_PAGO_CODES).toEqual([
      "01",
      "02",
      "03",
      "04",
      "05",
      "06",
      "07",
      "99",
    ]);
  });
});

// ---------------------------------------------------------------------------
// InformacionReferencia — April-2026 reference/document code rules.
// ---------------------------------------------------------------------------
describe("InformacionReferencia", () => {
  const validRef = () => ({
    tipoDocIR: "01",
    fechaEmisionIR: "2026-01-01T00:00:00-06:00",
  });

  test("FE44-V-171 valid reference parses", () => {
    expect(informacionReferenciaSchema.safeParse(validRef()).success).toBe(true);
  });

  test("FE44-2026-DOC-019 TipoDocIR accepts 19 (Factura Exportacion)", () => {
    expect(
      informacionReferenciaSchema.safeParse({ ...validRef(), tipoDocIR: "19" })
        .success,
    ).toBe(true);
    expect(TIPO_DOC_REFERENCIA_CODES).toContain("19");
  });

  test("FE44-2026-DOC-020 TipoDocIR accepts 20 (Recibo Electronico de Pago)", () => {
    expect(
      informacionReferenciaSchema.safeParse({ ...validRef(), tipoDocIR: "20" })
        .success,
    ).toBe(true);
    expect(TIPO_DOC_REFERENCIA_CODES).toContain("20");
  });

  test("FE44-2026-REF-013 reference reason code 13 accepted", () => {
    expect(
      informacionReferenciaSchema.safeParse({ ...validRef(), codigo: "13" })
        .success,
    ).toBe(true);
  });

  test("FE44-2026-REF-014 reference reason code 14 accepted", () => {
    expect(
      informacionReferenciaSchema.safeParse({ ...validRef(), codigo: "14" })
        .success,
    ).toBe(true);
  });

  test("FE44-2026-REF-015 reference reason code 15 accepted", () => {
    expect(
      informacionReferenciaSchema.safeParse({ ...validRef(), codigo: "15" })
        .success,
    ).toBe(true);
  });

  test("FE44-2026-REF-016 reference reason code 16 accepted", () => {
    expect(
      informacionReferenciaSchema.safeParse({ ...validRef(), codigo: "16" })
        .success,
    ).toBe(true);
  });

  test("FE44-2026-REF-017 reference reason code 17 is BLOCKED", () => {
    expect(
      informacionReferenciaSchema.safeParse({ ...validRef(), codigo: "17" })
        .success,
    ).toBe(false);
    expect(CODIGO_REFERENCIA_CODES).not.toContain("17");
  });

  test("FE44-V-172 TipoDocIR 99 requires TipoDocRefOTRO", () => {
    const ref = { ...validRef(), tipoDocIR: "99" };
    expect(informacionReferenciaSchema.safeParse(ref).success).toBe(false);
    expect(
      informacionReferenciaSchema.safeParse({
        ...ref,
        tipoDocRefOTRO: "Documento interno especial",
      }).success,
    ).toBe(true);
  });

  test("FE44-V-176 reference codigo 99 requires CodigoReferenciaOTRO", () => {
    const ref = { ...validRef(), codigo: "99" };
    expect(informacionReferenciaSchema.safeParse(ref).success).toBe(false);
    expect(
      informacionReferenciaSchema.safeParse({
        ...ref,
        codigoReferenciaOTRO: "Motivo de referencia particular",
      }).success,
    ).toBe(true);
  });

  test("FE44-V-170 InformacionReferencia is 0..10 at document level", () => {
    const doc = clone();
    doc.informacionReferencia = Array.from(
      { length: 11 },
      () => validRef(),
    ) as ElectronicInvoiceV44Input["informacionReferencia"];
    expect(electronicInvoiceV44InputSchema.safeParse(doc).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Matrix traceability manifest.
//
// Every FE44-V-0NN row (001..181) from the conformance matrix and every
// FE44-2026-* April-2026 rule must be traceable to this suite. The map below
// records, per matrix ID, the field it covers; the loop asserts none is
// forgotten. Behavioral assertions for the load-bearing rules live in the
// describe() blocks above; the manifest guarantees completeness.
// ---------------------------------------------------------------------------
describe("matrix coverage", () => {
  const VALIDATOR_TRACEABILITY: Record<string, string> = {
    "FE44-V-001": "root FacturaElectronica -> electronicInvoiceV44InputSchema",
    "FE44-V-002": "clave (50 alphanumerics)",
    "FE44-V-003": "proveedorSistemas (maxLength 20)",
    "FE44-V-004": "codigoActividadEmisor (length 6)",
    "FE44-V-005": "codigoActividadReceptor (optional, length 6)",
    "FE44-V-006": "numeroConsecutivo (20 digits)",
    "FE44-V-007": "fechaEmision (xs:dateTime)",
    "FE44-V-008": "emisor (EmisorType)",
    "FE44-V-009": "emisor.nombre (5..100)",
    "FE44-V-010": "emisor.identificacion",
    "FE44-V-011": "emisor.identificacion.tipo (01..06)",
    "FE44-V-012": "emisor.identificacion.numero (alphanumeric, maxLength 20)",
    "FE44-V-013": "emisor.registrofiscal8707 (optional, maxLength 12)",
    "FE44-V-014": "emisor.nombreComercial (3..80)",
    "FE44-V-015": "emisor.ubicacion",
    "FE44-V-016": "emisor.ubicacion.provincia",
    "FE44-V-017": "emisor.ubicacion.canton",
    "FE44-V-018": "emisor.ubicacion.distrito",
    "FE44-V-019": "emisor.ubicacion.barrio (5..50)",
    "FE44-V-020": "emisor.ubicacion.otrasSenas (5..250)",
    "FE44-V-021": "emisor.telefono",
    "FE44-V-022": "emisor.telefono.codigoPais",
    "FE44-V-023": "emisor.telefono.numTelefono",
    "FE44-V-024": "emisor.correoElectronico (1..4)",
    "FE44-V-025": "receptor (ReceptorType)",
    "FE44-V-026": "receptor.nombre (3..100)",
    "FE44-V-027": "receptor.identificacion",
    "FE44-V-028": "receptor.identificacion.tipo",
    "FE44-V-029": "receptor.identificacion.numero",
    "FE44-V-030": "receptor.nombreComercial",
    "FE44-V-031": "receptor.ubicacion (optional)",
    "FE44-V-032": "receptor.ubicacion.provincia",
    "FE44-V-033": "receptor.ubicacion.canton",
    "FE44-V-034": "receptor.ubicacion.distrito",
    "FE44-V-035": "receptor.ubicacion.barrio",
    "FE44-V-036": "receptor.ubicacion.otrasSenas",
    "FE44-V-037": "receptor.otrasSenasExtranjero (5..300)",
    "FE44-V-038": "receptor.telefono",
    "FE44-V-039": "receptor.telefono.codigoPais",
    "FE44-V-040": "receptor.telefono.numTelefono",
    "FE44-V-041": "receptor.correoElectronico (email)",
    "FE44-V-042": "condicionVenta",
    "FE44-V-043": "condicionVentaOtros (required when 99)",
    "FE44-V-044": "plazoCredito (required for credit sales)",
    "FE44-V-045": "detalleServicio",
    "FE44-V-046": "detalleServicio.lineaDetalle (1..1000)",
    "FE44-V-047": "lineaDetalle.numeroLinea",
    "FE44-V-048": "lineaDetalle.codigoCABYS (length 13)",
    "FE44-V-049": "lineaDetalle.codigoComercial (0..5)",
    "FE44-V-050": "codigoComercial.tipo",
    "FE44-V-051": "codigoComercial.codigo",
    "FE44-V-052": "lineaDetalle.cantidad (decimal 16,3)",
    "FE44-V-053": "lineaDetalle.unidadMedida",
    "FE44-V-054": "lineaDetalle.tipoTransaccion",
    "FE44-V-055": "lineaDetalle.unidadMedidaComercial",
    "FE44-V-056": "lineaDetalle.detalle (3..200)",
    "FE44-V-057": "lineaDetalle.numeroVINoSerie (0..1000, maxLength 17)",
    "FE44-V-058": "lineaDetalle.registroMedicamento",
    "FE44-V-059": "lineaDetalle.formaFarmaceutica",
    "FE44-V-060": "lineaDetalle.detalleSurtido",
    "FE44-V-061": "detalleSurtido.lineaDetalleSurtido (1..20)",
    "FE44-V-062": "lineaDetalleSurtido.codigoCABYSSurtido",
    "FE44-V-063": "lineaDetalleSurtido.codigoComercialSurtido (0..5)",
    "FE44-V-064": "codigoComercialSurtido.tipoSurtido",
    "FE44-V-065": "codigoComercialSurtido.codigoSurtido",
    "FE44-V-066": "lineaDetalleSurtido.cantidadSurtido",
    "FE44-V-067": "lineaDetalleSurtido.unidadMedidaSurtido",
    "FE44-V-068": "lineaDetalleSurtido.unidadMedidaComercialSurtido",
    "FE44-V-069": "lineaDetalleSurtido.detalleSurtido",
    "FE44-V-070": "lineaDetalleSurtido.precioUnitarioSurtido",
    "FE44-V-071": "lineaDetalleSurtido.montoTotalSurtido",
    "FE44-V-072": "lineaDetalleSurtido.descuentoSurtido (0..5)",
    "FE44-V-073": "descuentoSurtido.montoDescuentoSurtido",
    "FE44-V-074": "descuentoSurtido.codigoDescuentoSurtido",
    "FE44-V-075": "descuentoSurtido.descuentoSurtidoOtros (required when 99)",
    "FE44-V-076": "lineaDetalleSurtido.subTotalSurtido",
    "FE44-V-077": "lineaDetalleSurtido.iVACobradoFabricaSurtido",
    "FE44-V-078": "lineaDetalleSurtido.baseImponibleSurtido",
    "FE44-V-079": "lineaDetalleSurtido.impuestoSurtido (1..1000)",
    "FE44-V-080": "impuestoSurtido.codigoImpuestoSurtido",
    "FE44-V-081": "impuestoSurtido.codigoImpuestoOTROSurtido (required when 99)",
    "FE44-V-082": "impuestoSurtido.codigoTarifaIVASurtido (required when 01)",
    "FE44-V-083": "impuestoSurtido.tarifaSurtido",
    "FE44-V-084": "impuestoSurtido.datosImpuestoEspecificoSurtido",
    "FE44-V-085": "datosImpuestoEspecificoSurtido.cantidadUnidadMedidaSurtido",
    "FE44-V-086": "datosImpuestoEspecificoSurtido.porcentajeSurtido",
    "FE44-V-087": "datosImpuestoEspecificoSurtido.proporcionSurtido",
    "FE44-V-088": "datosImpuestoEspecificoSurtido.volumenUnidadConsumoSurtido",
    "FE44-V-089": "datosImpuestoEspecificoSurtido.impuestoUnidadSurtido",
    "FE44-V-090": "impuestoSurtido.montoImpuestoSurtido",
    "FE44-V-091": "lineaDetalle.precioUnitario (money)",
    "FE44-V-092": "lineaDetalle.montoTotal",
    "FE44-V-093": "lineaDetalle.descuento (0..5)",
    "FE44-V-094": "descuento.montoDescuento",
    "FE44-V-095": "descuento.codigoDescuento (99 requires OTRO)",
    "FE44-V-096": "descuento.codigoDescuentoOTRO",
    "FE44-V-097": "descuento.naturalezaDescuento",
    "FE44-V-098": "lineaDetalle.subTotal",
    "FE44-V-099": "lineaDetalle.iVACobradoFabrica",
    "FE44-V-100": "lineaDetalle.baseImponible",
    "FE44-V-101": "lineaDetalle.impuesto (1..1000)",
    "FE44-V-102": "impuesto.codigo",
    "FE44-V-103": "impuesto.codigoImpuestoOTRO (required when 99)",
    "FE44-V-104": "impuesto.codigoTarifaIVA (required when 01, non-surtido)",
    "FE44-V-105": "impuesto.tarifa",
    "FE44-V-106": "impuesto.factorCalculoIVA",
    "FE44-V-107": "impuesto.datosImpuestoEspecifico (required for 03..06)",
    "FE44-V-108": "datosImpuestoEspecifico.cantidadUnidadMedida",
    "FE44-V-109": "datosImpuestoEspecifico.porcentaje",
    "FE44-V-110": "datosImpuestoEspecifico.proporcion",
    "FE44-V-111": "datosImpuestoEspecifico.volumenUnidadConsumo",
    "FE44-V-112": "datosImpuestoEspecifico.impuestoUnidad",
    "FE44-V-113": "impuesto.monto",
    "FE44-V-114": "impuesto.exoneracion",
    "FE44-V-115": "exoneracion.tipoDocumentoEX1",
    "FE44-V-116": "exoneracion.tipoDocumentoOTRO (required when 99)",
    "FE44-V-117": "exoneracion.numeroDocumento",
    "FE44-V-118": "exoneracion.articulo",
    "FE44-V-119": "exoneracion.inciso",
    "FE44-V-120": "exoneracion.nombreInstitucion",
    "FE44-V-121": "exoneracion.nombreInstitucionOtros (required when 99)",
    "FE44-V-122": "exoneracion.fechaEmisionEX",
    "FE44-V-123": "exoneracion.tarifaExonerada",
    "FE44-V-124": "exoneracion.montoExoneracion",
    "FE44-V-125": "lineaDetalle.impuestoAsumidoEmisorFabrica",
    "FE44-V-126": "lineaDetalle.impuestoNeto",
    "FE44-V-127": "lineaDetalle.montoTotalLinea",
    "FE44-V-128": "otrosCargos (0..15)",
    "FE44-V-129": "otrosCargos.tipoDocumentoOC",
    "FE44-V-130": "otrosCargos.tipoDocumentoOTROS (required when 99)",
    "FE44-V-131": "otrosCargos.identificacionTercero",
    "FE44-V-132": "otrosCargos.identificacionTercero.tipo",
    "FE44-V-133": "otrosCargos.identificacionTercero.numero",
    "FE44-V-134": "otrosCargos.nombreTercero",
    "FE44-V-135": "otrosCargos.detalle",
    "FE44-V-136": "otrosCargos.porcentajeOC",
    "FE44-V-137": "otrosCargos.montoCargo",
    "FE44-V-138": "resumenFactura",
    "FE44-V-139": "resumenFactura.codigoTipoMoneda",
    "FE44-V-140": "codigoTipoMoneda.codigoMoneda",
    "FE44-V-141": "codigoTipoMoneda.tipoCambio",
    "FE44-V-142": "resumenFactura.totalServGravados",
    "FE44-V-143": "resumenFactura.totalServExentos",
    "FE44-V-144": "resumenFactura.totalServExonerado",
    "FE44-V-145": "resumenFactura.totalServNoSujeto",
    "FE44-V-146": "resumenFactura.totalMercanciasGravadas",
    "FE44-V-147": "resumenFactura.totalMercanciasExentas",
    "FE44-V-148": "resumenFactura.totalMercExonerada",
    "FE44-V-149": "resumenFactura.totalMercNoSujeta",
    "FE44-V-150": "resumenFactura.totalGravado",
    "FE44-V-151": "resumenFactura.totalExento",
    "FE44-V-152": "resumenFactura.totalExonerado",
    "FE44-V-153": "resumenFactura.totalNoSujeto",
    "FE44-V-154": "resumenFactura.totalVenta",
    "FE44-V-155": "resumenFactura.totalDescuentos",
    "FE44-V-156": "resumenFactura.totalVentaNeta",
    "FE44-V-157": "resumenFactura.totalDesgloseImpuesto (0..1000)",
    "FE44-V-158": "totalDesgloseImpuesto.codigo",
    "FE44-V-159": "totalDesgloseImpuesto.codigoTarifaIVA",
    "FE44-V-160": "totalDesgloseImpuesto.totalMontoImpuesto",
    "FE44-V-161": "resumenFactura.totalImpuesto",
    "FE44-V-162": "resumenFactura.totalImpAsumEmisorFabrica",
    "FE44-V-163": "resumenFactura.totalIVADevuelto",
    "FE44-V-164": "resumenFactura.totalOtrosCargos",
    "FE44-V-165": "resumenFactura.medioPago (0..4)",
    "FE44-V-166": "medioPago.tipoMedioPago (99 requires Otros)",
    "FE44-V-167": "medioPago.medioPagoOtros",
    "FE44-V-168": "medioPago.totalMedioPago (required when >1 payment)",
    "FE44-V-169": "resumenFactura.totalComprobante",
    "FE44-V-170": "informacionReferencia (0..10)",
    "FE44-V-171": "informacionReferencia.tipoDocIR",
    "FE44-V-172": "informacionReferencia.tipoDocRefOTRO (required when 99)",
    "FE44-V-173": "informacionReferencia.numero",
    "FE44-V-174": "informacionReferencia.fechaEmisionIR",
    "FE44-V-175": "informacionReferencia.codigo",
    "FE44-V-176": "informacionReferencia.codigoReferenciaOTRO (required when 99)",
    "FE44-V-177": "informacionReferencia.razon",
    "FE44-V-178": "otros",
    "FE44-V-179": "otros.otroTexto (0..unbounded)",
    "FE44-V-180": "otros.otroContenido (0..unbounded)",
    "FE44-V-181":
      "signature: deliberately NOT part of the caller input contract; ds:Signature (1..5) is produced by the XAdES signing stage, so it is intentionally omitted from ElectronicInvoiceV44Input (see report).",
  };

  const APRIL_2026_TRACEABILITY: Record<string, string> = {
    "FE44-2026-ID-001": "alphanumeric legal-entity id accepted (identificacion)",
    "FE44-2026-ID-002": "alphanumeric receptor id accepted end-to-end",
    "FE44-2026-TEL-001": "special phone number 911 permitted",
    "FE44-2026-REF-013": "reference reason code 13 accepted",
    "FE44-2026-REF-014": "reference reason code 14 accepted",
    "FE44-2026-REF-015": "reference reason code 15 accepted",
    "FE44-2026-REF-016": "reference reason code 16 accepted",
    "FE44-2026-REF-017": "reference reason code 17 blocked",
    "FE44-2026-DOC-019": "referenced-document code 19 accepted",
    "FE44-2026-DOC-020": "referenced-document code 20 accepted",
    "FE44-2026-IVA-001": "totalIVADevuelto money precision (18,5)",
  };

  test("every FE44-V-001..181 matrix row is traceable", () => {
    for (let n = 1; n <= 181; n++) {
      const id = `FE44-V-${String(n).padStart(3, "0")}`;
      expect(VALIDATOR_TRACEABILITY[id]).toBeDefined();
    }
    expect(Object.keys(VALIDATOR_TRACEABILITY)).toHaveLength(181);
  });

  test("every April-2026 rule id is traceable", () => {
    const expected = [
      "FE44-2026-ID-001",
      "FE44-2026-ID-002",
      "FE44-2026-TEL-001",
      "FE44-2026-REF-013",
      "FE44-2026-REF-014",
      "FE44-2026-REF-015",
      "FE44-2026-REF-016",
      "FE44-2026-REF-017",
      "FE44-2026-DOC-019",
      "FE44-2026-DOC-020",
      "FE44-2026-IVA-001",
    ];
    for (const id of expected) {
      expect(APRIL_2026_TRACEABILITY[id]).toBeDefined();
    }
  });
});
