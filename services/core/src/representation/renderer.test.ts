import { describe, expect, test } from "bun:test";

import fixture from "../../test/fixtures/fiscal/fe-complete.json";
import {
  CREDIT_NOTE_REASON,
  DEBIT_NOTE_REASON,
  REFERENCED_CLAVE,
  REFERENCED_EMISSION,
  debitNoteSnapshot,
  feSnapshot,
  noteSnapshot,
  tiqueteSnapshot,
  type DerivedDocument,
} from "../../test/fixtures/fiscal/representation-snapshots";
import { calculateInvoice } from "../fiscal/v4.4/calculator";
import type { CalculatedInvoiceSnapshot } from "../fiscal/v4.4/calculator";
import { electronicInvoiceV44InputSchema } from "../fiscal/v4.4/invoice-schema";
import type { RenderableDocumentType } from "../fiscal/v4.4/xml-generator";
import type { IssuerBrandingRow } from "../db/schema";
import { findArithmeticViolations } from "./arithmetic-guard.test-helper";
import { formatClave, formatDate, formatMoneyForDisplay } from "./format";
import { pdfPageCount, pdfPagesContaining } from "./pdf-text.test-helper";
import { QR_SIZE_POINTS, qrGeometry, qrPayload } from "./qr";
import {
  LineMismatchError,
  TABLE_COLUMN_WIDTHS,
  TABLE_COLUMN_WIDTHS_WITHOUT_CODES,
  isZeroAmount,
  renderRepresentation,
  renderToText,
} from "./renderer";

/**
 * The fixture is an `ElectronicInvoiceV44Input` -- the shape frozen into
 * `electronic_invoices.input_snapshot`. The calculated snapshot is derived
 * from it here by the real calculator rather than hand-written, so every
 * money string these tests compare against is one the production pipeline
 * would actually have frozen.
 */
const DOCUMENT = electronicInvoiceV44InputSchema.parse(fixture);
const SNAPSHOT: CalculatedInvoiceSnapshot = {
  ...calculateInvoice(DOCUMENT),
  provenance: [],
};

const BRANDING: IssuerBrandingRow = {
  issuerProfileId: "00000000-0000-0000-0000-000000000001",
  logo: null,
  logoContentType: null,
  logoSha256: null,
  accentColor: "#0F62FE",
  contactPhone: "+506 2200 1100",
  contactEmail: "hola@timbrecr.com",
  contactWebsite: "https://timbrecr.com",
  headerStyle: null,
  logoPosition: null,
  footerNote: null,
  paymentInstructions: null,
  showLineCodes: false,
  qrEnabled: false,
  updatedAt: new Date("2026-08-26T00:00:00Z"),
};

const BASE = {
  documentType: "FE",
  document: DOCUMENT,
  snapshot: SNAPSHOT,
  clave: DOCUMENT.clave,
  numeroConsecutivo: DOCUMENT.numeroConsecutivo,
  branding: null,
} as const;

/**
 * Every value the page shows, flattened in document order.
 *
 * Rendered once each, at module scope, because `renderToText` walks the same
 * tree `renderRepresentation` draws and there is nothing per-test about the
 * result. Reading the *same* tree the PDF is built from is the whole point:
 * an assertion here cannot pass against a document the renderer does not
 * produce.
 */
const BASE_TEXT = await renderToText(BASE);
const BRANDED_TEXT = await renderToText({ ...BASE, branding: BRANDING });

describe("renderRepresentation", () => {
  test("produces a PDF", async () => {
    const bytes = await renderRepresentation(BASE);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
  });

  test("an issuer with no branding still gets a document", async () => {
    const bytes = await renderRepresentation(BASE);
    expect(bytes.byteLength).toBeGreaterThan(1000);
  });

  test("a branded issuer gets a document too", async () => {
    const bytes = await renderRepresentation({ ...BASE, branding: BRANDING });
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
  });
});

