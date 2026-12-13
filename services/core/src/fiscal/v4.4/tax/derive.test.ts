import { describe, expect, test } from "bun:test";
import type { CabysFact } from "../../../cabys/types";
import type { ExonerationGrant } from "../../../hacienda/exoneration-client";
import { TariffAmbiguousError } from "./tariff-table";
import { deriveLineTax, RegimeUnsupportedError } from "./derive";

const CATALOG_VERSION = "11111111-1111-4111-8111-111111111111";

function fact(overrides: Partial<CabysFact> = {}): CabysFact {
  return {
    code: "2312000000300",
    description: "Harina de arroz",
    rate: "13.00",
    isService: false,
    status: "",
    catalogVersionId: CATALOG_VERSION,
    ...overrides,
  };
}

const NORMAL = { regime: "normal" } as const;

describe("deriveLineTax", () => {
  test("derives a 13% IVA line for goods", () => {
    const result = deriveLineTax({
      numeroLinea: 1,
      cabys: fact(),
      subTotal: "10000.00000",
      issuer: NORMAL,
    });

    expect(result.esServicio).toBe(false);
    expect(result.impuesto).toHaveLength(1);
    expect(result.impuesto[0]!.codigo).toBe("01");
    expect(result.impuesto[0]!.codigoTarifaIVA).toBe("08");
    expect(result.impuesto[0]!.tarifa).toBe("13.00");
    expect(result.impuesto[0]!.monto).toBe("1300.00000");
  });

  test("takes the goods/services split from the catalog, not a caller hint", () => {
    const service = deriveLineTax({
      numeroLinea: 1,
      cabys: fact({ code: "7331100000000", isService: true }),
      subTotal: "10000.00000",
      issuer: NORMAL,
    });
    expect(service.esServicio).toBe(true);
  });

  test("derives a reduced 1% line", () => {
    const result = deriveLineTax({
      numeroLinea: 1,
      cabys: fact({ rate: "1.00" }),
      subTotal: "10000.00000",
      issuer: NORMAL,
    });
    expect(result.impuesto[0]!.codigoTarifaIVA).toBe("02");
    expect(result.impuesto[0]!.monto).toBe("100.00000");
  });

  // The XSD declares Impuesto with no minOccurs, which defaults to 1, so a
  // zero-rate line must still carry an explicit Impuesto.
  test("emits an explicit zero-tax Impuesto for a 0% line, never an empty array", () => {
    const result = deriveLineTax({
      numeroLinea: 1,
      cabys: fact({ rate: "0.00" }),
      subTotal: "10000.00000",
      issuer: NORMAL,
    });
    expect(result.impuesto).toHaveLength(1);
    expect(result.impuesto[0]!.codigoTarifaIVA).toBe("01");
    expect(result.impuesto[0]!.tarifa).toBe("0.00");
    expect(result.impuesto[0]!.monto).toBe("0.00000");
  });

  test("rounds monto to five fraction digits", () => {
    const result = deriveLineTax({
      numeroLinea: 1,
      cabys: fact(),
      subTotal: "333.33333",
      issuer: NORMAL,
    });
    // 333.33333 * 13 / 100 = 43.3333329
    expect(result.impuesto[0]!.monto).toBe("43.33333");
  });

  test("records provenance naming the catalog version, rate, rule and confidence", () => {
    const result = deriveLineTax({
      numeroLinea: 3,
      cabys: fact(),
      subTotal: "10000.00000",
      issuer: NORMAL,
    });

    expect(result.provenance).toEqual({
      scope: "line[3]",
      cabys: "2312000000300",
      catalogVersion: CATALOG_VERSION,
      catalogRate: "13.00",
      rule: "R-RATE-13",
      confidence: "confirmed",
      codigoTarifaIVA: "08",
      overrides: [],
    });
  });

  test("marks a provisional rule as such in the provenance", () => {
    const result = deriveLineTax({
      numeroLinea: 1,
      cabys: fact({ rate: "0.00" }),
      subTotal: "100.00000",
      issuer: NORMAL,
    });
    expect(result.provenance.confidence).toBe("provisional");
    expect(result.provenance.rule).toBe("R-RATE-0");
  });

  test("a simplificado issuer charges no IVA and records the override", () => {
    const result = deriveLineTax({
      numeroLinea: 1,
      cabys: fact(),
      subTotal: "10000.00000",
      issuer: { regime: "simplificado" },
    });

    expect(result.impuesto).toHaveLength(1);
    expect(result.impuesto[0]!.monto).toBe("0.00000");
    expect(result.impuesto[0]!.tarifa).toBe("0.00");
    // The override zeroes the amount but must not disturb the classification:
    // this is still a 13% goods line, so the resolved tariff code stands.
    expect(result.impuesto[0]!.codigoTarifaIVA).toBe("08");
    expect(result.provenance.overrides.map((o) => o.rule)).toEqual([
      "R-REGIME-SIMPLIFICADO",
    ]);
  });

  // Deliberately unmodelled: whether a zona-franca issuer's sales are exento
  // or exonerado is not established by any source in this repository, and a
  // wrong answer here is silently wrong. Refuse rather than invent.
  test("a zona_franca issuer is refused rather than guessed at", () => {
    expect(() =>
      deriveLineTax({
        numeroLinea: 1,
        cabys: fact(),
        subTotal: "10000.00000",
        issuer: { regime: "zona_franca" },
      }),
    ).toThrow(RegimeUnsupportedError);
  });

  test("propagates a tariff refusal for a rate no rule models", () => {
    expect(() =>
      deriveLineTax({
        numeroLinea: 1,
        cabys: fact({ rate: "7.00" }),
        subTotal: "10000.00000",
        issuer: NORMAL,
      }),
    ).toThrow(TariffAmbiguousError);
  });

  test("IVACobradoFabrica=02 yields a zero-tax line with the override recorded", () => {
    const result = deriveLineTax({
      numeroLinea: 1,
      cabys: fact(),
      subTotal: "10000.00000",
      issuer: NORMAL,
      ivaCobradoFabrica: "02",
    });
    expect(result.impuesto[0]!.monto).toBe("0.00000");
    // Same guarantee as the simplificado case: the override zeroes the amount
    // without disturbing the resolved tariff code.
    expect(result.impuesto[0]!.codigoTarifaIVA).toBe("08");
    expect(result.provenance.overrides.map((o) => o.rule)).toEqual([
      "R-IVA-COBRADO-FABRICA",
    ]);
  });

  // -------------------------------------------------------------------------
  // Receiver exonerations
  // -------------------------------------------------------------------------

  const GRANT: ExonerationGrant = {
    authorizationNumber: "AL-12345678-90",
    tipoDocumentoEX1: "01",
    nombreInstitucion: "01",
    fechaEmisionEX: "2026-01-01T00:00:00-06:00",
    validFrom: "2026-01-01",
    validUntil: "2027-01-01",
    percentage: "100.00",
    coveredCabys: ["2312000000300"],
  };

  test("a fully exonerated line carries an Exoneracion block and zero net tax", () => {
    const result = deriveLineTax({
      numeroLinea: 1,
      cabys: fact(),
      subTotal: "10000.00000",
      issuer: NORMAL,
      exoneration: GRANT,
    });

    const [tax] = result.impuesto;
    expect(tax!.monto).toBe("1300.00000"); // gross tax unchanged
    // The classification is untouched: this is still a 13% goods line that
    // happens to be exonerated, not a zero-rated one.
    expect(tax!.codigoTarifaIVA).toBe("08");
    expect(tax!.tarifa).toBe("13.00");
    expect(tax!.exoneracion).toBeDefined();
    expect(tax!.exoneracion!.montoExoneracion).toBe("1300.00000");
    // NOT "100.00". `TarifaExonerada` is the exonerated *rate*, not the
    // grant's percentage -- see `fe-complete.json` line 3, a fully exonerated
    // 13% line whose tarifaExonerada is "13.00". The 4.3 -> 4.4 rename from
    // `PorcentajeExoneracion` to `TarifaExonerada` is that change itself.
    expect(tax!.exoneracion!.tarifaExonerada).toBe("13.00");
    expect(tax!.exoneracion!.numeroDocumento).toBe("AL-12345678-90");
    expect(result.provenance.overrides.map((o) => o.rule)).toEqual([
      "R-EXONERATION",
    ]);
  });

  test("the Exoneracion block carries the authorization's own identity verbatim", () => {
    // Everything Hacienda said about the authorization has to reach the XML:
    // these five fields are what a tax inspector matches the document against.
    const result = deriveLineTax({
      numeroLinea: 1,
      cabys: fact(),
      subTotal: "10000.00000",
      issuer: NORMAL,
      exoneration: { ...GRANT, tipoDocumentoEX1: "03", nombreInstitucion: "05" },
    });

    expect(result.impuesto[0]!.exoneracion).toEqual({
      tipoDocumentoEX1: "03",
      numeroDocumento: "AL-12345678-90",
      nombreInstitucion: "05",
      fechaEmisionEX: "2026-01-01T00:00:00-06:00",
      tarifaExonerada: "13.00",
      montoExoneracion: "1300.00000",
    });
  });

  test("a partial exoneration exonerates only its percentage", () => {
    const result = deriveLineTax({
      numeroLinea: 1,
      cabys: fact(),
      subTotal: "10000.00000",
      issuer: NORMAL,
      exoneration: { ...GRANT, percentage: "50.00" },
    });
    expect(result.impuesto[0]!.exoneracion!.montoExoneracion).toBe("650.00000");
    // Half of a 13% rate, not half of 100%.
    expect(result.impuesto[0]!.exoneracion!.tarifaExonerada).toBe("6.50");
    // The gross tax is untouched; `calculator.ts` nets it down. Zeroing
    // `monto` here would double-count the relief.
    expect(result.impuesto[0]!.monto).toBe("1300.00000");
  });

  // Coverage is per-code: an authorization does not exonerate everything a
  // buyer purchases.
  test("a grant that does not cover this CAByS leaves the line fully taxed", () => {
    const result = deriveLineTax({
      numeroLinea: 1,
      cabys: fact(),
      subTotal: "10000.00000",
      issuer: NORMAL,
      exoneration: { ...GRANT, coveredCabys: ["9999999999999"] },
    });
    expect(result.impuesto[0]!.exoneracion).toBeUndefined();
    expect(result.provenance.overrides).toEqual([]);
  });

  // A grant is a relief FROM a charge. Where no charge was made there is
  // nothing to relieve, and emitting a zero Exoneracion block would put the
  // buyer's authorization on a line their exemption did not affect.
  test("emits no Exoneracion block on a line that is charged nothing anyway", () => {
    const simplified = deriveLineTax({
      numeroLinea: 1,
      cabys: fact(),
      subTotal: "10000.00000",
      issuer: { regime: "simplificado" },
      exoneration: GRANT,
    });
    expect(simplified.impuesto[0]!.exoneracion).toBeUndefined();
    expect(simplified.provenance.overrides.map((o) => o.rule)).toEqual([
      "R-REGIME-SIMPLIFICADO",
    ]);

    const zeroRated = deriveLineTax({
      numeroLinea: 1,
      cabys: fact({ rate: "0.00" }),
      subTotal: "10000.00000",
      issuer: NORMAL,
      exoneration: GRANT,
    });
    expect(zeroRated.impuesto[0]!.exoneracion).toBeUndefined();
    expect(zeroRated.provenance.overrides).toEqual([]);
  });

  test("rounds montoExoneracion to five fraction digits and the rate to two", () => {
    const result = deriveLineTax({
      numeroLinea: 1,
      cabys: fact(),
      subTotal: "333.33333",
      issuer: NORMAL,
      exoneration: { ...GRANT, percentage: "33.33" },
    });
    // 333.33333 * 13 / 100 = 43.3333329 -> monto "43.33333", and the relief is
    // taken from the monto the document actually carries: 43.33333 * 33.33 /
    // 100 = 14.442998889 -> "14.44300".
    expect(result.impuesto[0]!.monto).toBe("43.33333");
    expect(result.impuesto[0]!.exoneracion!.montoExoneracion).toBe("14.44300");
    // 13 * 33.33 / 100 = 4.3329 -> "4.33"
    expect(result.impuesto[0]!.exoneracion!.tarifaExonerada).toBe("4.33");
  });
});
