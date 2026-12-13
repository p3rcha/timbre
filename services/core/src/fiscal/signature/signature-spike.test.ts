import "reflect-metadata";
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as xmldsigjs from "xmldsigjs";
import { setNodeDependencies } from "xml-core";
import { DOMParser, XMLSerializer, DOMImplementation } from "@xmldom/xmldom";
import * as x509 from "@peculiar/x509";
import { Crypto } from "@peculiar/webcrypto";
import xpath from "xpath";
import {
  PeculiarSignatureProvider,
  type CertificateMetadata,
} from "./signature-provider";

/*
 * Interoperability spike for the Hacienda XAdES signing stack.
 *
 * The signing fixture `test/fixtures/certificates/test-only.p12` is a
 * self-signed, NON-PRODUCTION RSA-2048 certificate created solely for this
 * test. Its password is `timbre-test-only`. It holds no real secret, which is
 * why it is committed. Regenerate it with:
 *
 *   openssl req -x509 -newkey rsa:2048 -keyout key.pem -out cert.pem -days 7300 \
 *     -nodes -sha256 \
 *     -subj "/C=CR/O=TIMBRE NON-PRODUCTION/OU=Fiscal Signing Spike/CN=TIMBRE TEST ONLY - NON-PRODUCTION - DO NOT USE"
 *   openssl pkcs12 -export -inkey key.pem -in cert.pem \
 *     -out test-only.p12 -passout pass:timbre-test-only
 *
 * The test verifies the signed XML independently of the xadesjs object model:
 * it recomputes digests, checks the RSA signature with WebCrypto directly, and
 * inspects the XAdES qualifying properties and canonicalization.
 */

const FIXTURE_PASSWORD = new TextEncoder().encode("timbre-test-only");
const DS_NAMESPACE = "http://www.w3.org/2000/09/xmldsig#";
const XADES_NAMESPACE = "http://uri.etsi.org/01903/v1.3.2#";
const XMLNS_NAMESPACE = "http://www.w3.org/2000/xmlns/";
const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";
const ENVELOPED_TRANSFORM = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";
const INCLUSIVE_C14N = "http://www.w3.org/TR/2001/REC-xml-c14n-20010315";
const RSA_SHA256_ALGORITHM = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

const FE_XML = [
  '<FacturaElectronica xmlns="https://cdn.comprobanteselectronicos.go.cr/xml-schemas/v4.4/facturaElectronica">',
  "<Clave>50601072600310112345600100001010000000001100000001</Clave>",
  "<ProveedorSistemas>3101999999</ProveedorSistemas>",
  "<NumeroConsecutivo>00100001010000000001</NumeroConsecutivo>",
  "<FechaEmision>2026-07-20T09:00:00-06:00</FechaEmision>",
  "</FacturaElectronica>",
].join("");

const select = xpath.useNamespaces({ ds: DS_NAMESPACE, xades: XADES_NAMESPACE });
const engine = new Crypto();

function selectNodes(expression: string, node: Node): Element[] {
  return select(expression, node as never) as Element[];
}

function selectString(expression: string, node: Node): string {
  return select(expression, node as never) as string;
}

function toBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

const fixturePath = join(
  import.meta.dir,
  "../../../test/fixtures/certificates/test-only.p12",
);
const pkcs12 = new Uint8Array(readFileSync(fixturePath));
const provider = new PeculiarSignatureProvider();

let signedXml: string;

beforeAll(async () => {
  setNodeDependencies({
    DOMParser: DOMParser as unknown as typeof globalThis.DOMParser,
    XMLSerializer: XMLSerializer as unknown as typeof globalThis.XMLSerializer,
    DOMImplementation: DOMImplementation as unknown as typeof globalThis.DOMImplementation,
  });
  x509.cryptoProvider.set(engine as never);
  signedXml = await provider.signXml(FE_XML, pkcs12, FIXTURE_PASSWORD);
});

/**
 * Inclusive-C14N canonicalization that reproduces the namespace context an
 * element inherits from its ancestors. Implemented here independently of the
 * provider so the test does not trust the provider's own canonicalization.
 */
function canonicalizeWithContext(element: Element): Uint8Array {
  const collected: Record<string, string> = {};
  let node: Node | null = element;
  while (node && node.nodeType === 1) {
    const el = node as Element;
    if (el.namespaceURI && el.namespaceURI !== XML_NAMESPACE) {
      const key = el.prefix ?? "";
      if (!(key in collected)) {
        collected[key] = el.namespaceURI;
      }
    }
    for (let i = 0; i < el.attributes.length; i++) {
      const attr = el.attributes.item(i);
      if (!attr) {
        continue;
      }
      if (attr.prefix === "xmlns") {
        const key = attr.localName ?? "";
        if (!(key in collected)) {
          collected[key] = attr.value;
        }
      } else if (attr.name === "xmlns" && !("" in collected)) {
        collected[""] = attr.value;
      }
    }
    node = el.parentNode;
  }
  const clone = element.cloneNode(true) as Element;
  for (const [prefix, uri] of Object.entries(collected)) {
    clone.setAttributeNS(XMLNS_NAMESPACE, prefix ? `xmlns:${prefix}` : "xmlns", uri);
  }
  const canonical = new xmldsigjs.XmlCanonicalizer(false, false).Canonicalize(
    clone as never,
  );
  return new TextEncoder().encode(canonical);
}

function parse(xml: string): Document {
  return new DOMParser().parseFromString(xml, "text/xml") as unknown as Document;
}

async function sha256Base64(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await engine.subtle.digest("SHA-256", toBufferView(bytes)));
  return Buffer.from(digest).toString("base64");
}

