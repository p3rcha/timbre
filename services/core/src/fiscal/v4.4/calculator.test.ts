import { describe, expect, test } from "bun:test";

import fixtureDocument from "../../../test/fixtures/fiscal/fe-complete.json";
import {
  electronicInvoiceV44InputSchema,
  type ElectronicInvoiceV44Input,
  type LineaDetalle,
} from "./invoice-schema";
import {
  calculateInvoice,
  ExpectedTotalMismatchError,
  MissingServiceClassificationError,
  IvaMontoMismatchError,
  type CalculatedElectronicInvoiceV44,
} from "./calculator";

/**
 * calculation tables.
 *
 * Every assertion below uses an exact decimal-string result, hand-computed
 * from the matrix Calculation column (docs/fiscal/fe-v4.4-conformance-matrix.md)
 * and cross-checked against the fe-complete.json fixture's self-consistent
 * line-level values and tax desglose. Money output is always 5 fraction digits
 * (DecimalDineroType: totalDigits=18, fractionDigits=5).
 */

// ---------------------------------------------------------------------------
// Input builders (schema-valid shapes; the calculator recomputes every derived
// field, so the placeholder derived values here are intentionally ignored).
// ---------------------------------------------------------------------------

const IVA13 = () => ({
  codigo: "01" as const,
  codigoTarifaIVA: "08" as const,
  tarifa: "13.00",
  monto: "0.00000",
});

function makeLine(o: Partial<LineaDetalle> & { numeroLinea?: number } = {}) {
  const line: Record<string, unknown> = {
    numeroLinea: o.numeroLinea ?? 1,
    codigoCABYS: "8399000000000",
    cantidad: o.cantidad ?? "1.000",
    unidadMedida: "Unid",
    detalle: "Linea de prueba para el calculo autoritativo",
    precioUnitario: o.precioUnitario ?? "1000.00000",
    montoTotal: "0.00000",
    subTotal: "0.00000",
    baseImponible: "0.00000",
    impuesto: o.impuesto ?? [{ ...IVA13(), monto: "130.00000" }],
    impuestoAsumidoEmisorFabrica: o.impuestoAsumidoEmisorFabrica ?? "0.00000",
    impuestoNeto: "0.00000",
    montoTotalLinea: "0.00000",
  };
  if (o.descuento) line.descuento = o.descuento;
  if (o.esServicio !== undefined) line.esServicio = o.esServicio;
  if (o.iVACobradoFabrica) line.iVACobradoFabrica = o.iVACobradoFabrica;
  if (o.detalleSurtido) line.detalleSurtido = o.detalleSurtido;
  return line as unknown as LineaDetalle;
}

function baseInput(lines: LineaDetalle[]): ElectronicInvoiceV44Input {
  const input = structuredClone(fixtureDocument) as ElectronicInvoiceV44Input;
  input.detalleServicio = { lineaDetalle: lines };
  delete (input as { otrosCargos?: unknown }).otrosCargos;
  delete (input as { expectedTotal?: unknown }).expectedTotal;
  return input;
}

function lineByNumero(result: CalculatedElectronicInvoiceV44, n: number) {
  const line = result.lines.find((l) => l.numeroLinea === n);
  if (!line) throw new Error(`missing line ${n}`);
  return line;
}