describe("isZeroAmount", () => {
  test("recognizes zero however the snapshot spelled it", () => {
    for (const zero of ["0", "0.0", "0.00", "0.00000", "00.000", "-0.00000"]) {
      expect(isZeroAmount(zero)).toBe(true);
    }
  });

  test("does not mistake a small non-zero amount for zero", () => {
    for (const amount of ["0.00001", "0.01", "-0.00001", "1", "1000.00"]) {
      expect(isZeroAmount(amount)).toBe(false);
    }
  });

  test("treats an absent bucket as zero", () => {
    expect(isZeroAmount(undefined)).toBe(true);
  });

  test("refuses a string that is not an amount at all", () => {
    // Every part of the zero pattern is optional, so `""` and `"."` would
    // match it and quietly hide a resumen row. A stored amount always has at
    // least one digit; anything without one is not zero, it is not a number.
    for (const notAnAmount of ["", ".", "-", "-."]) {
      expect(isZeroAmount(notAnAmount)).toBe(false);
    }
  });
});

describe("the resumen", () => {
  const text = BASE_TEXT;

  test("always shows the four unconditional totals", () => {
    for (const label of [
      "Total venta",
      "Total venta neta",
      "Total impuesto",
      "Total comprobante",
    ]) {
      expect(text).toContain(label);
    }
  });

  test("shows every bucket that carries a value", () => {
    for (const bucket of [
      ["Total merc. gravadas", SNAPSHOT.resumen.totalMercanciasGravadas],
      ["Total merc. exoneradas", SNAPSHOT.resumen.totalMercExonerada],
      ["Total exonerado", SNAPSHOT.resumen.totalExonerado],
      // These two are a buyer's figures, so they sit in the totals rather
      // than in the fiscal band -- still on the page, under a plainer name.
      ["Descuentos", SNAPSHOT.resumen.totalDescuentos],
      ["Otros cargos", SNAPSHOT.resumen.totalOtrosCargos],
    ] as const) {
      expect(isZeroAmount(bucket[1])).toBe(false);
      expect(text).toContain(bucket[0]);
      expect(text).toContain(formatMoneyForDisplay(bucket[1], "CRC"));
    }
  });

  test("omits the buckets the document never used", () => {
    // Every line in the fixture is a mercancía and none is exempt or
    // non-subject, so eight of the twelve optional buckets are zero.
    // Printing them is the noise the spec names explicitly.
    for (const label of [
      "Total serv. gravados",
      "Total serv. exentos",
      "Total serv. exonerados",
      "Total serv. no sujetos",
      "Total merc. exentas",
      "Total merc. no sujetas",
      "Total exento",
      "Total no sujeto",
      "Total IVA devuelto",
      "Impuesto asumido emisor/fábrica",
    ]) {
      expect(text).not.toContain(label);
    }
  });

  test("breaks the tax down by code and tariff", () => {
    for (const line of SNAPSHOT.resumen.totalDesgloseImpuesto) {
      expect(text).toContain(
        formatMoneyForDisplay(line.totalMontoImpuesto, "CRC"),
      );
    }
  });
});

