import { inflateStreams, pdfPageCount } from "./pdf-content";

export { pdfPageCount };

/**
 * Reads text back out of a rendered PDF, per page.
 *
 * Asserting on the element tree proves what the layout *intended*. It cannot
 * prove what reached the page: react-pdf drops an absolutely-positioned
 * `fixed` footer without a word of complaint if the Page style carries a
 * `lineHeight`, and a table header marked `fixed` either repeats on page two
 * or quietly does not. Both are invisible to a tree walk and both were real
 * regressions here, so the guards against them have to read the bytes.
 *
 * The bytes do not contain readable text. react-pdf embeds a subsetted
 * TrueType font and writes glyph indices -- `<00010002> Tj` -- so the same
 * letter has a different code in a different document. What it also writes,
 * for every subset, is a `/ToUnicode` CMap: the table a PDF reader uses to
 * turn those indices back into characters when you copy a selection. This
 * inverts that table and asks the narrow question a test needs -- "does this
 * phrase appear on this page?" -- by encoding the phrase into glyph indices
 * and searching for them, rather than by decoding the whole page.
 *
 * Being a presence check rather than a decoder is what keeps it short and
 * keeps it honest: no assumption about how a run is split by kerning, and
 * no need to resolve which font resource is active at a given offset. Every
 * CMap in the file is tried, and a phrase found under any of them counts.
 */

/** `"0066 0069"` -> `"fi"`; a single `"0041"` -> `"A"`. */
function decodeUnits(hex: string): string {
  return hex
    .trim()
    .split(/\s+/)
    .map((unit) => String.fromCodePoint(Number.parseInt(unit, 16)))
    .join("");
}

/**
 * Inverts one `/ToUnicode` CMap into text -> glyph-index-hex. Handles both
 * forms react-pdf emits: `beginbfrange` with an array of targets, and
 * `beginbfchar` pairs.
 *
 * A target may be several code units rather than one -- `<0066 0069>` is the
 * `fi` ligature, a single glyph standing for two letters. Those entries must
 * be parsed rather than skipped: they occupy a position in the array, so
 * ignoring one shifts every glyph index after it by one and silently
 * mis-decodes the rest of the font. That is not hypothetical; it is what this
 * helper did on its first draft, and it made the footer look absent.
 */
function invertCMap(cmap: string): Map<string, string> {
  const inverse = new Map<string, string>();
  const remember = (text: string, code: string): void => {
    if (!inverse.has(text)) inverse.set(text, code);
  };

  for (const [, block] of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const entries = (block ?? "").matchAll(
      /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([^\]]*)\]/g,
    );
    for (const [, lowHex, , targets] of entries) {
      const low = Number.parseInt(lowHex ?? "0", 16);
      const units = [...(targets ?? "").matchAll(/<([0-9a-fA-F\s]+)>/g)];
      units.forEach((unit, offset) => {
        remember(
          decodeUnits(unit[1] ?? "0"),
          (low + offset).toString(16).padStart(4, "0"),
        );
      });
    }
  }

  for (const [, block] of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    const entries = (block ?? "").matchAll(
      /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F\s]+)>/g,
    );
    for (const [, codeHex, unitHex] of entries) {
      remember(
        decodeUnits(unitHex ?? "0"),
        (codeHex ?? "").toLowerCase().padStart(4, "0"),
      );
    }
  }

  return inverse;
}

/**
 * Encodes a phrase into glyph indices under one inverted CMap, or returns
 * `undefined` when the font has no glyph for something in it. Longest match
 * first, so a `fi` in the phrase is encoded as the ligature the shaper would
 * actually have emitted rather than as two separate letters.
 */
function encodePhrase(
  phrase: string,
  inverse: Map<string, string>,
): string | undefined {
  const longest = Math.max(...[...inverse.keys()].map((key) => key.length), 1);
  const codes: string[] = [];
  let at = 0;
  while (at < phrase.length) {
    let matched: string | undefined;
    for (let span = longest; span >= 1; span--) {
      const code = inverse.get(phrase.slice(at, at + span));
      if (code !== undefined) {
        matched = code;
        at += span;
        break;
      }
    }
    if (matched === undefined) return undefined;
    codes.push(matched);
  }
  return codes.join("");
}

/**
 * Every glyph index shown on one page, as one lowercase hex string.
 *
 * Kerning splits a single word across several `<...>` chunks inside one `TJ`
 * array; concatenating them in order puts the word back together. Dictionary
 * syntax (`<<`) never matches, because the pattern requires a hex digit
 * immediately after the `<`.
 */
function pageGlyphHex(contentStream: string): string {
  return [...contentStream.matchAll(/<([0-9a-fA-F]+)>/g)]
    .map(([, hex]) => (hex ?? "").toLowerCase())
    .join("");
}

/**
 * The 1-based page numbers on which `phrase` appears. Empty when it appears
 * nowhere -- which is the assertion that catches a silently dropped footer.
 */
export function pdfPagesContaining(
  bytes: Uint8Array,
  phrase: string,
): number[] {
  const streams = inflateStreams(bytes);
  const cmaps = streams
    .filter(
      (stream) =>
        stream.includes("beginbfrange") || stream.includes("beginbfchar"),
    )
    .map(invertCMap);

  const encodings = cmaps
    .map((inverse) => encodePhrase(phrase, inverse))
    .filter((encoded): encoded is string => encoded !== undefined);
  if (encodings.length === 0) return [];

  const pages = streams.filter((stream) => stream.includes("BT"));
  return pages
    .map((stream, index) => ({ hex: pageGlyphHex(stream), page: index + 1 }))
    .filter(({ hex }) => encodings.some((encoded) => hex.includes(encoded)))
    .map(({ page }) => page);
}