describe("Hacienda XAdES signing spike", () => {
  test("inspectPkcs12 returns public metadata and no key material", async () => {
    const metadata: CertificateMetadata = await provider.inspectPkcs12(
      pkcs12,
      FIXTURE_PASSWORD,
    );

    expect(metadata.subject).toContain("NON-PRODUCTION");
    expect(metadata.issuer).toContain("NON-PRODUCTION");
    expect(metadata.serialNumber).toMatch(/^[0-9a-f]+$/i);
    expect(metadata.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(metadata.notBefore)).not.toBeNaN();
    expect(Date.parse(metadata.notAfter)).toBeGreaterThan(Date.parse(metadata.notBefore));

    // Metadata must not leak any private-key material.
    const serialized = JSON.stringify(metadata).toLowerCase();
    expect(serialized).not.toContain("private");
    expect(serialized).not.toContain("rsaprivatekey");
    expect(serialized).not.toContain("begin");
  });

  test("signXml emits enveloped XAdES qualifying properties", () => {
    const document = parse(signedXml);

    expect(selectNodes("//ds:Signature", document)).toHaveLength(1);
    expect(selectString("string(//ds:Transform/@Algorithm)", document)).toBe(
      ENVELOPED_TRANSFORM,
    );
    expect(selectNodes("//xades:SignedProperties", document)).toHaveLength(1);
    expect(
      selectString("string(//xades:SigningTime)", document).length,
    ).toBeGreaterThan(0);
    expect(selectNodes("//xades:SigningCertificate", document)).toHaveLength(1);
  });

  test("signed document verifies independently: digest, signature, certificate, C14N", async () => {
    const document = parse(signedXml);

    // Canonicalization method is the inclusive C14N we expect.
    expect(
      selectString("string(//ds:CanonicalizationMethod/@Algorithm)", document),
    ).toBe(INCLUSIVE_C14N);

    // (1) Enveloped document-reference digest, recomputed from scratch.
    const embeddedDocumentDigest = selectString(
      "string(//ds:Reference[@URI='']/ds:DigestValue)",
      document,
    );
    const stripped = parse(signedXml);
    const strippedSignature = selectNodes("//ds:Signature", stripped)[0];
    strippedSignature?.parentNode?.removeChild(strippedSignature);
    const recomputedDocumentDigest = await sha256Base64(
      canonicalizeWithContext(stripped.documentElement as unknown as Element),
    );
    expect(recomputedDocumentDigest).toBe(embeddedDocumentDigest);

    // (2) RSA signature over the canonicalized SignedInfo, checked with WebCrypto.
    const signedInfo = selectNodes("//ds:SignedInfo", document)[0];
    if (!signedInfo) {
      throw new Error("SignedInfo not found");
    }
    const signatureValue = selectString("string(//ds:SignatureValue)", document).replace(
      /\s+/g,
      "",
    );
    const certificateBase64 = selectString("string(//ds:X509Certificate)", document).replace(
      /\s+/g,
      "",
    );
    const certificate = new x509.X509Certificate(certificateBase64);
    const publicKey = await certificate.publicKey.export(
      RSA_SHA256_ALGORITHM,
      ["verify"],
      engine as never,
    );
    const signatureValid = await engine.subtle.verify(
      { name: RSA_SHA256_ALGORITHM.name },
      publicKey,
      toBufferView(Uint8Array.from(Buffer.from(signatureValue, "base64"))),
      toBufferView(canonicalizeWithContext(signedInfo)),
    );
    expect(signatureValid).toBe(true);

    // (3) Certificate data matches the fixture we signed with.
    const metadata = await provider.inspectPkcs12(pkcs12, FIXTURE_PASSWORD);
    expect(certificate.serialNumber).toBe(metadata.serialNumber);
    expect(certificate.subject).toContain("NON-PRODUCTION");

    // (4) SigningCertificate qualifying-property digest matches the certificate.
    const embeddedCertificateDigest = selectString(
      "string(//xades:SigningCertificate//ds:DigestValue)",
      document,
    );
    const recomputedCertificateDigest = await sha256Base64(
      new Uint8Array(certificate.rawData),
    );
    expect(recomputedCertificateDigest).toBe(embeddedCertificateDigest);
  });

  test("provider.verifyXml accepts a genuine signature", async () => {
    await expect(provider.verifyXml(signedXml)).resolves.toBeUndefined();
  });

  test("provider.verifyXml rejects a tampered document", async () => {
    const tampered = signedXml.replace(
      "50601072600310112345600100001010000000001100000001",
      "50601072600310112345600100001010000000001100000002",
    );
    expect(tampered).not.toBe(signedXml);
    await expect(provider.verifyXml(tampered)).rejects.toThrow(/digest/i);
  });

  test("provider.verifyXml refuses external entity resolution (XXE)", async () => {
    const xxe = [
      '<?xml version="1.0"?>',
      '<!DOCTYPE FacturaElectronica [<!ENTITY xxe SYSTEM "file:///etc/hostname">]>',
      '<FacturaElectronica xmlns="https://cdn.comprobanteselectronicos.go.cr/xml-schemas/v4.4/facturaElectronica">',
      "<Clave>&xxe;</Clave>",
      "</FacturaElectronica>",
    ].join("");

    let rejection: unknown;
    await provider.verifyXml(xxe).then(
      () => {
        throw new Error("verifyXml resolved on an XXE payload");
      },
      (error: unknown) => {
        rejection = error;
      },
    );
    const message = String(rejection).toLowerCase();
    expect(message).toMatch(/doctype|xxe|entity/);
    // The external entity must never have been resolved into the document.
    expect(message).not.toContain("root:");
  });
});