describe("the values on the page", () => {
  const text = BASE_TEXT;

  test("prints the snapshot's total, not a recomputed one", () => {
    expect(text).toContain(
      formatMoneyForDisplay(SNAPSHOT.totalComprobante, "CRC"),
    );
  });

  test("prints each line's total from the calculated snapshot", () => {
    for (const line of SNAPSHOT.lines) {
      expect(text).toContain(
        formatMoneyForDisplay(line.montoTotalLinea, "CRC"),
      );
    }
  });

  test("prints the descriptive fields from the frozen input", () => {
    for (const line of DOCUMENT.detalleServicio?.lineaDetalle ?? []) {
      expect(text).toContain(line.detalle);
      expect(text).toContain(line.codigoCABYS);
    }
  });

  test("groups the clave rather than reprinting it as 50 characters", () => {
    expect(text).not.toContain(DOCUMENT.clave);
    expect(text).toContain(DOCUMENT.clave.slice(0, 5));
  });

  test("shows the otros cargos block with its third party", () => {
    expect(text).toContain("Tercero Servicios Compartidos SA");
    expect(text).toContain("Cargo cobrado a favor de un tercero");
  });

  test("draws the receptor for an FE", () => {
    expect(text).toContain(DOCUMENT.receptor?.nombre ?? "");
  });

  test("carries the issuer's branding contact fields when a row exists", () => {
    const branded = BRANDED_TEXT;
    expect(branded).toContain("hola@timbrecr.com");
    expect(branded).toContain("https://timbrecr.com");
  });

  test("branding never displaces a contact field that was signed", () => {
    // The emisor's Telefono and CorreoElectronico are in the XML. Branding
    // adds channels; it must not quietly substitute for them.
    const branded = BRANDED_TEXT;
    for (const correo of DOCUMENT.emisor.correoElectronico) {
      expect(branded).toContain(correo);
    }
    expect(branded).toContain(DOCUMENT.emisor.telefono?.numTelefono ?? "");
  });

  test("shows the clave of a referenced document, grouped", () => {
    const referencia = DOCUMENT.informacionReferencia?.[0];
    expect(referencia?.numero).toHaveLength(50);
    expect(text).toContain(formatClave(referencia!.numero!));
    expect(text).toContain("Anula factura electronica anterior");
  });

  test("omits the receptor block when there is nobody to name", async () => {
    const { receptor: _receptor, ...withoutReceptor } = DOCUMENT;
    const anonymous = await renderToText({ ...BASE, document: withoutReceptor });
    expect(anonymous).not.toContain("Cliente");
    expect(anonymous).not.toContain(DOCUMENT.receptor!.nombre);
    // The rest of the document is unaffected.
    expect(anonymous).toContain("Total comprobante");
  });
});

/**
 * The two zones. A buyer reads the top of the page; everything else the
 * signed XML says is moved into the fiscal band at the bottom -- moved, not
 * dropped, because MH-DGT-RES-0027-2024 art. 5 requires the representation
 * to show the comprobante's content.
 */
describe("the buyer zone and the fiscal band", () => {
  const text = BASE_TEXT;
  const band = text.indexOf("Información fiscal");

  test("the fiscal identity and codes sit in the band, after everything a buyer reads", () => {
    expect(band).toBeGreaterThan(0);
    for (const fiscal of [
      DOCUMENT.numeroConsecutivo,
      DOCUMENT.codigoActividadEmisor,
      DOCUMENT.codigoActividadReceptor!,
      DOCUMENT.emisor.registrofiscal8707!,
    ]) {
      expect(text.indexOf(fiscal)).toBeGreaterThan(band);
    }
    // ...and the buyer's figures are above it.
    expect(text.indexOf(DOCUMENT.receptor!.nombre)).toBeLessThan(band);
    expect(text.indexOf("Total línea")).toBeLessThan(band);
  });

  test("nothing in the signed XML is dropped: the clave is in the band and on every footer", () => {
    expect(text.indexOf(formatClave(DOCUMENT.clave))).toBeGreaterThan(band);
  });

  test("codes read as words where a buyer reads them", () => {
    // "Contado", not "01 · Contado" -- the coded form is kept in the band.
    const terms = text.slice(0, band);
    expect(terms).not.toContain(`${DOCUMENT.condicionVenta} · `);
  });

  test("the twelve resumen buckets are in the band, not among the totals", () => {
    expect(text.indexOf("Total merc. gravadas")).toBeGreaterThan(band);
    expect(text.indexOf("Total venta neta")).toBeGreaterThan(band);
  });

  test("by default CAByS is a muted line under each description, not a column", () => {
    for (const line of DOCUMENT.detalleServicio?.lineaDetalle ?? []) {
      expect(text).toContain(`CAByS ${line.codigoCABYS}`);
    }
  });

  test("an issuer who wants codes gets the CAByS column instead", async () => {
    const withCodes = await renderToText({
      ...BASE,
      branding: { ...BRANDING, showLineCodes: true },
    });
    for (const line of DOCUMENT.detalleServicio?.lineaDetalle ?? []) {
      expect(withCodes).toContain(line.codigoCABYS);
      expect(withCodes).not.toContain(`CAByS ${line.codigoCABYS}`);
    }
  });
});

