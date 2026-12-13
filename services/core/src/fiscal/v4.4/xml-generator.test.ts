import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import fixtureDocument from "../../../test/fixtures/fiscal/fe-complete.json";
import {
  electronicInvoiceV44InputSchema,
  type ElectronicInvoiceV44Input,
} from "./invoice-schema";
import { calculateInvoice } from "./calculator";
import {
  ELECTRONIC_DOCUMENT_ROOTS,
  generateElectronicDocumentXml,
  generateFacturaElectronicaXml,
  FE_V44_NAMESPACE,
} from "./xml-generator";

/**
 * Deterministic XML generation.
 *
 * The generator is fed `calculateInvoice(parsed fe-complete.json)` — the same
 * fixture Tasks 5/6 use — and must emit the unsigned FacturaElectronica document
 * in exact XSD `xs:sequence` order, in the FE target namespace, with every
 * decimal/code string round-tripping byte-exact.
 */

const input: ElectronicInvoiceV44Input =
  electronicInvoiceV44InputSchema.parse(fixtureDocument);
const calculated = calculateInvoice(input);
const xml = generateFacturaElectronicaXml(input, calculated);

/** The committed golden fixture, read as raw bytes (no line-ending rewriting). */
const goldenXml = readFileSync(
  join(import.meta.dir, "../../../test/fixtures/fiscal/fe-complete.xml"),
  "utf8",
);

/** Return the ordered list of direct child element names of an element. */
function directChildTags(source: string, parentIndentSpaces: number): string[] {
  const indent = " ".repeat(parentIndentSpaces);
  const names: string[] = [];
  const re = new RegExp(`^${indent}<([A-Za-z0-9]+)(?:[ >/])`, "gm");
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    names.push(m[1]!);
  }
  return names;
}

/** Slice out the inner text of the first <name> … </name> block (greedy). */
function elementBlock(source: string, name: string): string {
  const start = source.indexOf(`<${name}`);
  const end = source.lastIndexOf(`</${name}>`);
  if (start < 0 || end < 0) return "";
  return source.slice(start, end);
}

describe("generateFacturaElectronicaXml — document shape", () => {
  test("starts with an XML declaration", () => {
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
  });

  test("root declares the FE target namespace as the default (unprefixed) namespace", () => {
    expect(xml).toContain(
      `<FacturaElectronica xmlns="${FE_V44_NAMESPACE}">`,
    );
    expect(FE_V44_NAMESPACE).toBe(
      "https://cdn.comprobanteselectronicos.go.cr/xml-schemas/v4.4/facturaElectronica",
    );
  });

  test("does NOT declare a ds prefix or emit a Signature element (signing happens downstream)", () => {
    expect(xml).not.toContain("xmlns:ds");
    expect(xml).not.toContain("Signature");
    expect(xml).not.toContain("<ds:");
  });

  test("every FE element is unprefixed (default namespace, no colon in tag names)", () => {
    // No opening tag of the form <prefix:Name …>
    expect(/<[A-Za-z0-9]+:[A-Za-z0-9]+/.test(xml)).toBe(false);
  });
});