// ---------------------------------------------------------------------------
// Line-level formulas
// ---------------------------------------------------------------------------
describe("line-level calculation", () => {
  test("MontoTotal = cantidad x precioUnitario; SubTotal = montoTotal - descuento", () => {
    const input = baseInput([
      makeLine({
        cantidad: "2.000",
        precioUnitario: "50000.00000",
        descuento: [{ montoDescuento: "5000.00000", codigoDescuento: "01" }],
        impuesto: [{ ...IVA13(), monto: "12350.00000" }],
        esServicio: true,
      }),
    ]);
    const line = lineByNumero(calculateInvoice(input), 1);
    expect(line.montoTotal).toBe("100000.00000");
    expect(line.subTotal).toBe("95000.00000");
    expect(line.baseImponible).toBe("95000.00000");
    expect(line.impuestoNeto).toBe("12350.00000");
    expect(line.montoTotalLinea).toBe("107350.00000");
  });

  test("BaseImponible adds specific tax (04) under IVA; ImpuestoNeto sums line taxes", () => {
    const input = baseInput([
      makeLine({
        cantidad: "1.000",
        precioUnitario: "1000.00000",
        impuesto: [
          {
            codigo: "04",
            tarifa: "10.00",
            monto: "100.00000",
            datosImpuestoEspecifico: {
              cantidadUnidadMedida: "1.00",
              impuestoUnidad: "100.00000",
            },
          },
          { ...IVA13(), monto: "143.00000" },
        ],
        esServicio: false,
      }),
    ]);
    const line = lineByNumero(calculateInvoice(input), 1);
    expect(line.subTotal).toBe("1000.00000");
    expect(line.baseImponible).toBe("1100.00000"); // 1000 + specific 100
    expect(line.impuestoNeto).toBe("243.00000"); // 100 + 143
    expect(line.montoTotalLinea).toBe("1243.00000");
  });

  test("specific tax without IVA does NOT inflate BaseImponible", () => {
    const input = baseInput([
      makeLine({
        cantidad: "2.000",
        precioUnitario: "5000.00000",
        impuesto: [
          {
            codigo: "04",
            tarifa: "10.00",
            monto: "500.00000",
            datosImpuestoEspecifico: {
              cantidadUnidadMedida: "2.00",
              impuestoUnidad: "250.00000",
            },
          },
        ],
        esServicio: false,
      }),
    ]);
    const line = lineByNumero(calculateInvoice(input), 1);
    expect(line.baseImponible).toBe("10000.00000"); // == subTotal, no IVA present
    expect(line.impuestoNeto).toBe("500.00000");
  });

  test("Exoneration reduces ImpuestoNeto (fully exonerated => 0)", () => {
    const input = baseInput([
      makeLine({
        cantidad: "1.000",
        precioUnitario: "8000000.00000",
        impuesto: [
          {
            ...IVA13(),
            monto: "1040000.00000",
            exoneracion: {
              tipoDocumentoEX1: "03",
              numeroDocumento: "EX-2026-000123",
              nombreInstitucion: "03",
              fechaEmisionEX: "2026-01-15T00:00:00-06:00",
              tarifaExonerada: "13.00",
              montoExoneracion: "1040000.00000",
            },
          },
        ],
        esServicio: false,
      }),
    ]);
    const result = calculateInvoice(input);
    const line = lineByNumero(result, 1);
    expect(line.impuestoNeto).toBe("0.00000");
    expect(line.montoTotalLinea).toBe("8000000.00000");
    expect(line.status).toBe("exonerado");
    expect(result.resumen.totalImpuesto).toBe("0.00000");
    expect(result.resumen.totalExonerado).toBe("8000000.00000");
  });

  test("Issuer-assumed tax reduces ImpuestoNeto and reports TotalImpAsumEmisorFabrica", () => {
    const input = baseInput([
      makeLine({
        cantidad: "1.000",
        precioUnitario: "1000.00000",
        impuesto: [{ ...IVA13(), monto: "130.00000" }],
        impuestoAsumidoEmisorFabrica: "130.00000",
        esServicio: false,
      }),
    ]);
    const result = calculateInvoice(input);
    const line = lineByNumero(result, 1);
    expect(line.impuestoNeto).toBe("0.00000");
    expect(result.resumen.totalImpAsumEmisorFabrica).toBe("130.00000");
    // Assumed tax is not charged to the buyer.
    expect(result.resumen.totalComprobante).toBe("1000.00000");
  });

  test("Factory-collected IVA code 02 treats the product as exempt with a warning", () => {
    const input = baseInput([
      makeLine({
        cantidad: "1.000",
        precioUnitario: "1000.00000",
        iVACobradoFabrica: "02",
        impuesto: [{ ...IVA13(), monto: "130.00000" }],
        esServicio: false,
      }),
    ]);
    const result = calculateInvoice(input);
    const line = lineByNumero(result, 1);
    expect(line.status).toBe("exento");
    expect(
      result.warnings.some((w) => w.code === "IVA_COBRADO_FABRICA_EXENTO"),
    ).toBe(true);
  });

  test("MontoTotal rounds HALF_UP to 5 fraction digits", () => {
    // 1.005 x 1.005 = 1.010025 -> 6th digit is 5 -> HALF_UP -> 1.01003
    const input = baseInput([
      makeLine({
        cantidad: "1.005",
        precioUnitario: "1.00500",
        impuesto: [{ ...IVA13(), monto: "0.13130" }],
        esServicio: false,
      }),
    ]);
    const line = lineByNumero(calculateInvoice(input), 1);
    expect(line.montoTotal).toBe("1.01003");
  });
});