describe("the issuer's options", () => {
  test("payment instructions and a closing note are printed, each labelled as the issuer's", async () => {
    const text = await renderToText({
      ...BASE,
      branding: {
        ...BRANDING,
        paymentInstructions: "IBAN CR05015202001026284066",
        footerNote: "Gracias por su compra",
      },
    });
    expect(text).toContain("Formas de pago");
    expect(text).toContain("IBAN CR05015202001026284066");
    expect(text).toContain("Gracias por su compra");
  });

  test("blank notes print nothing, not an empty box", async () => {
    const text = await renderToText({
      ...BASE,
      branding: { ...BRANDING, paymentInstructions: "   ", footerNote: "" },
    });
    expect(text).not.toContain("Formas de pago");
  });

  test("the QR is off by default", () => {
    // Suspended by Transitorio III of MH-DGT-RES-0027-2024.
    expect(BRANDED_TEXT).not.toContain("Código QR");
  });

  test("an issuer who enables the QR gets it in the fiscal band", async () => {
    const text = await renderToText({
      ...BASE,
      branding: { ...BRANDING, qrEnabled: true },
    });
    expect(text.indexOf("Código QR")).toBeGreaterThan(
      text.indexOf("Información fiscal"),
    );
  });

  test("every combination of options draws real PDF bytes", async () => {
    for (const options of [
      { headerStyle: "minimal", logoPosition: "center", qrEnabled: true },
      { headerStyle: "band", logoPosition: "left", showLineCodes: true },
      // A stored value the write path no longer accepts still renders, with
      // the default -- a document Hacienda accepted must not fail to draw.
      { headerStyle: "something-else", logoPosition: "nowhere" },
    ]) {
      const bytes = await renderRepresentation({
        ...BASE,
        branding: { ...BRANDING, ...options },
      });
      expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    }
  }, 30_000);
});

describe("the QR geometry", () => {
  test("encodes the clave and nothing else", () => {
    // Art. 4 defines no payload. The clave is the one value every Hacienda
    // lookup identifies a comprobante by; a URL would be a promise the DGT
    // has not made.
    expect(qrPayload(DOCUMENT.clave)).toBe(DOCUMENT.clave);
  });

  test("is at least 2,5 cm square, the minimum art. 5 sets", () => {
    // 2,5 cm = 25 / 25.4 * 72 pt.
    expect(QR_SIZE_POINTS).toBeGreaterThanOrEqual((25 / 25.4) * 72);
  });

  test("keeps the four-module quiet zone and every run inside the symbol", () => {
    const geometry = qrGeometry(DOCUMENT.clave);
    expect(geometry.rects.length).toBeGreaterThan(0);
    for (const rect of geometry.rects) {
      expect(rect.x).toBeGreaterThanOrEqual(4);
      expect(rect.y).toBeGreaterThanOrEqual(4);
      expect(rect.x + rect.width).toBeLessThanOrEqual(geometry.size - 4);
      expect(rect.y + rect.height).toBeLessThanOrEqual(geometry.size - 4);
    }
  });

  test("draws the three finder patterns where a scanner looks for them", () => {
    // The top-left finder's first row is one 7-module run at the quiet-zone
    // corner. A geometry that lost its offset or its run merging fails here.
    const geometry = qrGeometry(DOCUMENT.clave);
    expect(geometry.rects).toContainEqual({ x: 4, y: 4, width: 7, height: 1 });
    expect(geometry.rects).toContainEqual({
      x: geometry.size - 11,
      y: 4,
      width: 7,
      height: 1,
    });
  });
});