describe("generateFacturaElectronicaXml — XSD sequence order", () => {
  test("root children appear in exact XSD order (Signature omitted)", () => {
    const children = directChildTags(xml, 2);
    expect(children).toEqual([
      "Clave",
      "ProveedorSistemas",
      "CodigoActividadEmisor",
      "CodigoActividadReceptor",
      "NumeroConsecutivo",
      "FechaEmision",
      "Emisor",
      "Receptor",
      "CondicionVenta",
      "PlazoCredito",
      "DetalleServicio",
      "OtrosCargos",
      "OtrosCargos",
      "ResumenFactura",
      "InformacionReferencia",
      "InformacionReferencia",
      "Otros",
    ]);
  });

  test("Emisor children follow EmisorType sequence", () => {
    const emisor = elementBlock(xml, "Emisor");
    const children = directChildTags(emisor, 4);
    expect(children).toEqual([
      "Nombre",
      "Identificacion",
      "Registrofiscal8707",
      "NombreComercial",
      "Ubicacion",
      "Telefono",
      "CorreoElectronico",
      "CorreoElectronico",
    ]);
  });

  test("Impuesto children follow ImpuestoType sequence (Codigo…Monto…Exoneracion)", () => {
    // Line 3 carries an Exoneracion; assert Monto precedes Exoneracion and
    // CodigoTarifaIVA/Tarifa precede Monto.
    const codigoTarifaIdx = xml.indexOf("<CodigoTarifaIVA>08</CodigoTarifaIVA>");
    const montoIdx = xml.indexOf("<Monto>1040000.00000</Monto>");
    const exoIdx = xml.indexOf("<Exoneracion>");
    expect(codigoTarifaIdx).toBeGreaterThan(-1);
    expect(montoIdx).toBeGreaterThan(codigoTarifaIdx);
    expect(exoIdx).toBeGreaterThan(montoIdx);
  });

  test("ResumenFactura children follow ResumenFactura sequence", () => {
    const resumen = elementBlock(xml, "ResumenFactura");
    const children = directChildTags(resumen, 4);
    // First and last are fixed; TotalDesgloseImpuesto/MedioPago repeat.
    expect(children[0]).toBe("CodigoTipoMoneda");
    expect(children.at(-1)).toBe("TotalComprobante");
    // TotalVenta precedes TotalVentaNeta precedes TotalComprobante.
    expect(children.indexOf("TotalVenta")).toBeLessThan(
      children.indexOf("TotalVentaNeta"),
    );
    expect(children.indexOf("TotalVentaNeta")).toBeLessThan(
      children.indexOf("TotalComprobante"),
    );
  });

  test("surtido bundle emits DetalleSurtido with two components in order", () => {
    const detalleSurtido = elementBlock(xml, "DetalleSurtido");
    const components = detalleSurtido.match(/<LineaDetalleSurtido>/g) ?? [];
    expect(components.length).toBe(2);
    // Component A (CABYS …0) precedes component B (CABYS …1).
    expect(xml.indexOf("<CodigoCABYSSurtido>2310100000000")).toBeLessThan(
      xml.indexOf("<CodigoCABYSSurtido>2310100000001"),
    );
  });
});

describe("generateFacturaElectronicaXml — value round-trips", () => {
  test("decimal strings appear byte-exact (no precision reformatting)", () => {
    expect(xml).toContain("<PrecioUnitario>50000.00000</PrecioUnitario>");
    expect(xml).toContain("<TipoCambio>1.00000</TipoCambio>");
    expect(xml).toContain("<Cantidad>2.000</Cantidad>");
    expect(xml).toContain("<TarifaExonerada>13.00</TarifaExonerada>");
    expect(xml).toContain("<ProporcionSurtido>0.20000</ProporcionSurtido>");
    // A value that a naive Number() round-trip would mangle stays intact.
    expect(xml).toContain("<MontoTotalLinea>8000000.00000</MontoTotalLinea>");
  });

  test("code-table values round-trip verbatim", () => {
    expect(xml).toContain("<CodigoMoneda>CRC</CodigoMoneda>");
    expect(xml).toContain("<UnidadMedida>Unid</UnidadMedida>");
    expect(xml).toContain("<CondicionVenta>02</CondicionVenta>");
  });

  test("authoritative calculated totals are emitted (not the input's copies)", () => {
    // The emitted ResumenFactura reflects the authoritative recomputation,
    // which deliberately differs from the fixture input's illustrative resumen
    // (no esServicio hints -> all lines default to mercancía; gross line amounts
    // feed the buckets; line 3 is classified exonerado). Proving the generator
    // emits the *calculated* total, not the input's copy, is the point.
    expect(calculated.resumen.totalComprobante).toBe("8136020.00000");
    expect(input.resumenFactura.totalComprobante).toBe("8141020.00000");
    expect(xml).toContain(
      "<TotalComprobante>8136020.00000</TotalComprobante>",
    );
    expect(xml).not.toContain(
      "<TotalComprobante>8141020.00000</TotalComprobante>",
    );
  });

  test("Otros/OtroTexto emits the optional codigo attribute", () => {
    expect(xml).toContain(
      '<OtroTexto codigo="1">Documento generado por la plataforma Timbre</OtroTexto>',
    );
  });

  test("integer fields are emitted without decimal reformatting", () => {
    expect(xml).toContain("<NumeroLinea>1</NumeroLinea>");
    expect(xml).toContain("<PlazoCredito>30</PlazoCredito>");
    expect(xml).toContain("<Articulo>12</Articulo>");
  });
});

