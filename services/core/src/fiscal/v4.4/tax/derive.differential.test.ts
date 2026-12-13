import { describe, expect, test } from "bun:test";
import type { CabysFact } from "../../../cabys/types";
import type { ExonerationGrant } from "../../../hacienda/exoneration-client";
import type { ElectronicInvoiceV44Input, Exoneracion } from "../invoice-schema";
import { deriveLineTax } from "./derive";

/**
 * Grade the derivation engine against data that was hand-written, XSD-validated
 * and trusted before the engine existed.
 *
 * `fe-complete.json` is the fixture the calculator and XML-generator suites
 * already rely on. If `deriveLineTax` reproduces its taxes from nothing but the
 * CAByS rate, that is independent evidence the engine is right -- evidence that
 * golden fixtures written alongside the implementation cannot provide, because
 * those only prove the code agrees with itself.
 */

const FIXTURE = (await Bun.file(
  new URL("../../../../test/fixtures/fiscal/fe-complete.json", import.meta.url),
).json()) as ElectronicInvoiceV44Input;

/**
 * A line the derivation engine is expected to reproduce.
 *
 * Excludes, deliberately, because each is out of v1 scope (see derive.ts /
 * tariff-table.ts):
 *  - `detalleSurtido` bundles: the line-level Impuesto carries no
 *    codigoTarifaIVA/tarifa for a surtido line (the schema forbids it), so
 *    there is nothing for `resolveTariff` to reproduce from a single rate.
 *  - specific taxes (any Impuesto.codigo other than "01" -- e.g. 02/03/04/
 *    05/06/12 for selective consumption, specific and other legal taxes):
 *    this engine only derives IVA (codigo 01). Some of those codes (03/04/
 *    05/06) carry a datosImpuestoEspecifico sub-node instead of a tarifa
 *    derived from a CAByS rate; none of them are reproducible by mapping a
 *    catalog rate at all.
 *
 * Exonerated lines are IN: the engine models them, and an exonerated line is
 * the only fixture evidence in the repository for what `TarifaExonerada`
 * actually means.
 */
function isPlainIvaLine(line: {
  impuesto: { codigo: string; datosImpuestoEspecifico?: unknown }[];
  detalleSurtido?: unknown;
}): boolean {
  if (line.detalleSurtido !== undefined) return false;
  if (line.impuesto.length !== 1) return false;
  const [tax] = line.impuesto;
  return tax!.codigo === "01" && tax!.datosImpuestoEspecifico === undefined;
}

/**
 * Rebuild the authorization Hacienda would have returned, from the block the
 * fixture proves a real document carries.
 *
 * `percentage` is the one field the block does not state outright -- the XML
 * records the *effect* of the grant, not the grant itself -- so it is derived
 * from the effect: `montoExoneracion / monto`. That is exactly the inverse of
 * the rule under test, and the assertions below then check the round trip in
 * the other direction, including `tarifaExonerada`, which no arithmetic here
 * touches.
 *
 * `articulo` and `inciso` are dropped: `ExonerationGrant` does not model them
 * (see `deriveExoneracion`), so the assertions exclude them rather than pretend
 * they round-trip.
 */
function grantFrom(exoneracion: Exoneracion, monto: string, cabys: string): ExonerationGrant {
  const percentage =
    (Number(exoneracion.montoExoneracion) / Number(monto)) * 100;
  return {
    authorizationNumber: exoneracion.numeroDocumento,
    tipoDocumentoEX1: exoneracion.tipoDocumentoEX1,
    nombreInstitucion: exoneracion.nombreInstitucion,
    fechaEmisionEX: exoneracion.fechaEmisionEX,
    // Validity is the caller's business, never `deriveLineTax`'s: any window
    // does here, because the function under test has no clock to compare it to.
    validFrom: "2026-01-01",
    validUntil: "2027-01-01",
    percentage: percentage.toFixed(2),
    coveredCabys: [cabys],
  };
}

describe("deriveLineTax against fe-complete.json", () => {
  const lines = FIXTURE.detalleServicio!.lineaDetalle.filter(isPlainIvaLine);

  test("the fixture contains lines the engine can reproduce", () => {
    // Guards against the filter silently matching nothing and the suite below
    // vacuously passing -- and, being exact, against it silently matching
    // FEWER lines than it used to. Lines 1 (plain 13% IVA) and 3 (13% IVA,
    // fully exonerated); line 2 is a surtido bundle and stays out.
    expect(lines.map((line) => line.numeroLinea)).toEqual([1, 3]);
  });

  for (const line of lines) {
    test(`reproduces line ${line.numeroLinea}'s tax from the CAByS rate alone`, () => {
      const expected = line.impuesto[0]!;

      // Reconstruct the catalog fact the real store would have returned:
      // the rate the fixture's own tarifa implies, and the goods/services
      // split the fixture declares.
      const cabys: CabysFact = {
        code: line.codigoCABYS,
        description: line.detalle,
        rate: expected.tarifa!,
        isService: line.esServicio === true,
        status: "",
        catalogVersionId: "00000000-0000-4000-8000-000000000000",
      };

      const derived = deriveLineTax({
        numeroLinea: line.numeroLinea,
        cabys,
        subTotal: line.subTotal,
        issuer: { regime: "normal" },
        ivaCobradoFabrica: line.iVACobradoFabrica,
        ...(expected.exoneracion
          ? {
              exoneration: grantFrom(
                expected.exoneracion,
                expected.monto,
                line.codigoCABYS,
              ),
            }
          : {}),
      });

      expect(derived.impuesto).toHaveLength(1);
      expect(derived.impuesto[0]!.codigo).toBe(expected.codigo);
      expect(derived.impuesto[0]!.codigoTarifaIVA).toBe(expected.codigoTarifaIVA);
      expect(derived.impuesto[0]!.tarifa).toBe(expected.tarifa);
      expect(derived.impuesto[0]!.monto).toBe(expected.monto);
      expect(derived.esServicio).toBe(line.esServicio === true);

      if (expected.exoneracion) {
        // The point of grading an exonerated line: `tarifaExonerada` is the
        // exonerated RATE ("13.00" on a fully exonerated 13% line), not the
        // grant's percentage. Data written before the engine existed is the
        // only thing that can settle that.
        const { articulo, inciso, ...reproducible } = expected.exoneracion;
        expect(derived.impuesto[0]!.exoneracion).toEqual(reproducible);
        expect(derived.provenance.overrides.map((o) => o.rule)).toEqual([
          "R-EXONERATION",
        ]);
      } else {
        expect(derived.impuesto[0]!.exoneracion).toBeUndefined();
      }
    });
  }
});
