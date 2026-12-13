import { deflateSync } from "node:zlib";
import { describe, expect, test } from "bun:test";
import { pdfPageCount } from "./pdf-content";

/** A minimal, syntactically valid PDF object stream wrapper around `body`. */
function pdfWithStream(body: string): Uint8Array {
  const compressed = deflateSync(Buffer.from(body, "latin1"));
  const wrapped = `%PDF-1.7\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`;
  return new Uint8Array(
    Buffer.concat([
      Buffer.from(wrapped, "latin1"),
      compressed,
      Buffer.from("\nendstream\nendobj\n", "latin1"),
    ]),
  );
}

describe("pdfPageCount", () => {
  test("counts a page whose content stream drew text (a BT block)", () => {
    const bytes = pdfWithStream("BT /F1 12 Tf (hello) Tj ET");
    expect(pdfPageCount(bytes)).toBe(1);
  });

  test("is zero for a page whose content stream never drew text", () => {
    // Exactly the shape a render cut short by memory pressure leaves behind:
    // a real, Flate-compressed content stream (so the file has real bytes)
    // with graphics-state setup but no BT/ET text block inside it.
    const bytes = pdfWithStream("q 1 0 0 1 0 0 cm Q");
    expect(pdfPageCount(bytes)).toBe(0);
  });

  test("is zero for bytes with no PDF stream at all", () => {
    expect(pdfPageCount(new TextEncoder().encode("not a pdf"))).toBe(0);
  });
});
