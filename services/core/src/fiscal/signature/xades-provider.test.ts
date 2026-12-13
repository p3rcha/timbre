import "reflect-metadata";
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setNodeDependencies } from "xml-core";
import { DOMParser, XMLSerializer, DOMImplementation } from "@xmldom/xmldom";
import * as x509 from "@peculiar/x509";
import { Crypto } from "@peculiar/webcrypto";
import xpath from "xpath";
import { HACIENDA_SIGNATURE_POLICY } from "./signature-provider";
import { XadesSignatureProvider } from "./xades-provider";
import { PeculiarSignatureProvider } from "./signature-provider";
import { validateUnsignedFacturaXml } from "../v4.4/xml-validator";

/*
 * Production XAdES signing over the REAL FE v4.4 pipeline.
 *
 * Unlike the signing spike (`signature-spike.test.ts`), which signs one fixed,
 * hand-built minimal XML string, this suite signs the golden fixture
 * `test/fixtures/fiscal/fe-complete.xml` — a full, XSD-valid unsigned FE
 * document — with the committed NON-PRODUCTION `test-only.p12` and checks the
 * result end to end.
 *
 * ## "Revalidate the signed document against the signed-document schema rules"
 *
 * The vendored FE XSD requires a `ds:Signature` via an `<xs:import>` of the W3C
 * xmldsig-core schema, which is NOT vendored here (the XML validator documents this and
 * built a derived *pre-signature* schema for the unsigned document). We do not
 * fetch/vendor the W3C schema (out of scope; violates the artifact
 * provenance rules). Instead we revalidate with a two-part check that is at least as
 * rigorous as generic XSD validation for this case:
 *
 *   (a) Strip the appended `ds:Signature` back out and confirm the remaining FE
 *       content still validates against the derived pre-signature schema —
 *       i.e. the enveloped-signature `Sign()` did not reorder, add, drop, or
 *       corrupt any FE content node. (`revalidates the underlying FE content` below.)
 *   (b) Confirm the `ds:Signature` block's own structure AND cryptographic
 *       correctness via `verifyXml`, which checks digests / SignedInfo signature
 *       / certificate digest / XAdES qualifying properties / canonicalization by
 *       XPath — a *more precise* check for a signature than XSD shape validation.
 */

const DS_NAMESPACE = "http://www.w3.org/2000/09/xmldsig#";
const XADES_NAMESPACE = "http://uri.etsi.org/01903/v1.3.2#";
const ENVELOPED_TRANSFORM = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";
const INCLUSIVE_C14N = "http://www.w3.org/TR/2001/REC-xml-c14n-20010315";
const SHA256_DIGEST = "http://www.w3.org/2001/04/xmlenc#sha256";
const RSA_SHA256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

const select = xpath.useNamespaces({ ds: DS_NAMESPACE, xades: XADES_NAMESPACE });
const engine = new Crypto();

function selectNodes(expression: string, node: Node): Element[] {
  return select(expression, node as never) as Element[];
}
function selectString(expression: string, node: Node): string {
  return select(expression, node as never) as string;
}
function parse(xml: string): Document {
  return new DOMParser().parseFromString(xml, "text/xml") as unknown as Document;
}

const fixtureDir = join(import.meta.dir, "../../../test/fixtures");
const pkcs12Master = new Uint8Array(
  readFileSync(join(fixtureDir, "certificates/test-only.p12")),
);
const feXml = readFileSync(join(fixtureDir, "fiscal/fe-complete.xml"), "utf8");

/** Fresh copies each call: the provider zeros the buffers it is handed. */
const freshP12 = (): Uint8Array => Uint8Array.from(pkcs12Master);
const freshPassword = (): Uint8Array => new TextEncoder().encode("timbre-test-only");

const provider = new XadesSignatureProvider();
let signedXml: string;

beforeAll(async () => {
  setNodeDependencies({
    DOMParser: DOMParser as unknown as typeof globalThis.DOMParser,
    XMLSerializer: XMLSerializer as unknown as typeof globalThis.XMLSerializer,
    DOMImplementation: DOMImplementation as unknown as typeof globalThis.DOMImplementation,
  });
  x509.cryptoProvider.set(engine as never);
  signedXml = await provider.signXml(feXml, freshP12(), freshPassword());
});

/** Remove the enveloped `ds:Signature` and reserialise the remaining FE content. */
function stripSignature(xml: string): string {
  const document = parse(xml);
  const signature = selectNodes("//ds:Signature", document)[0];
  signature?.parentNode?.removeChild(signature);
  return new XMLSerializer().serializeToString(document as never);
}