describe("generateFacturaElectronicaXml — escaping & determinism", () => {
  test("is deterministic (same inputs -> identical bytes)", () => {
    const again = generateFacturaElectronicaXml(input, calculateInvoice(input));
    expect(again).toBe(xml);
  });

  test("XML metacharacters in text content are escaped", () => {
    const withAmpersand: ElectronicInvoiceV44Input = {
      ...input,
      emisor: { ...input.emisor, nombre: "Tim & Bre <SA>" },
    };
    const out = generateFacturaElectronicaXml(
      withAmpersand,
      calculateInvoice(withAmpersand),
    );
    expect(out).toContain("<Nombre>Tim &amp; Bre &lt;SA&gt;</Nombre>");
    expect(out).not.toContain("Tim & Bre <SA>");
  });
});

describe("generateFacturaElectronicaXml — golden fixture", () => {
  test("matches the committed fe-complete.xml byte-for-byte", () => {
    expect(xml).toBe(goldenXml);
  });
});

/**
 * The rest of the v4.4 family. Every type shares FE's child vocabulary, so
 * what these cover is exactly what does NOT carry over: the envelope (root
 * plus target namespace), and the two elements the Tiquete's schema has no
 * declaration for at all.
 */
describe("generateElectronicDocumentXml — the document family", () => {
  /** The fixture minus the two elements TiqueteElectronico_V4.4.xsd omits. */
  function tiqueteInput(): ElectronicInvoiceV44Input {
    const { codigoActividadReceptor: _dropped, ...rest } = input;
    return {
      ...rest,
      detalleServicio: {
        lineaDetalle: (input.detalleServicio?.lineaDetalle ?? []).map((line) => {
          const { tipoTransaccion: _also, ...keep } = line;
          return keep;
        }),
      },
    } as ElectronicInvoiceV44Input;
  }

  test("a Tiquete Electronico is rooted in its own element and namespace", () => {
    const te = generateElectronicDocumentXml("TE", tiqueteInput(), calculateInvoice(tiqueteInput()));

    expect(te).toContain(
      '<TiqueteElectronico xmlns="https://cdn.comprobanteselectronicos.go.cr/xml-schemas/v4.4/tiqueteElectronico">',
    );
    expect(te.trimEnd().endsWith("</TiqueteElectronico>")).toBe(true);
  });

  test("a Nota de Debito is rooted in its own element and namespace", () => {
    const nd = generateElectronicDocumentXml("ND", input, calculated);

    expect(nd).toContain(
      '<NotaDebitoElectronica xmlns="https://cdn.comprobanteselectronicos.go.cr/xml-schemas/v4.4/notaDebitoElectronica">',
    );
    expect(nd.trimEnd().endsWith("</NotaDebitoElectronica>")).toBe(true);
  });

  test("a Tiquete refuses CodigoActividadReceptor, which its schema never declares", () => {
    expect(() =>
      generateElectronicDocumentXml("TE", input, calculated),
    ).toThrow(/CodigoActividadReceptor/);
  });

  test("a Tiquete refuses a line's TipoTransaccion, which its schema never declares", () => {
    const { codigoActividadReceptor: _dropped, ...rest } = input;
    const withTipoTransaccion = rest as ElectronicInvoiceV44Input;

    expect(() =>
      generateElectronicDocumentXml("TE", withTipoTransaccion, calculated),
    ).toThrow(/TipoTransaccion/);
  });

  test("an unmapped document type is refused, never rendered into a nameless root", () => {
    expect(() =>
      generateElectronicDocumentXml(
        "FEC" as keyof typeof ELECTRONIC_DOCUMENT_ROOTS,
        input,
        calculated,
      ),
    ).toThrow(/FEC/);
  });
});
