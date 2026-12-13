import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import {
  ANONYMOUS_SALE_A,
  AUTHORIZATION,
  CONSULTORIA,
  CREDITED_SALE_A,
  DEBITED_SALE_A,
  HARINA,
  REFERENCED_CLAVE,
  SALE_A,
  SALE_B,
  TWIN_DETAIL,
  deriveDocument,
  type DerivedDocument,
} from "../../../../test/fixtures/fiscal/representation-snapshots";
import { activateCabysVersion, ingestCabysSnapshot } from "../../../cabys/ingest";
import { parseCabysSnapshot } from "../../../cabys/snapshot";
import { resetCabysCoupledTables } from "../../../testing/cabys-reset";
import { createCabysStore } from "../../../cabys/store";
import { createDatabase } from "../../../db/client";
import {
  cabysCatalogVersions,
  cabysCodes,
  cabysDriftEvents,
} from "../../../db/schema";
import type { SaleInvoiceInput } from "../../../invoices/sale-schema";
import {
  generateElectronicDocumentXml,
  generateFacturaElectronicaXml,
} from "../xml-generator";
import {
  validateUnsignedDocumentXml,
  validateUnsignedFacturaXml,
} from "../xml-validator";
import type { IssuerTaxProfile } from "./types";

/**
 * The whole derivation path, end to end, against a real catalog: a caller
 * describes a sale, and the server produces an XSD-valid comprobante whose
 * every tax field it derived itself.
 *
 * ## Why this file exists
 *
 * `derive.differential.test.ts` grades derivation against `fe-complete.json`,
 * data written and XSD-validated before the engine existed. That is the
 * strongest evidence in the repository -- and it reaches exactly two lines,
 * both 13% goods (one plain, one fully exonerated), because the fixture's
 * remaining line is a surtido bundle the engine does not model. Everything
 * else the engine can do had, until this file, no independent oracle at all:
 *
 *  - no rate other than 13% (so `resolveTariff` was only ever exercised by
 *    unit tests written alongside it),
 *  - no service line, and therefore no proof that the
 *    `TotalServGravados` / `TotalMercanciasGravadas` split is CAByS-driven,
 *  - no partial exoneration, where `TarifaExonerada` is a value that coincides
 *    with neither the tariff nor the grant percentage,
 *  - no `simplificado` issuer anywhere in an assembled document.
 *
 * ## The rule this file lives by
 *
 * **Every expected value below is computed BY HAND and the arithmetic is
 * shown.** Nothing is ever read back out of the code under test and asserted
 * against itself: a test that does that will happily certify a bug. The whole
 * value of this file is that it is an independent oracle, so the numbers are
 * written out longhand even where that is tedious.
 *
 * ## Gating and catalog hygiene
 *
 * Gated behind `RUN_DATABASE_INTEGRATION_TESTS`, with EVERY database touch --
 * connection, seeding, teardown -- inside the gated `describe`. A module-level
 * `beforeAll` belongs to the file's implicit root suite and runs even when
 * every `describe` under it is skipped, which was a real defect in this
 * project (see `cabys/store.integration.test.ts`'s `seedCatalog`).
 *
 * The catalog is replaced WHOLESALE rather than added to, and removed again
 * afterwards, following `invoices/repository.integration.test.ts`. Integration
 * suites are order-coupled through `cabys_catalog_versions`: `resolveVersion`
 * answers with the latest ACTIVE version effective on or before the date, so a
 * version another suite left behind would silently win this suite's lookups
 * and the failure would point anywhere but at the real cause.
 */

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true"
    ? describe
    : describe.skip;

