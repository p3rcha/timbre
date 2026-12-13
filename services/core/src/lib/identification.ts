/**
 * Identification forms across Timbre.
 *
 * A Costa Rican llave criptográfica certificate carries its owner's
 * identification in the SERIALNUMBER subject attribute with a type prefix and
 * separator dashes — "CPF-01-2345-6789" (cédula física), "CPJ-3-101-123456"
 * (jurídica). Hacienda's structures disagree about which form they want:
 * the XSD's Identificacion/Numero accepts alphanumerics, but the 50-character
 * Clave carries the emitter's cédula in a numeric-only field, so the value
 * every fiscal structure is built from must be the bare number.
 */

/**
 * The document form: drop a leading letter prefix, then every separator.
 *
 * "CPF-01-2345-6789" -> "0123456789"; "CPJ-3-101-123456" -> "3101123456".
 * A value without a letter prefix is returned unchanged apart from separator
 * removal, so an already-bare identification is its own document form.
 */
export function documentIdentification(raw: string): string {
  return raw
    .trim()
    .replace(/^[A-Za-z]{2,5}\s*-\s*/, "")
    .replace(/[^0-9A-Za-z]/g, "");
}

/**
 * The identification a DOCUMENT of a given type must carry, per Anexos note 4:
 * "La Cédula física debe de contener 9 dígitos, sin cero al inicio y sin
 * guiones" — jurídicas keep all 10 digits, DIMEX drops leading zeros too.
 *
 * "CPF-01-2345-6789" with tipo "01" -> "123456789"; the same value under
 * tipo "02" keeps any leading zero.
 */
export function documentIdentificationForType(
  raw: string,
  identificationType: string,
): string {
  const bare = documentIdentification(raw);
  return identificationType === "01" || identificationType === "03"
    ? bare.replace(/^0+/, "") || bare
    : bare;
}

/** The prefix each Identificacion/Tipo carries in a Firma Digital Costarricense
 * certificate's SERIALNUMBER RDN -- see the module docblock above. */
const IDENTIFICATION_TYPE_PREFIXES: Record<string, string> = {
  CPF: "01",
  CPJ: "02",
  DIMEX: "03",
  NITE: "04",
};

/**
 * The Identificacion/Tipo a certificate's prefixed identification names
 * ("CPF-01-2345-6789" -> "01"), or `null` for a value with no recognized
 * prefix -- a bare number, or a form this module does not know. Exists so a
 * caller with only the certificate's own SERIALNUMBER can derive the type
 * `documentIdentificationForType` needs, rather than trusting a caller-typed
 * value that Anexos note 4 was never enforced against.
 */
export function identificationTypeFromCertificateForm(
  raw: string,
): string | null {
  const match = raw.trim().match(/^([A-Za-z]{2,5})\s*-/);
  const prefix = match?.[1];
  if (!prefix) return null;
  return IDENTIFICATION_TYPE_PREFIXES[prefix.toUpperCase()] ?? null;
}
