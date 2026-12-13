import { inflateSync } from "node:zlib";

/**
 * Whether a rendered PDF actually drew anything, read from the bytes
 * themselves rather than trusted from a successful `renderToBuffer` call.
 *
 * `renderToBuffer` resolving is not proof of a readable document: a render
 * cut short by memory pressure (see `renderer.ts`'s `renderRepresentation`,
 * which calls `pdfPageCount` on its own output before accepting it) can still
 * produce a structurally valid PDF -- fonts embedded, page tree present --
 * that never reached the step that draws text onto the page. Every `<Text>`
 * react-pdf draws sits inside a `BT`/`ET` (Begin Text/End Text) block in the
 * page's content stream, so a page with no `BT` block drew nothing, no
 * matter how large the file is.
 *
 * Kept separate from `pdf-text.test-helper.ts`'s phrase-search (which needs
 * this same stream-reading step) so a production module never has to import
 * a `.test-helper.ts` file.
 */

/** One inflated stream, in the order the objects appear in the file. */
export function inflateStreams(bytes: Uint8Array): string[] {
  const buf = Buffer.from(bytes);
  const streams: string[] = [];
  let cursor = 0;
  while (true) {
    const start = buf.indexOf("stream", cursor);
    if (start < 0) break;
    let from = start + "stream".length;
    if (buf[from] === 0x0d) from++;
    if (buf[from] === 0x0a) from++;
    const end = buf.indexOf("endstream", from);
    if (end < 0) break;
    const raw = buf.subarray(from, end);
    try {
      streams.push(inflateSync(raw).toString("latin1"));
    } catch {
      // Not every stream is Flate-encoded; an uncompressed one is usable
      // as-is, and a font program that decodes to nothing useful simply
      // never matches the patterns below.
      streams.push(raw.toString("latin1"));
    }
    cursor = end + "endstream".length;
  }
  return streams;
}

/** How many pages carry a `BT` (drawn text) block. */
export function pdfPageCount(bytes: Uint8Array): number {
  return inflateStreams(bytes).filter((stream) => stream.includes("BT")).length;
}