// ---------------------------------------------------------------------------
// The sale being priced
//
// The sale itself, the exoneration grant, the reference blocks and the
// derive/assemble/calculate pipeline live in
// `test/fixtures/fiscal/representation-snapshots.ts`, because
// `representation/renderer.test.ts` renders the very documents this suite
// hand-verifies. Two copies of the same sale drifting apart is how a renderer
// test starts passing against a document the engine no longer produces; the
// fixture module carries the full commentary on why each field is what it is.
//
// What stays here is the one thing this suite is actually about: the catalog
// those lookups resolve against is a real, ingested version in Postgres.
//
// The catalog rows the sale sells from (the goods/services column is the CAByS
// convention the parser applies: first digit 0-4 merchandise, 5-9 service):
//
//   2312000000300  Harina de arroz                    13%  goods
//   0111101000200  Arroz descascarillado               1%  goods
//   4233201000000  Cemento hidraulico                 13%  goods   (unused here)
//   7331100000000  Servicios de consultoria en gestion 13%  SERVICE
//   9312001000000  Servicios de educacion primaria     2%  SERVICE
//
// The 13% goods / 13% service pair is what makes the split provable, and the
// 1% and 2% rows are the only non-13% rates any assembled document has ever
// carried.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Reading the emitted XML
//
// Deliberately string-level rather than parsed: the bytes are what Hacienda
// receives, and a parser would paper over exactly the serialization mistakes
// worth catching.
// ---------------------------------------------------------------------------

/** The inner text of every `<Tag>…</Tag>` leaf in `source`, in document order. */
function leafTexts(source: string, tag: string): string[] {
  return [...source.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, "g"))].map(
    (match) => match[1]!,
  );
}

/** The single `<Tag>…</Tag>` block in `source`, tags included. */
function block(source: string, tag: string): string {
  const start = source.indexOf(`<${tag}>`);
  const end = source.lastIndexOf(`</${tag}>`);
  if (start < 0 || end < 0) return "";
  return source.slice(start, end + tag.length + 3);
}

