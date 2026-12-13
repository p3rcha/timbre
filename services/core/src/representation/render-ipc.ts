import type { IssuerBrandingRow } from "../db/schema";
import type { RepresentationInput } from "./renderer";

/**
 * How one render request crosses a process boundary.
 *
 * The isolate used to be a worker thread, where `workerData` was structured-
 * cloned and `Uint8Array` survived untouched. A child process has a byte pipe
 * and nothing else, so the two values that are not plain JSON have to be
 * spelled out: the logo's bytes (base64) and `updated_at` (an ISO string).
 * Everything else in `RepresentationInput` came out of a `jsonb` column and is
 * already JSON, which is why this codec converts two fields rather than being
 * a general-purpose serializer.
 *
 * Kept in its own module so `runner.ts` -- which runs inside the fiscal worker
 * process -- can encode a request without importing `renderer.tsx`, and
 * therefore without pulling React and `@react-pdf/renderer` into the process
 * that must not leak.
 */

/**
 * `IssuerBrandingRow` with its two non-JSON fields spelled out. Derived from
 * the row type rather than listed, so a branding column added to the schema
 * crosses the pipe without anyone remembering to add it here -- a field
 * dropped in transit renders as "unset", which is the kind of loss nothing
 * would report.
 */
type WireBranding = Omit<IssuerBrandingRow, "logo" | "updatedAt"> & {
  logoBase64: string | null;
  updatedAt: string;
};

interface WireRequest {
  documentType: RepresentationInput["documentType"];
  document: RepresentationInput["document"];
  snapshot: RepresentationInput["snapshot"];
  clave: string;
  numeroConsecutivo: string;
  branding: WireBranding | null;
}

/** What the child writes on stdout when it could not draw the document. */
export interface WireFailure {
  error: string;
  stack: string | null;
}

export function encodeRenderRequest(input: RepresentationInput): string {
  const branding: WireBranding | null =
    input.branding === null
      ? null
      : (() => {
          const { logo, updatedAt, ...rest } = input.branding;
          return {
            ...rest,
            logoBase64:
              logo === null ? null : Buffer.from(logo).toString("base64"),
            updatedAt: updatedAt.toISOString(),
          };
        })();

  return JSON.stringify({
    documentType: input.documentType,
    document: input.document,
    snapshot: input.snapshot,
    clave: input.clave,
    numeroConsecutivo: input.numeroConsecutivo,
    branding,
  } satisfies WireRequest);
}

export function decodeRenderRequest(text: string): RepresentationInput {
  const wire = JSON.parse(text) as WireRequest;
  const branding: IssuerBrandingRow | null =
    wire.branding === null
      ? null
      : (() => {
          const { logoBase64, updatedAt, ...rest } = wire.branding;
          return {
            ...rest,
            logo:
              logoBase64 === null
                ? null
                : new Uint8Array(Buffer.from(logoBase64, "base64")),
            updatedAt: new Date(updatedAt),
          };
        })();

  return {
    documentType: wire.documentType,
    document: wire.document,
    snapshot: wire.snapshot,
    clave: wire.clave,
    numeroConsecutivo: wire.numeroConsecutivo,
    branding,
  };
}