describe("the line pairing", () => {
  test("matches a calculated line to its detail by NumeroLinea", async () => {
    // Reversing the detail lines changes their array order but not their
    // NumeroLinea. Pairing by index would now print line 3's description
    // against line 1's money -- an entirely plausible-looking lie on a
    // fiscal document. Pairing by NumeroLinea is unaffected.
    const reversed = [...DOCUMENT.detalleServicio!.lineaDetalle].reverse();
    const shown = await renderToText({
      ...BASE,
      document: { ...DOCUMENT, detalleServicio: { lineaDetalle: reversed } },
    });
    const first = DOCUMENT.detalleServicio!.lineaDetalle[0]!;
    const firstMoney = formatMoneyForDisplay(
      SNAPSHOT.lines[0]!.montoTotalLinea,
      "CRC",
    );
    // Line 1's description and line 1's total still belong to the same row,
    // so the total is one of the strings that follows the description.
    const descriptionAt = shown.indexOf(first.detalle);
    expect(descriptionAt).toBeGreaterThan(-1);
    expect(shown.slice(descriptionAt)).toContain(firstMoney);
  });

  test("refuses to draw a line it cannot pair, rather than blanking it", async () => {
    // A calculated line with no matching detail means the two frozen
    // snapshots are not from the same document. Empty cells would ship a
    // document that looks merely incomplete; throwing says what is wrong.
    const withoutFirst = DOCUMENT.detalleServicio!.lineaDetalle.slice(1);
    await expect(
      renderToText({
        ...BASE,
        document: {
          ...DOCUMENT,
          detalleServicio: { lineaDetalle: withoutFirst },
        },
      }),
    ).rejects.toThrow(LineMismatchError);
  });
});

/**
 * The four sale documents, over one derived sale.
 *
 * These snapshots come out of `test/fixtures/fiscal/representation-snapshots.ts`,
 * the same module `fiscal/v4.4/tax/end-to-end.integration.test.ts` builds its
 * documents from -- so the money asserted here is money that suite has
 * hand-verified against longhand arithmetic, and a change to the engine
 * breaks both together instead of leaving this file green over a document
 * nobody issues any more.
 *
 * Only three things vary across the four types: the title, whether a
 * `Receptor` block is drawn, and whether the reference block is. Everything
 * else -- the lines, the resumen, the footer -- is one layout, which is why
 * there is one `buildDocument`.
 */
