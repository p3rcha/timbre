/**
 * The fiscal-artifact taxonomy (`electronic_invoice_artifacts.artifact_type`).
 *
 * It lives in its own module because both halves of the system need it and
 * neither should have to import the other: the worker state machine
 * (`invoices/processor.ts`) WRITES these artifacts, while the API's download
 * route READS them. A shared constant keeps the two from drifting
 * without dragging the Hacienda clients and the signing provider into the
 * gateway's module graph.
 */

/** The unsigned FE 4.4 document produced by the generator. */
export const GENERATED_XML_ARTIFACT = "generated_xml";
/** The final XAdES-signed document — submitted verbatim, forever. */
export const SIGNED_XML_ARTIFACT = "signed_xml";
/** Hacienda's own signed response document (`respuesta-xml`), accepted OR rejected. */
export const HACIENDA_RESPONSE_ARTIFACT = "hacienda_response_xml";
/**
 * The printable representation of an ACCEPTED document. Unlike the three
 * above it is not fiscal evidence -- it is what a buyer reads -- but it is
 * stored, hashed, audited and archived on exactly the same terms, because a
 * representation that disagrees with the signed XML is worse than none.
 */
export const REPRESENTATION_PDF_ARTIFACT = "representation_pdf";

/** Every downloadable artifact, in fiscal-lifecycle order. */
export const INVOICE_ARTIFACT_TYPES = [
  GENERATED_XML_ARTIFACT,
  SIGNED_XML_ARTIFACT,
  HACIENDA_RESPONSE_ARTIFACT,
  REPRESENTATION_PDF_ARTIFACT,
] as const;

export type InvoiceArtifactType = (typeof INVOICE_ARTIFACT_TYPES)[number];

/**
 * Appended to the append-only event log on every artifact download. Downloading a
 * signed fiscal document is an auditable act: the log records that the bytes left
 * Timbre, and `GET /v1/invoices/:id/events` shows it.
 */
export const ARTIFACT_DOWNLOAD_EVENT = "artifact_downloaded";

/**
 * How each artifact is served. Kept beside the taxonomy rather than in the
 * route, because the download route and the control plane's proxy both need
 * it and neither should own it.
 */
const ARTIFACT_MEDIA: Record<
  InvoiceArtifactType,
  { contentType: string; extension: string }
> = {
  [GENERATED_XML_ARTIFACT]: {
    contentType: "application/xml; charset=utf-8",
    extension: "xml",
  },
  [SIGNED_XML_ARTIFACT]: {
    contentType: "application/xml; charset=utf-8",
    extension: "xml",
  },
  [HACIENDA_RESPONSE_ARTIFACT]: {
    contentType: "application/xml; charset=utf-8",
    extension: "xml",
  },
  [REPRESENTATION_PDF_ARTIFACT]: {
    contentType: "application/pdf",
    extension: "pdf",
  },
};

export function artifactContentType(type: InvoiceArtifactType): string {
  return ARTIFACT_MEDIA[type].contentType;
}

export function artifactExtension(type: InvoiceArtifactType): string {
  return ARTIFACT_MEDIA[type].extension;
}

/**
 * The path that serves one artifact, relative to the API root. A path rather
 * than an absolute URL because the engine never knows the public host it is
 * reached through: a deployment's proxy serves this same path on its own
 * domain, and a self-hosted caller already knows its own.
 */
export function artifactPath(invoiceId: string, type: InvoiceArtifactType): string {
  return `/core/v1/invoices/${invoiceId}/artifacts/${type}`;
}

/** True for a string naming one of {@link INVOICE_ARTIFACT_TYPES}. */
export function isInvoiceArtifactType(value: string): value is InvoiceArtifactType {
  return (INVOICE_ARTIFACT_TYPES as readonly string[]).includes(value);
}

/** One stored artifact as a link: what to fetch and what hash to expect. */
export interface ArtifactLink {
  type: InvoiceArtifactType;
  url: string;
  sha256: string;
  contentType: string;
}

/**
 * Stored artifact rows as links, in fiscal-lifecycle order. Shared by the
 * invoice read and the `representation_ready` webhook so the two can never
 * describe the same file differently. A type outside the taxonomy is dropped
 * rather than linked: the download route would refuse it.
 */
export function artifactLinks(
  invoiceId: string,
  rows: readonly { type: string; sha256: string }[],
): ArtifactLink[] {
  return INVOICE_ARTIFACT_TYPES.flatMap((type) => {
    const row = rows.find((candidate) => candidate.type === type);
    return row
      ? [
          {
            type,
            url: artifactPath(invoiceId, type),
            sha256: row.sha256,
            contentType: artifactContentType(type),
          },
        ]
      : [];
  });
}
