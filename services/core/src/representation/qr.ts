import QRCode from "qrcode";

/**
 * The QR code on the printed representation, as vector geometry.
 *
 * ## Why it exists, and why it is off
 *
 * MH-DGT-RES-0027-2024, art. 5, asks for a QR "en la parte inferior derecha
 * con un tamaño mínimo de 2,5 cm de alto x 2,5 cm de ancho", and art. 4 says
 * it must "permitir la lectura del Comprobante Electrónico". Its Transitorio
 * III then SUSPENDS that requirement until the DGT announces the date by
 * official communiqué. So the QR is an issuer's choice (`issuer_branding.
 * qr_enabled`, false by default) rather than something every document gets.
 *
 * ## What it encodes, and why only that
 *
 * The 50-digit clave. Art. 4 does not define a payload or a URL, and
 * inventing one -- a link to a validator, say -- would print on every page a
 * promise the DGT has not made and may contradict. The clave is the one
 * value that identifies the comprobante in every Hacienda lookup, so it is
 * what a scanner can usefully read today. When the DGT publishes the form,
 * this function is the single place that changes.
 *
 * ## Why this module is outside the no-arithmetic perimeter
 *
 * `renderer.tsx` performs no arithmetic at all (its test walks every token).
 * Placing modules on a grid is arithmetic -- integer layout over a 21-to-177
 * module matrix -- so it lives here, takes no amount, and hands the renderer
 * finished coordinates. Nothing in this file ever sees a stored decimal.
 *
 * Vector rather than a raster image: a PNG would be resampled by whatever
 * prints it, and a QR printed blurry at 2,5 cm is a QR that does not scan.
 */

/** 2,5 cm is 70.87 pt. A little over, so rounding by a printer driver cannot take it under. */
export const QR_SIZE_POINTS = 74;

/** One dark run on one row, in module units. */
export interface QrRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface QrGeometry {
  /** Side of the square viewBox, in modules, quiet zone included. */
  size: number;
  rects: QrRect[];
}

/**
 * The four-module quiet zone the QR specification requires around the
 * symbol. Without it a scanner may fold surrounding text into the code.
 */
const QUIET_ZONE = 4;

/** The payload the QR carries. One place, so the day the DGT defines it is one edit. */
export function qrPayload(clave: string): string {
  return clave;
}

/**
 * The QR for `clave` as horizontal runs of dark modules -- merging each run
 * into one rectangle keeps a version-3 symbol to a few hundred shapes rather
 * than one per module.
 *
 * Error correction `M` (15 %): enough to survive a fold or a smudge on a
 * printed receipt without growing the symbol past what 2,5 cm resolves.
 */
export function qrGeometry(clave: string): QrGeometry {
  const symbol = QRCode.create(qrPayload(clave), { errorCorrectionLevel: "M" });
  const count = symbol.modules.size;
  const rects: QrRect[] = [];

  for (let row = 0; row < count; row += 1) {
    let runStart = -1;
    for (let column = 0; column <= count; column += 1) {
      const dark = column < count && symbol.modules.get(row, column) === 1;
      if (dark && runStart === -1) {
        runStart = column;
      } else if (!dark && runStart !== -1) {
        rects.push({
          x: runStart + QUIET_ZONE,
          y: row + QUIET_ZONE,
          width: column - runStart,
          height: 1,
        });
        runStart = -1;
      }
    }
  }

  return { size: count + QUIET_ZONE * 2, rects };
}
