/**
 * Branding is the only place this service accepts bytes chosen by a customer
 * and later renders them. The `content-type` a browser sends is a claim, not
 * evidence, so the format is established from the bytes themselves and an
 * unrecognised one is refused at WRITE time -- a logo that fails to decode
 * during a render would fail silently, hours later, on a document that is
 * already filed.
 */
export class BrandingError extends Error {
  constructor(
    readonly code:
      | "logo_too_large"
      | "logo_unsupported_format"
      | "logo_undecodable"
      | "invalid_accent_color",
    message: string,
  ) {
    super(message);
    this.name = "BrandingError";
  }
}

const MAX_LOGO_BYTES = 512 * 1024;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];

function startsWith(bytes: Uint8Array, magic: number[]): boolean {
  if (bytes.length < magic.length) return false;
  return magic.every((value, index) => bytes[index] === value);
}

function throwUndecodable(): never {
  throw new BrandingError(
    "logo_undecodable",
    "A logo must be a structurally valid PNG or JPEG",
  );
}

/**
 * Magic-byte sniffing alone lets an 8-byte PNG header followed by garbage
 * through -- react-pdf's renderer either drops such a logo silently or never
 * settles on it. So after the signature this walks the real chunk structure:
 * IHDR must be first, declare a length of 13, and carry non-zero dimensions;
 * an IEND chunk must exist. Any chunk whose declared length runs past the end
 * of the buffer means the file was truncated, which fails the same way.
 */
function validatePngStructure(bytes: Uint8Array): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  function readChunkHeader(
    offset: number,
  ): { length: number; type: string } | null {
    if (offset + 8 > bytes.length) return null;
    return {
      length: view.getUint32(offset, false),
      type: String.fromCharCode(
        bytes[offset + 4]!,
        bytes[offset + 5]!,
        bytes[offset + 6]!,
        bytes[offset + 7]!,
      ),
    };
  }

  const first = readChunkHeader(PNG.length);
  if (!first || first.type !== "IHDR" || first.length !== 13) {
    throwUndecodable();
  }

  const ihdrDataStart = PNG.length + 8;
  if (ihdrDataStart + 13 > bytes.length) throwUndecodable();
  const width = view.getUint32(ihdrDataStart, false);
  const height = view.getUint32(ihdrDataStart + 4, false);
  if (width === 0 || height === 0) throwUndecodable();

  // Walk the remaining chunks looking for IEND. Each chunk's declared length
  // must actually fit in what's left of the buffer -- a chunk that claims
  // more than is there is exactly what a truncated file looks like.
  let offset = ihdrDataStart + 13 + 4; // past IHDR's data and its CRC
  let sawIend = false;
  while (offset < bytes.length) {
    const header = readChunkHeader(offset);
    if (!header) throwUndecodable();
    const chunkTotal = 8 + header.length + 4; // header + data + CRC
    if (offset + chunkTotal > bytes.length) throwUndecodable();
    if (header.type === "IEND") {
      sawIend = true;
      break;
    }
    offset += chunkTotal;
  }
  if (!sawIend) throwUndecodable();
}

/**
 * Same reasoning as PNG, for JPEG: walk the marker segments after SOI and
 * require a Start-of-Frame marker carrying non-zero dimensions. SOF markers
 * span FFC0-FFCF, but C4 (Huffman table), C8 (reserved) and CC (arithmetic
 * conditioning) are not frame headers and must be excluded.
 */
function validateJpegStructure(bytes: Uint8Array): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2; // past SOI (FF D8); bytes[offset] is the FF of the next marker
  let sawStartOfFrame = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) throwUndecodable();
    let markerOffset = offset + 1;
    while (bytes[markerOffset] === 0xff) markerOffset += 1; // fill bytes
    if (markerOffset >= bytes.length) throwUndecodable();
    const marker = bytes[markerOffset]!;
    offset = markerOffset + 1;

    // TEM and the restart/SOI/EOI markers carry no length field.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      if (marker === 0xd9) break; // EOI
      continue;
    }

    if (offset + 2 > bytes.length) throwUndecodable();
    const segmentLength = view.getUint16(offset, false);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) {
      throwUndecodable();
    }

    const isStartOfFrame =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;

    if (isStartOfFrame) {
      const dataStart = offset + 2; // past the length field: precision, height, width
      if (dataStart + 5 > offset + segmentLength) throwUndecodable();
      const height = view.getUint16(dataStart + 1, false);
      const width = view.getUint16(dataStart + 3, false);
      if (height === 0 || width === 0) throwUndecodable();
      sawStartOfFrame = true;
      break;
    }

    if (marker === 0xda) break; // Start of Scan: header markers end here

    offset += segmentLength;
  }

  if (!sawStartOfFrame) throwUndecodable();
}

export function validateLogo(bytes: Uint8Array): {
  contentType: "image/png" | "image/jpeg";
} {
  if (bytes.byteLength > MAX_LOGO_BYTES) {
    throw new BrandingError(
      "logo_too_large",
      "A logo must be 512 KB or smaller",
    );
  }
  if (startsWith(bytes, PNG)) {
    validatePngStructure(bytes);
    return { contentType: "image/png" };
  }
  if (startsWith(bytes, JPEG)) {
    validateJpegStructure(bytes);
    return { contentType: "image/jpeg" };
  }
  throw new BrandingError(
    "logo_unsupported_format",
    "A logo must be a PNG or a JPEG",
  );
}

const ACCENT = /^#[0-9A-Fa-f]{6}$/;

export function validateAccentColor(value: string): string {
  if (!ACCENT.test(value)) {
    throw new BrandingError(
      "invalid_accent_color",
      "An accent colour must be #RRGGBB",
    );
  }
  return value;
}