describe("XadesSignatureProvider over the real FE v4.4 fixture", () => {
  test("appends exactly one enveloped signature as the root's last child", () => {
    const document = parse(signedXml);
    const signatures = selectNodes("//ds:Signature", document);
    expect(signatures).toHaveLength(1);

    // XSD order: the signature is the final child element of the root.
    const root = document.documentElement;
    let lastElement: Element | null = null;
    for (let i = 0; i < root.childNodes.length; i++) {
      const node = root.childNodes.item(i);
      if (node && node.nodeType === 1) {
        lastElement = node as Element;
      }
    }
    expect(lastElement?.localName).toBe("Signature");
    expect(lastElement?.namespaceURI).toBe(DS_NAMESPACE);
  });

  test("references the whole document (enveloped + C14N, SHA-256) and the SignedProperties", () => {
    const document = parse(signedXml);

    // (1) The enveloped reference over the whole document (URI="").
    const documentRef = selectNodes("//ds:Reference[@URI='']", document);
    expect(documentRef).toHaveLength(1);
    const transforms = selectNodes(
      "//ds:Reference[@URI='']/ds:Transforms/ds:Transform/@Algorithm",
      document,
    ).map((attr) => attr.nodeValue);
    expect(transforms).toContain(ENVELOPED_TRANSFORM);
    expect(transforms).toContain(INCLUSIVE_C14N);
    expect(
      selectString(
        "string(//ds:Reference[@URI='']/ds:DigestMethod/@Algorithm)",
        document,
      ),
    ).toBe(SHA256_DIGEST);

    // (2) A reference covering the XAdES SignedProperties.
    const signedProperties = selectNodes("//xades:SignedProperties", document)[0];
    const signedPropertiesId = signedProperties?.getAttribute("Id");
    expect(signedPropertiesId).toBeTruthy();
    expect(
      selectNodes(
        `//ds:Reference[@URI='#${signedPropertiesId}']`,
        document,
      ),
    ).toHaveLength(1);

    // Canonicalization + signature algorithms are the ones we assert crypto for.
    expect(
      selectString("string(//ds:CanonicalizationMethod/@Algorithm)", document),
    ).toBe(INCLUSIVE_C14N);
  });

  test("carries XAdES qualifying properties: signing time and certificate digest", async () => {
    const document = parse(signedXml);

    const signingTime = selectString("string(//xades:SigningTime)", document);
    expect(Date.parse(signingTime)).not.toBeNaN();

    expect(selectNodes("//xades:SigningCertificate", document)).toHaveLength(1);
    const certDigest = selectString(
      "string(//xades:SigningCertificate//ds:DigestValue)",
      document,
    );
    expect(certDigest.length).toBeGreaterThan(0);

    // The qualifying digest must match the certificate actually embedded.
    const certificateBase64 = selectString(
      "string(//ds:X509Certificate)",
      document,
    ).replace(/\s+/g, "");
    const certificate = new x509.X509Certificate(certificateBase64);
    const recomputed = Buffer.from(
      new Uint8Array(await engineDigest(new Uint8Array(certificate.rawData))),
    ).toString("base64");
    expect(recomputed).toBe(certDigest);
  });

  test("carries the Hacienda signature policy (XAdES-EPES, not plain BES)", () => {
    const document = parse(signedXml);

    // Hacienda's profile is EPES: the document must commit to the official
    // signature policy, by identifier AND by digest of the policy document.
    expect(
      selectNodes("//xades:SignaturePolicyIdentifier", document),
    ).toHaveLength(1);
    expect(
      selectString("string(//xades:SigPolicyId/xades:Identifier)", document),
    ).toBe(HACIENDA_SIGNATURE_POLICY.identifier);

    expect(
      selectString(
        "string(//xades:SigPolicyHash/ds:DigestMethod/@Algorithm)",
        document,
      ),
    ).toBe("http://www.w3.org/2001/04/xmlenc#sha256");
    // Verified against Hacienda's own CDN, not merely copied from a constant.
    expect(
      selectString("string(//xades:SigPolicyHash/ds:DigestValue)", document),
    ).toBe(HACIENDA_SIGNATURE_POLICY.digestValueBase64);
  });

  test("declares the signer's claimed role as the document's issuer", () => {
    const document = parse(signedXml);

    expect(
      selectString("string(//xades:ClaimedRoles/xades:ClaimedRole)", document),
    ).toBe("Emisor");
  });

  test("certificate metadata round-trips through inspectPkcs12 with a Uint8Array password", async () => {
    const metadata = await provider.inspectPkcs12(freshP12(), freshPassword());
    expect(metadata.subject).toContain("NON-PRODUCTION");

    const document = parse(signedXml);
    const certificateBase64 = selectString(
      "string(//ds:X509Certificate)",
      document,
    ).replace(/\s+/g, "");
    const certificate = new x509.X509Certificate(certificateBase64);
    expect(certificate.serialNumber).toBe(metadata.serialNumber);
  });

  test("verifyXml independently accepts the genuine signature", async () => {
    await expect(provider.verifyXml(signedXml)).resolves.toBeUndefined();
  });

  test("verifyXml rejects a tampered real document", async () => {
    // Mutate a real FE content value (one digit of the Clave).
    const tampered = signedXml.replace(
      "50601072226031012345601000010100000000011234567890",
      "50601072226031012345601000010100000000011234567891",
    );
    expect(tampered).not.toBe(signedXml);
    await expect(provider.verifyXml(tampered)).rejects.toThrow(/digest/i);
  });

  test("signing the same document twice yields two independently-verifiable signatures", async () => {
    const first = await provider.signXml(feXml, freshP12(), freshPassword());
    const second = await provider.signXml(feXml, freshP12(), freshPassword());
    await expect(provider.verifyXml(first)).resolves.toBeUndefined();
    await expect(provider.verifyXml(second)).resolves.toBeUndefined();
  });

  // --- Two-part revalidation against the signed-document schema rules ---------

  test("revalidates the underlying FE content: stripped remainder still XSD-validates (part a)", async () => {
    const remainder = stripSignature(signedXml);

    // The stripped document must have no residual signature and must satisfy
    // the derived pre-signature schema exactly — proving the enveloped
    // Sign() did not disturb FE element order, content, or decimal values.
    expect(selectNodes("//ds:Signature", parse(remainder))).toHaveLength(0);
    const result = await validateUnsignedFacturaXml(remainder);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  test("revalidates the signature block cryptographically via verifyXml (part b)", async () => {
    // verifyXml is stricter than XSD shape validation for the ds:Signature
    // element: it checks digests, the SignedInfo RSA signature, the certificate
    // digest, and the XAdES qualifying properties, not merely structure.
    await expect(provider.verifyXml(signedXml)).resolves.toBeUndefined();
  });

  // --- Secret-buffer zeroing --------------------------------------------------

  test("signXml zeros the PKCS#12 and password buffers it was handed", async () => {
    const p12 = freshP12();
    const password = freshPassword();
    expect(p12.some((b) => b !== 0)).toBe(true);
    expect(password.some((b) => b !== 0)).toBe(true);

    await provider.signXml(feXml, p12, password);

    expect(p12.every((b) => b === 0)).toBe(true);
    expect(password.every((b) => b === 0)).toBe(true);
  });

  test("inspectPkcs12 zeros the PKCS#12 and password buffers it was handed", async () => {
    const p12 = freshP12();
    const password = freshPassword();

    const metadata = await provider.inspectPkcs12(p12, password);
    expect(metadata.subject).toContain("NON-PRODUCTION");

    expect(p12.every((b) => b === 0)).toBe(true);
    expect(password.every((b) => b === 0)).toBe(true);
  });

  test("zeroing still happens when the underlying operation throws", async () => {
    const p12 = freshP12();
    const wrongPassword = new TextEncoder().encode("definitely-wrong");

    await expect(provider.inspectPkcs12(p12, wrongPassword)).rejects.toThrow();

    expect(p12.every((b) => b === 0)).toBe(true);
    expect(wrongPassword.every((b) => b === 0)).toBe(true);
  });

  test("delegates to the verified core rather than duplicating crypto", () => {
    // Guards the composition contract: the hardening layer must wrap the spike's
    // verified PeculiarSignatureProvider, not re-implement XAdES signing.
    const spy = new PeculiarSignatureProvider();
    let verified = "";
    const decorated = new XadesSignatureProvider({
      inspectPkcs12: spy.inspectPkcs12.bind(spy),
      signXml: spy.signXml.bind(spy),
      verifyXml: (input: string) => {
        verified = input;
        return spy.verifyXml(input);
      },
    });
    return decorated
      .signXml(feXml, freshP12(), freshPassword())
      .then((out) => {
        // signXml self-verified the exact bytes it returned.
        expect(verified).toBe(out);
      });
  });
});

async function engineDigest(bytes: Uint8Array): Promise<ArrayBuffer> {
  return engine.subtle.digest("SHA-256", new Uint8Array(bytes));
}
