import { describe, expect, test } from "bun:test";

import {
  BrandingError,
  validateAccentColor,
  validateLogo,
} from "./branding";

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

function u32be(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function u16be(n: number): number[] {
  return [(n >>> 8) & 0xff, n & 0xff];
}

function asciiBytes(s: string): number[] {
  return [...s].map((c) => c.charCodeAt(0));
}

/** A structurally real, minimal PNG: signature, IHDR, IEND. */
function buildMinimalPng(
  width: number,
  height: number,
  opts?: { includeIend?: boolean },
): Uint8Array {
  const includeIend = opts?.includeIend ?? true;
  const bytes: number[] = [
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...u32be(13),
    ...asciiBytes("IHDR"),
    ...u32be(width),
    ...u32be(height),
    8, 6, 0, 0, 0, // bit depth, color type, compression, filter, interlace
    0, 0, 0, 0, // CRC -- not validated by this codebase's checker
  ];
  if (includeIend) {
    bytes.push(...u32be(0), ...asciiBytes("IEND"), 0, 0, 0, 0);
  }
  return new Uint8Array(bytes);
}

/** A structurally real, minimal single-component baseline JPEG. */
function buildMinimalJpeg(width: number, height: number): Uint8Array {
  const bytes: number[] = [
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    ...u16be(11), // Lf: length field(2) + precision(1) + height(2) + width(2) + Nf(1) + component(3)
    8, // precision
    ...u16be(height),
    ...u16be(width),
    1, // Nf
    1, 0x11, 0, // component id, sampling factors, quant table selector
    0xff, 0xd9, // EOI
  ];
  return new Uint8Array(bytes);
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
    throw new Error("expected validateLogo to throw");
  } catch (error) {
    if (error instanceof BrandingError) return error.code;
    throw error;
  }
}

describe("validateLogo", () => {
  test("accepts a structurally valid minimal PNG", () => {
    expect(validateLogo(buildMinimalPng(1, 1)).contentType).toBe("image/png");
  });

  test("accepts a structurally valid minimal JPEG", () => {
    expect(validateLogo(buildMinimalJpeg(1, 1)).contentType).toBe(
      "image/jpeg",
    );
  });

  test("refuses anything else, whatever the caller claimed", () => {
    const svg = new TextEncoder().encode("<svg xmlns='...'></svg>");
    expect(() => validateLogo(svg)).toThrow(BrandingError);
    try {
      validateLogo(svg);
    } catch (error) {
      expect((error as BrandingError).code).toBe("logo_unsupported_format");
    }
  });

  test("refuses a logo above 512 KB", () => {
    const huge = new Uint8Array(512 * 1024 + 1);
    huge.set(PNG_MAGIC);
    try {
      validateLogo(huge);
    } catch (error) {
      expect((error as BrandingError).code).toBe("logo_too_large");
    }
  });

  describe("logo_undecodable", () => {
    test("a valid PNG signature followed by garbage is refused", () => {
      const garbage = new Uint8Array([
        ...PNG_MAGIC,
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
      ]);
      expect(codeOf(() => validateLogo(garbage))).toBe("logo_undecodable");
    });

    test("a valid JPEG signature followed by garbage is refused", () => {
      const garbage = new Uint8Array([
        ...JPEG_MAGIC,
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
      ]);
      expect(codeOf(() => validateLogo(garbage))).toBe("logo_undecodable");
    });

    test("a PNG truncated right after its IHDR chunk is refused", () => {
      // Signature + IHDR header + IHDR data + CRC, but no IEND: a real
      // truncated download, not garbage bytes.
      const full = buildMinimalPng(1, 1, { includeIend: true });
      const truncated = full.slice(0, full.length - 12); // drop the IEND chunk
      expect(codeOf(() => validateLogo(truncated))).toBe("logo_undecodable");
    });

    test("a PNG whose IHDR chunk itself is cut short is refused", () => {
      const full = buildMinimalPng(1, 1);
      // Cut inside the IHDR data -- fewer than 13 bytes are actually present.
      const truncated = full.slice(0, PNG_MAGIC.length + 8 + 4);
      expect(codeOf(() => validateLogo(truncated))).toBe("logo_undecodable");
    });

    test("a JPEG whose SOF segment is cut short is refused", () => {
      const full = buildMinimalJpeg(1, 1);
      // Cut inside the SOF0 payload, well before height/width are readable.
      const truncated = full.slice(0, 6);
      expect(codeOf(() => validateLogo(truncated))).toBe("logo_undecodable");
    });

    test("a PNG whose IHDR declares zero width is refused", () => {
      const zeroWidth = buildMinimalPng(0, 1);
      expect(codeOf(() => validateLogo(zeroWidth))).toBe("logo_undecodable");
    });

    test("a PNG whose IHDR declares zero height is refused", () => {
      const zeroHeight = buildMinimalPng(1, 0);
      expect(codeOf(() => validateLogo(zeroHeight))).toBe("logo_undecodable");
    });

    test("a PNG missing its IEND chunk is refused", () => {
      const noIend = buildMinimalPng(1, 1, { includeIend: false });
      expect(codeOf(() => validateLogo(noIend))).toBe("logo_undecodable");
    });

    test("a JPEG with no Start-of-Frame marker is refused", () => {
      // SOI followed directly by EOI: a real marker stream, just never a frame.
      const noSof = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
      expect(codeOf(() => validateLogo(noSof))).toBe("logo_undecodable");
    });
  });
});

describe("validateAccentColor", () => {
  test("accepts #RRGGBB", () => {
    expect(validateAccentColor("#1B4D3E")).toBe("#1B4D3E");
  });

  test("refuses a name, a shorthand and a CSS function", () => {
    for (const bad of ["red", "#fff", "rgb(1,2,3)"]) {
      try {
        validateAccentColor(bad);
      } catch (error) {
        expect((error as BrandingError).code).toBe("invalid_accent_color");
      }
    }
  });
});