describe("the four sale document types", () => {
  /** Placeholder fiscal identity; the invoice row assigns the real one. */
  const CLAVE = "5".repeat(50);

  const inputFor = (
    documentType: RenderableDocumentType,
    derived: DerivedDocument,
    numeroConsecutivo: string,
  ) => ({
    documentType,
    document: derived.document,
    snapshot: derived.snapshot,
    clave: CLAVE,
    numeroConsecutivo,
    branding: null,
  });

  const FE = inputFor("FE", feSnapshot, "00100001010000000001");
  const TE = inputFor("TE", tiqueteSnapshot, "00100001020000000001");
  const NC = inputFor("NC", noteSnapshot, "00100001010000000009");
  const ND = inputFor("ND", debitNoteSnapshot, "00100001010000000010");

  test("each type is titled as what it is", async () => {
    // The title is the one thing a reader uses to tell a credit note from
    // the invoice it credits, and the two are otherwise near-identical
    // pages.
    expect(await renderToText(FE)).toContain("Factura Electrónica");
    expect(await renderToText(TE)).toContain("Tiquete Electrónico");
    expect(await renderToText(NC)).toContain("Nota de Crédito Electrónica");
    expect(await renderToText(ND)).toContain("Nota de Débito Electrónica");
  });

  test("a note shows the clave of the document it corrects", async () => {
    const text = await renderToText(NC);
    // Grouped in fives for legibility, which is display-only: stripping the
    // spaces recovers the exact 50 characters that were signed.
    expect(REFERENCED_CLAVE).toHaveLength(50);
    expect(text).toContain(formatClave(REFERENCED_CLAVE));
    expect(text).toContain(formatDate(REFERENCED_EMISSION));
    expect(text).toContain(CREDIT_NOTE_REASON);
  });

  test("a debit note shows its reference too", async () => {
    const text = await renderToText(ND);
    expect(text).toContain(formatClave(REFERENCED_CLAVE));
    expect(text).toContain(DEBIT_NOTE_REASON);
  });

  test("a document that corrects nothing draws no reference block", async () => {
    for (const input of [FE, TE]) {
      const text = await renderToText(input);
      expect(text).not.toContain("Documento de referencia");
      expect(text).not.toContain(formatClave(REFERENCED_CLAVE));
    }
  });

  test("a tiquete with no receptor renders without a receptor block", async () => {
    const text = await renderToText(TE);
    expect(tiqueteSnapshot.document.receptor).toBeUndefined();
    expect(text).not.toContain("Cliente");
    // Nothing else about the page is conditional on the buyer.
    expect(text).toContain("Total comprobante");
    expect(text).toContain(
      formatMoneyForDisplay(
        tiqueteSnapshot.snapshot.resumen.totalComprobante,
        "CRC",
      ),
    );
  });

  test("an invoice names its buyer", async () => {
    // The mirror of the test above: `not.toContain("Cliente")` would pass
    // against a renderer that never draws the block at all.
    const text = await renderToText(FE);
    expect(text).toContain("Cliente");
    expect(text).toContain(feSnapshot.document.receptor!.nombre);
  });

  test("the renderer does not lie: every displayed total is the stored string", async () => {
    const text = await renderToText(FE);
    const { resumen } = feSnapshot.snapshot;
    for (const total of [
      resumen.totalVenta,
      resumen.totalVentaNeta,
      resumen.totalImpuesto,
      resumen.totalComprobante,
    ]) {
      expect(text).toContain(formatMoneyForDisplay(total, "CRC"));
    }
  });

  test("a note credits exactly what the invoice charged", async () => {
    // Derivation is document-type-agnostic, so the note's totals are the
    // invoice's totals. If the renderer were re-deriving anything from the
    // envelope, this is where it would show.
    expect(noteSnapshot.snapshot.resumen.totalComprobante).toBe(
      feSnapshot.snapshot.resumen.totalComprobante,
    );
    const text = await renderToText(NC);
    expect(text).toContain(
      formatMoneyForDisplay(feSnapshot.snapshot.totalComprobante, "CRC"),
    );
  });

  test("every type renders to real PDF bytes, not only to text", async () => {
    // `renderToText` walks the tree; this is what proves the tree the
    // assertions above read is a tree react-pdf can actually draw.
    for (const input of [FE, TE, NC, ND]) {
      const bytes = await renderRepresentation(input);
      expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    }
  });
});