// ---------------------------------------------------------------------------
// Sequential (compounding) discounts
// ---------------------------------------------------------------------------
describe("sequential discounts", () => {
  test("SubTotal subtracts every discount; base compounds on prior discount", () => {
    const input = baseInput([
      makeLine({
        cantidad: "1.000",
        precioUnitario: "1000.00000",
        descuento: [
          { montoDescuento: "300.00000", codigoDescuento: "01" },
          { montoDescuento: "300.00000", codigoDescuento: "02" },
        ],
        impuesto: [{ ...IVA13(), monto: "52.00000" }],
        esServicio: false,
      }),
    ]);
    const result = calculateInvoice(input);
    const line = lineByNumero(result, 1);
    expect(line.subTotal).toBe("400.00000");
    expect(result.resumen.totalDescuentos).toBe("600.00000");
  });

  test("Warns when a discount exceeds the running (compounded) base", () => {
    const input = baseInput([
      makeLine({
        cantidad: "1.000",
        precioUnitario: "1000.00000",
        descuento: [
          { montoDescuento: "800.00000", codigoDescuento: "01" },
          { montoDescuento: "300.00000", codigoDescuento: "02" },
        ],
        // tarifa 0.00 sidesteps the IVA monto/baseImponible invariant, which
        // is not what this test is about: two discounts totalling more than
        // the gross drive baseImponible negative here, and this file's `money`
        // fields (and real invoices) are never negative.
        impuesto: [{ codigo: "01", codigoTarifaIVA: "08", tarifa: "0.00", monto: "0.00000" }],
        esServicio: false,
      }),
    ]);
    const warnings = calculateInvoice(input).warnings;
    expect(warnings.some((w) => w.code === "DISCOUNT_EXCEEDS_BASE")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Surtido (bundle) aggregation
// ---------------------------------------------------------------------------
describe("surtido bundle aggregation", () => {
  const surtidoLine = () =>
    makeLine({
      numeroLinea: 1,
      cantidad: "1.000",
      precioUnitario: "20000.00000",
      impuesto: [{ codigo: "01", monto: "1670.00000" }],
      esServicio: false,
      detalleSurtido: {
        lineaDetalleSurtido: [
          {
            codigoCABYSSurtido: "2310100000000",
            cantidadSurtido: "1.000",
            unidadMedidaSurtido: "Unid",
            detalleSurtido: "Producto A incluido en el combo",
            precioUnitarioSurtido: "10000.00000",
            montoTotalSurtido: "10000.00000",
            descuentoSurtido: [
              { montoDescuentoSurtido: "1000.00000", codigoDescuentoSurtido: "01" },
            ],
            subTotalSurtido: "9000.00000",
            baseImponibleSurtido: "9000.00000",
            impuestoSurtido: [
              {
                codigoImpuestoSurtido: "01",
                codigoTarifaIVASurtido: "08",
                tarifaSurtido: "13.00",
                montoImpuestoSurtido: "1170.00000",
              },
            ],
          },
          {
            codigoCABYSSurtido: "2310100000001",
            cantidadSurtido: "2.000",
            unidadMedidaSurtido: "L",
            detalleSurtido: "Producto B con impuesto especifico",
            precioUnitarioSurtido: "5000.00000",
            montoTotalSurtido: "10000.00000",
            subTotalSurtido: "10000.00000",
            baseImponibleSurtido: "10000.00000",
            impuestoSurtido: [
              {
                codigoImpuestoSurtido: "04",
                tarifaSurtido: "10.00",
                datosImpuestoEspecificoSurtido: {
                  cantidadUnidadMedidaSurtido: "2.00",
                  impuestoUnidadSurtido: "250.00000",
                },
                montoImpuestoSurtido: "500.00000",
              },
            ],
          },
        ],
      },
    } as Partial<LineaDetalle>);

  test("Line totals aggregate from surtido components", () => {
    const result = calculateInvoice(baseInput([surtidoLine()]));
    const line = lineByNumero(result, 1);
    expect(line.montoTotal).toBe("20000.00000"); // 10000 + 10000
    expect(line.subTotal).toBe("19000.00000"); // 9000 + 10000
    expect(line.baseImponible).toBe("19000.00000"); // 9000 + 10000
    expect(line.impuestoNeto).toBe("1670.00000"); // 1170 + 500
    expect(line.montoTotalLinea).toBe("20670.00000");
  });

  test("Component derived fields are computed", () => {
    const result = calculateInvoice(baseInput([surtidoLine()]));
    const line = lineByNumero(result, 1);
    expect(line.surtido?.[0]?.montoTotalSurtido).toBe("10000.00000");
    expect(line.surtido?.[0]?.subTotalSurtido).toBe("9000.00000");
    expect(line.surtido?.[0]?.baseImponibleSurtido).toBe("9000.00000");
    expect(line.surtido?.[1]?.subTotalSurtido).toBe("10000.00000");
  });

  test("Desglose splits surtido component taxes by their own code", () => {
    const result = calculateInvoice(baseInput([surtidoLine()]));
    const byKey = Object.fromEntries(
      result.resumen.totalDesgloseImpuesto.map((d) => [
        `${d.codigo}${d.codigoTarifaIVA ?? ""}`,
        d.totalMontoImpuesto,
      ]),
    );
    expect(byKey["0108"]).toBe("1170.00000");
    expect(byKey["04"]).toBe("500.00000");
    expect(result.resumen.totalImpuesto).toBe("1670.00000");
  });
});

// ---------------------------------------------------------------------------
// ResumenFactura, other charges, exchange rate
// ---------------------------------------------------------------------------
describe("summary aggregation", () => {
  test("Service vs goods split; buckets use gross montoTotal", () => {
    const input = baseInput([
      makeLine({
        numeroLinea: 1,
        cantidad: "2.000",
        precioUnitario: "50000.00000",
        descuento: [{ montoDescuento: "5000.00000", codigoDescuento: "01" }],
        impuesto: [{ ...IVA13(), monto: "12350.00000" }],
        esServicio: true,
      }),
      makeLine({
        numeroLinea: 2,
        cantidad: "1.000",
        precioUnitario: "1000.00000",
        impuesto: [{ ...IVA13(), monto: "130.00000" }],
        esServicio: false,
      }),
    ]);
    const r = calculateInvoice(input).resumen;
    expect(r.totalServGravados).toBe("100000.00000"); // gross
    expect(r.totalMercanciasGravadas).toBe("1000.00000");
    expect(r.totalGravado).toBe("101000.00000");
    expect(r.totalVenta).toBe("101000.00000");
    expect(r.totalDescuentos).toBe("5000.00000");
    expect(r.totalVentaNeta).toBe("96000.00000");
    expect(r.totalImpuesto).toBe("12480.00000");
    expect(r.totalComprobante).toBe("108480.00000");
  });

  test("OtrosCargos add to TotalComprobante", () => {
    const input = baseInput([
      makeLine({
        cantidad: "1.000",
        precioUnitario: "1000.00000",
        impuesto: [{ ...IVA13(), monto: "130.00000" }],
        esServicio: false,
      }),
    ]);
    input.otrosCargos = [
      { tipoDocumentoOC: "01", detalle: "Transporte", montoCargo: "5000.00000" },
      { tipoDocumentoOC: "01", detalle: "Administrativo", montoCargo: "3000.00000" },
    ];
    const r = calculateInvoice(input).resumen;
    expect(r.totalOtrosCargos).toBe("8000.00000");
    // 1000 (neta) + 130 (iva) + 8000 (cargos) = 9130
    expect(r.totalComprobante).toBe("9130.00000");
  });

  test("Exchange rate is echoed; totals stay in the document currency", () => {
    const input = baseInput([
      makeLine({
        cantidad: "1.000",
        precioUnitario: "100.00000",
        impuesto: [{ ...IVA13(), monto: "13.00000" }],
        esServicio: false,
      }),
    ]);
    input.resumenFactura.codigoTipoMoneda = {
      codigoMoneda: "USD",
      tipoCambio: "510.00000",
    };
    const r = calculateInvoice(input).resumen;
    expect(r.codigoTipoMoneda.codigoMoneda).toBe("USD");
    expect(r.codigoTipoMoneda.tipoCambio).toBe("510.00000");
    // Not multiplied by the rate:
    expect(r.totalComprobante).toBe("113.00000");
  });
});

// ---------------------------------------------------------------------------
// Boundaries
// ---------------------------------------------------------------------------
describe("boundaries", () => {
  test("Zero invoice", () => {
    const input = baseInput([
      makeLine({
        cantidad: "0.000",
        precioUnitario: "0.00000",
        impuesto: [{ ...IVA13(), monto: "0.00000" }],
        esServicio: false,
      }),
    ]);
    const r = calculateInvoice(input).resumen;
    expect(r.totalVenta).toBe("0.00000");
    expect(r.totalComprobante).toBe("0.00000");
  });

  test("Large values within 18 total digits keep full precision", () => {
    const input = baseInput([
      makeLine({
        cantidad: "1.000",
        precioUnitario: "9999999999999.00000",
        // monto is baseImponible (== precioUnitario here) x 13% exactly, so
        // this satisfies the IVA monto/baseImponible invariant.
        impuesto: [{ ...IVA13(), monto: "1299999999999.87000" }],
        esServicio: false,
      }),
    ]);
    const line = lineByNumero(calculateInvoice(input), 1);
    expect(line.montoTotal).toBe("9999999999999.00000");
  });
});

// ---------------------------------------------------------------------------
// expectedTotal safety check
// ---------------------------------------------------------------------------
describe("expectedTotal guard", () => {
  test("Passes when expectedTotal equals the calculated TotalComprobante", () => {
    const input = baseInput([
      makeLine({
        cantidad: "1.000",
        precioUnitario: "1000.00000",
        impuesto: [{ ...IVA13(), monto: "130.00000" }],
        esServicio: false,
      }),
    ]);
    input.expectedTotal = "1130.00000";
    expect(() => calculateInvoice(input)).not.toThrow();
  });

  test("Accepts differently-formatted but numerically-equal expectedTotal", () => {
    const input = baseInput([
      makeLine({
        cantidad: "1.000",
        precioUnitario: "1000.00000",
        impuesto: [{ ...IVA13(), monto: "130.00000" }],
        esServicio: false,
      }),
    ]);
    input.expectedTotal = "1130.0";
    expect(() => calculateInvoice(input)).not.toThrow();
  });

  test("Throws ExpectedTotalMismatchError on mismatch", () => {
    const input = baseInput([
      makeLine({
        cantidad: "1.000",
        precioUnitario: "1000.00000",
        impuesto: [{ ...IVA13(), monto: "130.00000" }],
        esServicio: false,
      }),
    ]);
    input.expectedTotal = "9999.00000";
    expect(() => calculateInvoice(input)).toThrow(ExpectedTotalMismatchError);
    try {
      calculateInvoice(input);
    } catch (e) {
      expect(e).toBeInstanceOf(ExpectedTotalMismatchError);
      expect((e as ExpectedTotalMismatchError).code).toBe("EXPECTED_TOTAL_MISMATCH");
      expect((e as ExpectedTotalMismatchError).calculated).toBe("1130.00000");
    }
  });
});

// ---------------------------------------------------------------------------
// Internal invariants.
//
// Both checks below used to be caller-facing warnings: SERVICE_GOODS_DEFAULTED
// covered a caller who omitted the (formerly optional) esServicio hint, and
// IVA_MONTO_MISMATCH covered a caller-supplied Monto that disagreed with
// baseImponible x tarifa. Authoritative tax derivation moved both esServicio
// and Monto from caller input to Timbre's own output (see fiscal/v4.4/tax/
// derive.ts), so both checks now compare Timbre's arithmetic against itself.
// A failure here is a bug in derive() or calculateLine(), never caller error,
// so both are thrown rather than warned -- a regression guard on the seam
// between derivation and calculation.
// ---------------------------------------------------------------------------
describe("internal invariants", () => {
  test("Throws MissingServiceClassificationError when esServicio is absent", () => {
    // No real caller can produce this once derive() always sets esServicio;
    // this simulates a line that skipped derivation entirely.
    const input = baseInput([
      makeLine({ impuesto: [{ ...IVA13(), monto: "130.00000" }] }),
    ]);
    expect(() => calculateInvoice(input)).toThrow(MissingServiceClassificationError);
    try {
      calculateInvoice(input);
    } catch (e) {
      expect(e).toBeInstanceOf(MissingServiceClassificationError);
      expect((e as MissingServiceClassificationError).code).toBe("ES_SERVICIO_MISSING");
      expect((e as MissingServiceClassificationError).message).toContain("line[1]");
    }
  });

  test("Throws IvaMontoMismatchError when IVA monto disagrees with baseImponible x tarifa", () => {
    const input = baseInput([
      makeLine({
        cantidad: "1.000",
        precioUnitario: "1000.00000",
        // 13% of baseImponible (1000) is 130.00000, not 999.00000.
        impuesto: [{ ...IVA13(), monto: "999.00000" }],
        esServicio: false,
      }),
    ]);
    expect(() => calculateInvoice(input)).toThrow(IvaMontoMismatchError);
    try {
      calculateInvoice(input);
    } catch (e) {
      expect(e).toBeInstanceOf(IvaMontoMismatchError);
      expect((e as IvaMontoMismatchError).code).toBe("IVA_MONTO_MISMATCH");
      expect((e as IvaMontoMismatchError).monto).toBe("999.00000");
      expect((e as IvaMontoMismatchError).expected).toBe("130.00000");
    }
  });
});

// ---------------------------------------------------------------------------
// Trace + determinism
// ---------------------------------------------------------------------------
describe("trace and determinism", () => {
  test("Trace records auditable formula entries", () => {
    const input = baseInput([
      makeLine({
        cantidad: "2.000",
        precioUnitario: "50000.00000",
        impuesto: [{ ...IVA13(), monto: "13000.00000" }],
        esServicio: false,
      }),
    ]);
    const trace = calculateInvoice(input).trace;
    const mt = trace.find(
      (t) => t.field === "montoTotal" && t.scope === "line[1]",
    );
    expect(mt).toBeDefined();
    expect(mt?.result).toBe("100000.00000");
    expect(mt?.formula.length).toBeGreaterThan(0);
    expect(trace.some((t) => t.scope === "resumen")).toBe(true);
  });

  test("Deterministic: identical input yields deeply-equal output", () => {
    const input = baseInput([
      makeLine({
        cantidad: "3.000",
        precioUnitario: "1234.56000",
        descuento: [{ montoDescuento: "100.00000", codigoDescuento: "01" }],
        // baseImponible = 3 x 1234.56 - 100 = 3603.68; x13% = 468.47840.
        impuesto: [{ ...IVA13(), monto: "468.47840" }],
        esServicio: true,
      }),
    ]);
    const a = calculateInvoice(structuredClone(input));
    const b = calculateInvoice(structuredClone(input));
    expect(a).toEqual(b);
  });
});

// ---------------------------------------------------------------------------
// End-to-end on the complete fixture
// ---------------------------------------------------------------------------
describe("fe-complete.json end-to-end", () => {
  const parsed = electronicInvoiceV44InputSchema.parse(fixtureDocument);

  test("Line-level values match the fixture's self-consistent numbers", () => {
    const result = calculateInvoice(parsed);
    const l1 = lineByNumero(result, 1);
    expect(l1.montoTotal).toBe("100000.00000");
    expect(l1.subTotal).toBe("95000.00000");
    expect(l1.impuestoNeto).toBe("12350.00000");
    expect(l1.montoTotalLinea).toBe("107350.00000");

    const l2 = lineByNumero(result, 2);
    expect(l2.montoTotal).toBe("20000.00000");
    expect(l2.subTotal).toBe("19000.00000");
    expect(l2.baseImponible).toBe("19000.00000");
    expect(l2.impuestoNeto).toBe("1670.00000");

    const l3 = lineByNumero(result, 3);
    expect(l3.impuestoNeto).toBe("0.00000");
    expect(l3.montoTotalLinea).toBe("8000000.00000");
  });

  test("Desglose and TotalImpuesto match the fixture", () => {
    const result = calculateInvoice(parsed);
    const byKey = Object.fromEntries(
      result.resumen.totalDesgloseImpuesto.map((d) => [
        `${d.codigo}${d.codigoTarifaIVA ?? ""}`,
        d.totalMontoImpuesto,
      ]),
    );
    expect(byKey["0108"]).toBe("13520.00000");
    expect(byKey["04"]).toBe("500.00000");
    expect(result.resumen.totalImpuesto).toBe("14020.00000");
  });

  test("Authoritative totals are internally consistent", () => {
    const r = calculateInvoice(parsed).resumen;
    // TotalComprobante = TotalVentaNeta + TotalImpuesto + TotalOtrosCargos - TotalIVADevuelto
    expect(r.totalVenta).toBe("8120000.00000");
    expect(r.totalDescuentos).toBe("6000.00000");
    expect(r.totalVentaNeta).toBe("8114000.00000");
    expect(r.totalOtrosCargos).toBe("8000.00000");
    expect(r.totalComprobante).toBe("8136020.00000");
  });
});
