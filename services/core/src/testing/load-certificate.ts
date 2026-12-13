import forge from "node-forge";

/**
 * The NON-PRODUCTION signing certificate the load and chaos runs use.
 *
 * ## Why it is generated rather than committed
 *
 * `.gitignore` refuses `*.p12` outright, and that guard is worth more than the
 * convenience of a committed fixture: it means no PKCS#12 can reach the repo by
 * accident, with no case-by-case judgement about which ones are "safe". So this
 * one is produced on demand instead, and a fresh clone works with no extra step.
 *
 * ## Why `test-only.p12` could not be reused
 *
 * That fixture's subject is a plain CN. Issuer onboarding requires the
 * SERIALNUMBER attribute (X.500 OID 2.5.4.5) to carry the issuer's
 * identification in Hacienda's prefixed form and refuses the container without
 * it (`certificate_identification_missing`). That refusal is correct, and the
 * load run must go through it rather than around it — writing an encrypted blob
 * straight into the database would skip the very validation being exercised.
 *
 * ## This is not a secret
 *
 * The key is generated locally, self-signed, and labelled NON-PRODUCTION in its
 * own subject. Hacienda would reject anything signed with it, and the
 * sandbox/production split independently prevents it from ever being offered to
 * them.
 */

/** The seeded development issuer (`db/seed.ts`), in Hacienda's certificate form. */
const IDENTIFICATION_CERTIFICATE_FORM = "CPJ-3-101-123456";

/** Not a credential: it protects a key that is generated on the spot. */
export const LOAD_CERTIFICATE_PASSWORD = "timbre-load-test-only";

export interface LoadCertificate {
  pkcs12: Uint8Array;
  password: string;
}

export function generateLoadCertificate(): LoadCertificate {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const certificate = forge.pki.createCertificate();

  certificate.publicKey = keys.publicKey;
  certificate.serialNumber = "01";
  certificate.validity.notBefore = new Date("2026-01-01T00:00:00Z");
  // Long-dated on purpose: a fixture that silently expired would surface as a
  // signing failure nobody would think to blame on the calendar.
  certificate.validity.notAfter = new Date("2046-01-01T00:00:00Z");

  const attributes = [
    { name: "countryName", value: "CR" },
    { name: "organizationName", value: "TIMBRE NON-PRODUCTION" },
    { name: "organizationalUnitName", value: "Load and chaos testing" },
    {
      name: "commonName",
      value: "TIMBRE LOAD TEST ONLY - NON-PRODUCTION - DO NOT USE",
    },
    // The attribute onboarding actually reads.
    { type: "2.5.4.5", value: IDENTIFICATION_CERTIFICATE_FORM },
  ];

  certificate.setSubject(attributes);
  certificate.setIssuer(attributes); // Self-signed.
  certificate.setExtensions([
    { name: "basicConstraints", cA: false },
    {
      name: "keyUsage",
      digitalSignature: true,
      nonRepudiation: true,
      keyEncipherment: false,
      dataEncipherment: false,
    },
    { name: "extKeyUsage", clientAuth: true, emailProtection: true },
  ]);

  certificate.sign(keys.privateKey, forge.md.sha256.create());

  const pkcs12 = forge.pkcs12.toPkcs12Asn1(
    keys.privateKey,
    [certificate],
    LOAD_CERTIFICATE_PASSWORD,
    { algorithm: "3des", friendlyName: "Timbre load test (NON-PRODUCTION)" },
  );
  const der = forge.asn1.toDer(pkcs12).getBytes();

  return {
    pkcs12: Uint8Array.from(der, (character) => character.charCodeAt(0)),
    password: LOAD_CERTIFICATE_PASSWORD,
  };
}