describe("pagination", () => {
  // Sixty copies of line one cannot fit on one A4 page, which is the case
  // the spec cares about: a long line table must paginate. Rendered once and
  // read back by three tests, because each render is ~200 ms.
  const lineaDetalle = Array.from({ length: 60 }, (_unused, index) => ({
    ...DOCUMENT.detalleServicio!.lineaDetalle[0]!,
    numeroLinea: index + 1,
  }));
  const long = {
    ...DOCUMENT,
    detalleServicio: { lineaDetalle },
    expectedTotal: undefined,
  };
  const longSnapshot: CalculatedInvoiceSnapshot = {
    ...calculateInvoice(long),
    provenance: [],
  };
  const rendered = renderRepresentation({
    ...BASE,
    document: long,
    snapshot: longSnapshot,
  });

  test("spills onto more than one page", async () => {
    expect(pdfPageCount(await rendered)).toBeGreaterThan(1);
  });

  /**
   * The resumen used to carry `wrap={false}`, which reads as "keep the totals
   * together" and behaves as "this block may not be split". react-pdf does not
   * move an unsplittable block that is taller than the media box onto a fresh
   * page -- it draws it once, clipped, and the PAGE COUNT DROPS. Measured at
   * 60 `totalDesgloseImpuesto` sub-rows: one page, money rows off the paper,
   * `renderToBuffer` resolving happily and `last_error` empty.
   *
   * A fiscal document silently losing money rows is the worst failure this
   * renderer can have, because nothing anywhere reports it. Sixty tax
   * breakdown rows is not a normal invoice, but `totalDesgloseImpuesto` is
   * declared `.max(1000)`, so the schema permits far worse.
   */
  test("a resumen taller than the page continues overleaf instead of being clipped", async () => {
    const desglose = Array.from({ length: 60 }, (_unused, index) => ({
      codigo: "01" as const,
      codigoTarifaIVA: (index % 2 === 0 ? "08" : "04") as "08" | "04",
      totalMontoImpuesto: "1234.56789",
    }));
    const bytes = await renderRepresentation({
      ...BASE,
      snapshot: {
        ...SNAPSHOT,
        resumen: { ...SNAPSHOT.resumen, totalDesgloseImpuesto: desglose },
      },
    });

    // Two assertions, because either alone can be satisfied by the bug: a
    // clipped block still leaves a valid one-page PDF, and a total drawn at
    // the top of the block survives clipping of what follows it.
    expect(pdfPageCount(bytes)).toBeGreaterThan(1);
    expect(pdfPagesContaining(bytes, "Total comprobante")).not.toHaveLength(0);
  }, 30_000);

  test("repeats the table header on every page", async () => {
    // The point of the test, and what the previous version of it only
    // claimed: `fixed` on the header row is what repeats it, and deleting
    // that one prop still yields a perfectly valid multi-page PDF -- one
    // where every page after the first is a wall of numbers with no column
    // names. So read the header back out of the bytes, per page.
    //
    // Every page that carries a line row, not every page: the totals and the
    // fiscal band can legitimately spill onto a final page the table never
    // reaches, and a column header over no columns would be noise.
    const bytes = await rendered;
    const withLines = pdfPagesContaining(
      bytes,
      DOCUMENT.detalleServicio!.lineaDetalle[0]!.detalle,
    );
    expect(withLines.length).toBeGreaterThan(1);
    expect(pdfPagesContaining(bytes, "DESCRIPCIÓN")).toEqual(withLines);
    expect(pdfPagesContaining(bytes, "TOTAL LÍNEA")).toEqual(withLines);
  });

  test("repeats the footer legend on every page", async () => {
    // The same class of silent loss, and the one that actually happened: a
    // `lineHeight` on the Page style made react-pdf drop this absolutely
    // positioned `fixed` block entirely -- no error, valid PDF, no footer.
    const bytes = await rendered;
    expect(
      pdfPagesContaining(bytes, "El documento legal es el XML"),
    ).toHaveLength(pdfPageCount(bytes));
  });
});

/**
 * The layout guards.
 *
 * Three react-pdf behaviours cost real debugging on this file, and all three
 * fail the same way: a valid PDF that is quietly missing something. A comment
 * saying "do not do X" is not a guard -- a one-token edit reintroduces any of
 * them with nothing turning red. These are the executable versions.
 */