/** Each `<LineaDetalle>` block of a document, in order. */
function detailLines(xml: string): string[] {
  return block(xml, "DetalleServicio").split("<LineaDetalle>").slice(1);
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

/** Everything one run of the pipeline produced, plus the emitted bytes. */
interface Issued extends DerivedDocument {
  xml: string;
}

describeDatabase(
  "sale-shaped payload -> derived tax -> XSD-valid XML (requires migrations applied)",
  () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error(
        "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
      );
    }
    const { db } = createDatabase(databaseUrl);
    // The REAL store over a real, ingested version. A stubbed lookup would
    // make this a unit test with extra steps: the point is that the rate, the
    // goods/services flag and the pinned version id all come out of Postgres.
    const cabysStore = createCabysStore(db);

    let versionId: string;
    let documentA: Issued;
    let documentB: Issued;

    /**
     * Run one sale through the shared pipeline -- derivation (catalog lookup +
     * tariff table + regime + exoneration), assembly and calculation -- against
     * THIS suite's Postgres-backed catalog, then serialize it as a factura.
     *
     * `deriveDocument` is the same function `representation/renderer.test.ts`
     * calls; only the store differs, which is exactly the seam this suite owns.
     * Numbering, signing and persistence are out of scope here and are covered
     * by `invoices/repository.integration.test.ts`.
     */
    async function issue(
      sale: SaleInvoiceInput,
      issuer: IssuerTaxProfile,
    ): Promise<Issued> {
      const derived = await deriveDocument(sale, issuer, cabysStore);
      return {
        ...derived,
        xml: generateFacturaElectronicaXml(derived.document, derived.snapshot),
      };
    }

    /**
     * The same pipeline, rendered as some other member of the family.
     * Derivation is deliberately document-type-agnostic -- a credit note's
     * tax is the tax of what it credits -- so only the envelope changes.
     */
    async function issueAs(
      documentType: "TE" | "NC" | "ND",
      sale: SaleInvoiceInput,
      issuer: IssuerTaxProfile,
    ): Promise<string> {
      const derived = await deriveDocument(sale, issuer, cabysStore);
      return generateElectronicDocumentXml(
        documentType,
        derived.document,
        derived.snapshot,
      );
    }

    beforeAll(async () => {
      // Children before parents, per the foreign keys. Drift events are
      // included because `cabys/drift-detector.integration.test.ts` leaves
      // rows that reference a version, and they would otherwise block the
      // wholesale replacement below.
      // Total reset via the shared helper: gate runs and
      // other suites leave invoices pinning versions; a catalog-only wipe
      // dies on the FK instead of reporting the real cause.
      await resetCabysCoupledTables(db);

      const rows = parseCabysSnapshot(
        await Bun.file(
          new URL(
            "../../../../test/fixtures/cabys/snapshot-2026-01-01.jsonl",
            import.meta.url,
          ),
        ).text(),
      );
      const ingested = await ingestCabysSnapshot(db, {
        sourceUri: "fixture://tax-end-to-end",
        sourceSha256: "tax-end-to-end-2026-01-01",
        effectiveFrom: "2026-01-01",
        rows,
      });
      versionId = ingested.versionId;
      // Ingestion deliberately lands INACTIVE; nothing resolves against a
      // version until it is activated.
      await activateCabysVersion(db, versionId);

      documentA = await issue(SALE_A, { regime: "normal" });
      documentB = await issue(SALE_B, { regime: "simplificado" });
    });

    // This suite persists no invoice, so its version is unpinned and can go
    // back out again. Removing it matters for the same reason seeding replaces
    // the catalog wholesale: an active version left behind here would win the
    // `resolveVersion` of whichever suite runs next.
    afterAll(async () => {
      if (!versionId) return;
      await db.delete(cabysCodes).where(eq(cabysCodes.versionId, versionId));
      await db
        .delete(cabysCatalogVersions)
        .where(eq(cabysCatalogVersions.id, versionId));
    });

    // -----------------------------------------------------------------------
    // Document A -- normal regime, three rates, both line kinds, one partial
    // exoneration.
    //
    // The arithmetic, per line, from nothing but the catalog rate:
    //
    //   L1  harina      2.000 x 5000.00000 = 10000.00000  goods, 13%
    //       IVA         10000.00000 x 13 / 100 =  1300.00000
    //       linea       10000.00000 + 1300.00000 = 11300.00000
    //   L2  consultoria 2.000 x 5000.00000 = 10000.00000  SERVICE, 13%
    //       IVA         10000.00000 x 13 / 100 =  1300.00000
    //       linea       10000.00000 + 1300.00000 = 11300.00000
    //   L3  arroz       4.000 x 1500.00000 =  6000.00000  goods, 1%
    //       IVA          6000.00000 x  1 / 100 =    60.00000
    //       linea        6000.00000 +   60.00000 =  6060.00000
    //   L4  educacion   1.000 x 40000.00000 = 40000.00000 SERVICE, 2%
    //       IVA         40000.00000 x  2 / 100 =   800.00000   (gross, never netted)
    //       exonerado      800.00000 x 75 / 100 =  600.00000
    //       neto           800.00000 -  600.00000 = 200.00000
    //       linea       40000.00000 +  200.00000 = 40200.00000
    //
    // No discounts anywhere, so TotalComprobante must also equal the sum of the
    // four MontoTotalLinea values -- an independent second route to the same
    // number:
    //   11300.00000 + 11300.00000 + 6060.00000 + 40200.00000 = 68860.00000
    // -----------------------------------------------------------------------

    test("the derived document validates against the vendored FE 4.4 XSD", async () => {
      const result = await validateUnsignedFacturaXml(documentA.xml);
      // Asserting the diagnostics rather than the boolean: a failure prints
      // what xmllint objected to instead of "expected true, got false".
      expect(result.errors).toEqual([]);
      expect(result.valid).toBe(true);
    });

    test("TotalComprobante and every ResumenFactura bucket match the hand-computed figures", () => {
      const { resumen } = documentA.snapshot;

      expect(resumen).toEqual({
        codigoTipoMoneda: { codigoMoneda: "CRC", tipoCambio: "1.00000" },
        // The gravado buckets carry each line's GROSS MontoTotal, split by
        // the catalog's goods/services flag.
        totalServGravados: "10000.00000", // L2
        totalServExentos: "0.00000",
        totalServExonerado: "40000.00000", // L4
        totalServNoSujeto: "0.00000",
        totalMercanciasGravadas: "16000.00000", // L1 10000 + L3 6000
        totalMercanciasExentas: "0.00000",
        // The exonerated line is a SERVICE, so this stays empty. Asserting the
        // sibling bucket is zero is what proves the line landed on the right
        // side of the split rather than merely in "some exonerated bucket".
        totalMercExonerada: "0.00000",
        totalMercNoSujeta: "0.00000",
        totalGravado: "26000.00000", // 10000 + 16000
        totalExento: "0.00000",
        totalExonerado: "40000.00000",
        totalNoSujeto: "0.00000",
        totalVenta: "66000.00000", // 26000 + 0 + 40000 + 0
        totalDescuentos: "0.00000",
        totalVentaNeta: "66000.00000", // 66000 - 0
        // Net tax grouped by (codigo, codigoTarifaIVA), ordered by code: the
        // two 13% lines merge into one row, the 1% and 2% lines stand alone,
        // and L4 contributes its NET 200, not its gross 800.
        totalDesgloseImpuesto: [
          { codigo: "01", codigoTarifaIVA: "02", totalMontoImpuesto: "60.00000" },
          { codigo: "01", codigoTarifaIVA: "03", totalMontoImpuesto: "200.00000" },
          { codigo: "01", codigoTarifaIVA: "08", totalMontoImpuesto: "2600.00000" },
        ],
        totalImpuesto: "2860.00000", // 1300 + 1300 + 60 + 200
        totalImpAsumEmisorFabrica: "0.00000",
        totalIVADevuelto: "0.00000",
        totalOtrosCargos: "0.00000",
        medioPago: undefined,
        totalComprobante: "68860.00000", // 66000 + 2860 + 0 - 0
      });

      // The second route to the same total: Σ MontoTotalLinea, which is only
      // equal because this document carries no discounts and no other charges.
      expect(
        documentA.snapshot.lines.map((line) => line.montoTotalLinea),
      ).toEqual([
        "11300.00000",
        "11300.00000",
        "6060.00000",
        "40200.00000",
      ]);

      // And the same numbers as they are actually serialized.
      const resumenXml = block(documentA.xml, "ResumenFactura");
      expect(leafTexts(resumenXml, "TotalServGravados")).toEqual(["10000.00000"]);
      expect(leafTexts(resumenXml, "TotalMercanciasGravadas")).toEqual([
        "16000.00000",
      ]);
      expect(leafTexts(resumenXml, "TotalServExonerado")).toEqual(["40000.00000"]);
      expect(leafTexts(resumenXml, "TotalMercExonerada")).toEqual(["0.00000"]);
      expect(leafTexts(resumenXml, "TotalComprobante")).toEqual(["68860.00000"]);

      // Nothing about this document is a borderline case, so a warning would
      // mean the calculator saw something the arithmetic above did not.
      expect(documentA.snapshot.warnings).toEqual([]);
    });

    test("the goods/services split comes from the CAByS catalog, not from the caller", () => {
      const [line1, line2] = documentA.snapshot.lines;

      // Lines 1 and 2 are identical in every caller-controlled field, and
      // produce identical money -- so nothing the caller wrote distinguishes
      // them.
      expect(line1!.montoTotal).toBe(line2!.montoTotal);
      expect(line1!.impuestoNeto).toBe(line2!.impuestoNeto);
      const detalles = detailLines(documentA.xml).map(
        (line) => leafTexts(line, "Detalle")[0],
      );
      expect(detalles[0]).toBe(TWIN_DETAIL);
      expect(detalles[1]).toBe(TWIN_DETAIL);

      // Yet they classify differently, and the CAByS code is the only input
      // that differs.
      expect(line1!.kind).toBe("mercancia");
      expect(line2!.kind).toBe("servicio");

      // `esServicio` is not a field of the FE 4.4 XSD at all -- it never
      // reaches the wire -- so the ResumenFactura buckets are the ONLY
      // observable consequence of the split, which is why the previous test's
      // bucket assertions are the real proof and this one is the explanation.
      expect(documentA.xml).not.toContain("EsServicio");

      // The catalog rows behind the two, as the provenance recorded them.
      expect(documentA.snapshot.provenance[0]!.cabys).toBe(HARINA);
      expect(documentA.snapshot.provenance[1]!.cabys).toBe(CONSULTORIA);
    });

    test("each line's tariff code and rate are resolved from the catalog rate", () => {
      const lines = detailLines(documentA.xml);
      expect(lines).toHaveLength(4);

      // 13.00 -> 08, 1.00 -> 02, 2.00 -> 03, straight out of the tariff table.
      expect(lines.map((line) => leafTexts(line, "CodigoTarifaIVA")[0])).toEqual([
        "08",
        "08",
        "02",
        "03",
      ]);
      expect(lines.map((line) => leafTexts(line, "Tarifa")[0])).toEqual([
        "13.00",
        "13.00",
        "1.00",
        "2.00",
      ]);
      // The gross IVA per line, recomputed here from quantity x price x rate.
      expect(lines.map((line) => leafTexts(line, "Monto")[0])).toEqual([
        "1300.00000",
        "1300.00000",
        "60.00000",
        "800.00000",
      ]);

      // Which rule fired, and how well grounded it is. The nota 8.1
      // confirmations of 2026-08-22 promoted the reduced rates to
      // `confirmed`; every line still records its rule so any future
      // correction remains one query away.
      expect(documentA.snapshot.provenance.map((p) => p.rule)).toEqual([
        "R-RATE-13",
        "R-RATE-13",
        "R-RATE-1",
        "R-RATE-2",
      ]);
      expect(documentA.snapshot.provenance.map((p) => p.confidence)).toEqual([
        "confirmed",
        "confirmed",
        "confirmed",
        "confirmed",
      ]);
      expect(documentA.snapshot.provenance.map((p) => p.catalogRate)).toEqual([
        "13.00",
        "13.00",
        "1.00",
        "2.00",
      ]);

      // Every line resolved against the one version this suite activated, and
      // the provenance says so line by line -- which is what makes the tax
      // reproducible years from now.
      expect(documentA.catalogVersion).toBe(versionId);
      for (const entry of documentA.snapshot.provenance) {
        expect(entry.catalogVersion).toBe(versionId);
      }
    });

    test("the exoneration carries the exonerated RATE and reaches only the covered line", () => {
      const lines = detailLines(documentA.xml);

      // Coverage is per CAByS code: the grant names only the education
      // service, so three of four lines are taxed in full.
      expect(lines[0]).not.toContain("<Exoneracion>");
      expect(lines[1]).not.toContain("<Exoneracion>");
      expect(lines[2]).not.toContain("<Exoneracion>");
      expect(lines[3]).toContain("<Exoneracion>");

      const exonerated = block(lines[3]!, "Exoneracion");
      // 2.00 x 75 / 100 = 1.50. A RATE, not the grant's percentage: this is
      // the field FE 4.4 renamed from 4.3's `PorcentajeExoneracion` precisely
      // because it stopped being one. 1.50 equals neither the tariff (2.00)
      // nor the percentage (75.00), so nothing but the correct formula
      // produces it.
      expect(leafTexts(exonerated, "TarifaExonerada")).toEqual(["1.50"]);
      // 800.00000 x 75 / 100 = 600.00000. An amount of money, from a
      // different base than the rate above.
      expect(leafTexts(exonerated, "MontoExoneracion")).toEqual(["600.00000"]);
      expect(leafTexts(exonerated, "NumeroDocumento")).toEqual([AUTHORIZATION]);

      // The gross tax stays gross on the line; the relief is subtracted once,
      // into ImpuestoNeto. 800.00000 - 600.00000 = 200.00000.
      expect(leafTexts(lines[3]!, "Monto")[0]).toBe("800.00000");
      expect(leafTexts(lines[3]!, "ImpuestoNeto")[0]).toBe("200.00000");

      const line4 = documentA.snapshot.lines[3]!;
      expect(line4.status).toBe("exonerado");
      expect(line4.kind).toBe("servicio");
      expect(
        documentA.snapshot.provenance[3]!.overrides.map((o) => o.rule),
      ).toEqual(["R-EXONERATION"]);
      // And no uncovered line picked up an override it did not earn.
      expect(documentA.snapshot.provenance[0]!.overrides).toEqual([]);
    });

    // -----------------------------------------------------------------------
    // Document B -- the simplificado regime.
    //
    //   L1  harina      1.000 x 10000.00000 = 10000.00000  goods, catalog 13%
    //   L2  consultoria 1.000 x  4000.00000 =  4000.00000  SERVICE, catalog 13%
    //
    // A simplificado issuer charges no IVA, so both lines carry Tarifa 0.00 and
    // Monto 0.00000 despite a 13% catalog rate, both classify as `exento`, and
    // TotalComprobante is simply the sale:
    //   10000.00000 + 4000.00000 + 0.00000 = 14000.00000
    // -----------------------------------------------------------------------

    test("a simplificado issuer's document validates against the XSD", async () => {
      const result = await validateUnsignedFacturaXml(documentB.xml);
      expect(result.errors).toEqual([]);
      expect(result.valid).toBe(true);
    });

    test("a simplificado issuer charges no IVA but keeps the catalog's tariff code", () => {
      const lines = detailLines(documentB.xml);
      expect(lines).toHaveLength(2);

      // The classification survives -- the line is still 13%-rated goods or a
      // 13%-rated service, and the code says so -- while the charge is zero.
      // Tariff code and rate deliberately disagree here, and this is the only
      // place that is proved on an emitted document.
      expect(lines.map((line) => leafTexts(line, "CodigoTarifaIVA")[0])).toEqual([
        "08",
        "08",
      ]);
      expect(lines.map((line) => leafTexts(line, "Tarifa")[0])).toEqual([
        "0.00",
        "0.00",
      ]);
      expect(lines.map((line) => leafTexts(line, "Monto")[0])).toEqual([
        "0.00000",
        "0.00000",
      ]);
      expect(lines.map((line) => leafTexts(line, "ImpuestoNeto")[0])).toEqual([
        "0.00000",
        "0.00000",
      ]);

      // Recorded as an override, not as a rate: the tariff table still
      // answered 13%, and the regime rule is what zeroed the charge.
      for (const entry of documentB.snapshot.provenance) {
        expect(entry.rule).toBe("R-RATE-13");
        expect(entry.catalogRate).toBe("13.00");
        expect(entry.overrides.map((o) => o.rule)).toEqual([
          "R-REGIME-SIMPLIFICADO",
        ]);
      }
    });

    test("a simplificado document's totals fall in the exempt buckets, still split by the catalog", () => {
      const { resumen } = documentB.snapshot;

      expect(resumen).toEqual({
        codigoTipoMoneda: { codigoMoneda: "CRC", tipoCambio: "1.00000" },
        totalServGravados: "0.00000",
        // The split is still catalog-driven with nothing charged: the same two
        // CAByS codes that separated in document A separate here too, one
        // bucket row further down.
        totalServExentos: "4000.00000", // L2
        totalServExonerado: "0.00000",
        totalServNoSujeto: "0.00000",
        totalMercanciasGravadas: "0.00000",
        totalMercanciasExentas: "10000.00000", // L1
        totalMercExonerada: "0.00000",
        totalMercNoSujeta: "0.00000",
        totalGravado: "0.00000",
        totalExento: "14000.00000", // 4000 + 10000
        totalExonerado: "0.00000",
        totalNoSujeto: "0.00000",
        totalVenta: "14000.00000",
        totalDescuentos: "0.00000",
        totalVentaNeta: "14000.00000",
        // No row carries net tax, so the breakdown is empty -- legal, the XSD
        // makes TotalDesgloseImpuesto minOccurs="0".
        totalDesgloseImpuesto: [],
        totalImpuesto: "0.00000",
        totalImpAsumEmisorFabrica: "0.00000",
        totalIVADevuelto: "0.00000",
        totalOtrosCargos: "0.00000",
        medioPago: undefined,
        totalComprobante: "14000.00000", // 14000 + 0
      });

      expect(documentB.snapshot.lines.map((line) => line.status)).toEqual([
        "exento",
        "exento",
      ]);
      expect(documentB.snapshot.lines.map((line) => line.kind)).toEqual([
        "mercancia",
        "servicio",
      ]);
      expect(documentB.snapshot.warnings).toEqual([]);

      const resumenXml = block(documentB.xml, "ResumenFactura");
      expect(leafTexts(resumenXml, "TotalServExentos")).toEqual(["4000.00000"]);
      expect(leafTexts(resumenXml, "TotalMercanciasExentas")).toEqual([
        "10000.00000",
      ]);
      expect(leafTexts(resumenXml, "TotalComprobante")).toEqual(["14000.00000"]);
    });

    // -----------------------------------------------------------------------
    // The rest of the family, through the same derivation.
    //
    // What these prove that the generator's own golden tests cannot: the
    // document a REAL derivation produces -- catalog rates out of Postgres,
    // a live-shaped exoneration grant, three tariff codes and both line
    // kinds -- is schema-valid as a tiquete and as a debit note, not only as
    // a factura. The tax is identical by design; only the envelope moves.
    // -----------------------------------------------------------------------
    describe("the same derived sale, issued as the other document types", () => {
      test("a Tiquete Electronico to an unidentified buyer is XSD-valid", async () => {
        const xml = await issueAs("TE", ANONYMOUS_SALE_A, { regime: "normal" });

        expect(xml).toContain("<TiqueteElectronico");
        expect(xml).not.toContain("<Receptor>");
        const result = await validateUnsignedDocumentXml("TE", xml);
        expect(result.errors).toEqual([]);
        expect(result.valid).toBe(true);
      });

      test("a Nota de Debito carrying its reference is XSD-valid", async () => {
        const xml = await issueAs(
          "ND",
          DEBITED_SALE_A,
          { regime: "normal" },
        );

        expect(xml).toContain("<NotaDebitoElectronica");
        expect(xml).toContain(`<Numero>${REFERENCED_CLAVE}</Numero>`);
        const result = await validateUnsignedDocumentXml("ND", xml);
        expect(result.errors).toEqual([]);
        expect(result.valid).toBe(true);
      });

      test("a Nota de Credito over the same sale carries identical totals to the FE", async () => {
        const xml = await issueAs(
          "NC",
          CREDITED_SALE_A,
          { regime: "normal" },
        );

        // Derivation is type-agnostic: the note credits exactly what the
        // factura charged, down to the ResumenFactura bucket.
        expect(leafTexts(block(xml, "ResumenFactura"), "TotalComprobante")).toEqual(
          leafTexts(block(documentA.xml, "ResumenFactura"), "TotalComprobante"),
        );
        expect((await validateUnsignedDocumentXml("NC", xml)).valid).toBe(true);
      });
    });
  },
);