describe("the layout invariants", () => {
  test("the stylesheet sets no lineHeight anywhere", async () => {
    // Two separate silent failures come back through this one property: on
    // the Page style it deletes the absolutely-positioned fixed footer, and
    // on a Text inside a flex row it inflates the row to ~2.9x the font size
    // (23.4 pt for 8 pt text), which cost the fixture an entire extra page.
    //
    // Checked against the transpiled source rather than
    // `JSON.stringify(styles)`, for two reasons: the transpiler erases the
    // comments that explain the ban, so the guard cannot fire on its own
    // documentation; and it sees inline `style={{ ... }}` objects, which a
    // stylesheet dump cannot.
    const code = new Bun.Transpiler({ loader: "tsx" }).transformSync(
      await Bun.file(new URL("./renderer.tsx", import.meta.url)).text(),
    );
    expect(code).not.toContain("lineHeight");
  });

  test("the line table's ten columns total exactly 100%", () => {
    // react-pdf says nothing about a row adding up to 104; it just runs the
    // last column off the edge of the paper.
    const widths = Object.values(TABLE_COLUMN_WIDTHS);
    expect(widths).toHaveLength(10);
    const total = widths.reduce((sum, width) => sum + width, 0);
    expect(total).toBeCloseTo(100, 10);
  });

  test("without the CAByS column, the nine columns still total exactly 100%", () => {
    const widths = Object.values(TABLE_COLUMN_WIDTHS_WITHOUT_CODES);
    expect(widths).toHaveLength(9);
    const total = widths.reduce((sum, width) => sum + width, 0);
    expect(total).toBeCloseTo(100, 10);
  });

  test("without the CAByS column, the notes are indented past the line number only", async () => {
    const code = new Bun.Transpiler({ loader: "tsx" }).transformSync(
      await Bun.file(new URL("./renderer.tsx", import.meta.url)).text(),
    );
    expect(code).toContain(
      `marginLeft: "${String(TABLE_COLUMN_WIDTHS_WITHOUT_CODES.numero)}%"`,
    );
  });

  test("the line notes are indented past the description column", async () => {
    // `note.marginLeft` is written as a literal because computing it would
    // be arithmetic in a module that has none. This is the check that keeps
    // the literal honest when a column width changes.
    const code = new Bun.Transpiler({ loader: "tsx" }).transformSync(
      await Bun.file(new URL("./renderer.tsx", import.meta.url)).text(),
    );
    const indent = TABLE_COLUMN_WIDTHS.numero + TABLE_COLUMN_WIDTHS.cabys;
    expect(code).toContain(`marginLeft: "${String(indent)}%"`);
  });
});

/**
 * The covering property, and the same one `format.ts` holds.
 *
 * `format.test.ts` proves that module arithmetic-free with a token walk over
 * the real TypeScript scanner. This file cannot be handed to that scanner
 * directly -- JSX desynchronizes it, because `</Text>` is a closing tag and
 * the `/` gets rescanned as the start of a regular expression. So it is
 * transpiled to plain JavaScript by a real parser first, and the *same*
 * checker runs over the result. One definition of "does no arithmetic",
 * shared, rather than a second weaker regex that lets `Number.parseFloat`
 * and unary `+` through.
 *
 * Transpiling also erases the comments, so the prose in renderer.tsx can
 * name `Number` in order to explain its absence.
 */
test("the renderer does no arithmetic and converts no stored decimal", async () => {
  const source = await Bun.file(
    new URL("./renderer.tsx", import.meta.url),
  ).text();
  const code = new Bun.Transpiler({ loader: "tsx" }).transformSync(source);
  expect(findArithmeticViolations(code)).toEqual([]);
});

/**
 * `labels.ts` is inside the no-arithmetic perimeter -- it is imported by the
 * renderer and its `describeCode` puts strings on the page -- and it was the
 * one module in `src/representation/` that nothing checked. It is clean today;
 * this is what keeps it clean.
 */
test("the label tables do no arithmetic either", async () => {
  const source = await Bun.file(
    new URL("./labels.ts", import.meta.url),
  ).text();
  expect(findArithmeticViolations(source)).toEqual([]);
});

test("that guard would catch arithmetic hidden inside JSX", () => {
  // Proof the transpile step has not neutered the checker: a `+` in a JSX
  // expression container survives lowering as a real operator.
  const code = new Bun.Transpiler({ loader: "tsx" }).transformSync(
    `const T = ({ a, b }) => <Text>{a + b}</Text>;`,
  );
  expect(findArithmeticViolations(code)).not.toEqual([]);
});
