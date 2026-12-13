import "reflect-metadata";
import * as xadesjs from "xadesjs";
import * as xmldsigjs from "xmldsigjs";
import { setNodeDependencies } from "xml-core";
import { DOMParser, XMLSerializer, DOMImplementation } from "@xmldom/xmldom";
import * as x509 from "@peculiar/x509";
import { Crypto } from "@peculiar/webcrypto";
import forge from "node-forge";
import xpath from "xpath";

/**
 * Metadata describing the signing certificate held inside a PKCS#12 container.
 *
 * This type intentionally exposes only public certificate information. It never
 * carries private-key material, so it is safe to log or return across a service
 * boundary.
 */
export interface CertificateMetadata {
  /** Distinguished name of the certificate subject. */
  subject: string;
  /** Distinguished name of the issuing authority. */
  issuer: string;
  /** Certificate serial number, hex encoded. */
  serialNumber: string;
  /** SHA-256 fingerprint of the DER-encoded certificate, hex encoded. */
  fingerprint: string;
  /** Start of the validity window, ISO-8601. */
  notBefore: string;
  /** End of the validity window, ISO-8601. */
  notAfter: string;
}

/**
 * Hacienda's signature policy — what makes this profile XAdES-**EPES** rather
 * than plain BES.
 *
 * A signed FE document must commit to the official policy document by
 * identifier *and* by digest, so a verifier can prove which ruleset the signer
 * claimed to follow. Both values below were verified directly against
 * Hacienda's own CDN: the document served at `identifier` was downloaded and
 * hashed, and its SHA-256 is `digestValueBase64`.
 *
 * Re-verify with:
 *
 * ```sh
 * curl -sSL "<identifier>" | openssl dgst -sha256 -binary | openssl base64
 * ```
 *
 * If Hacienda republishes the resolution, this digest changes and every
 * signature made with the stale value becomes wrong — which is exactly why the
 * value is pinned here in source and asserted by a test, rather than fetched at
 * runtime from a URL an attacker could influence.
 */
export const HACIENDA_SIGNATURE_POLICY = {
  identifier:
    "https://cdn.comprobanteselectronicos.go.cr/xml-schemas/Resoluci%C3%B3n_General_sobre_disposiciones_t%C3%A9cnicas_comprobantes_electr%C3%B3nicos_para_efectos_tributarios.pdf",
  /** SHA-256 of the policy document, base64 — verified 2026-07-25. */
  digestValueBase64: "DWxin1xWOeI8OuWQXazh4VjLWAaCLAA954em7DMh0h8=",
} as const;

/** The role the issuer claims in the signature's qualifying properties. */
export const SIGNER_CLAIMED_ROLE = "Emisor";

/**
 * Boundary for producing and independently verifying Hacienda-profile XAdES
 * signatures over Factura Electronica XML. `xades-provider.ts` hardens this into the full
 * production profile; this spike proves the interface is implementable in
 * process under Bun.
 */
export interface SignatureProvider {
  /**
   * Read public certificate metadata from a PKCS#12 container.
   *
   * `password` is the raw password *bytes* (typically the UTF-8 encoding of the
   * password), not a JS `string`. A `string` is immutable and cannot be
   * securely scrubbed once created — it lingers in the engine heap until
   * ordinary GC — so secrets cross this boundary as a mutable `Uint8Array` that
   * the caller (and the hardened `XadesSignatureProvider`) can zero. See
   * `xades-provider.ts` for the production zeroing decorator.
   */
  inspectPkcs12(input: Uint8Array, password: Uint8Array): Promise<CertificateMetadata>;
  /** Produce an enveloped XAdES signature over the supplied XML document. */
  signXml(input: string, pkcs12: Uint8Array, password: Uint8Array): Promise<string>;
  /** Independently verify a signed document. Resolves on success, rejects otherwise. */
  verifyXml(input: string): Promise<void>;
}

const DS_NAMESPACE = "http://www.w3.org/2000/09/xmldsig#";
const XADES_NAMESPACE = "http://uri.etsi.org/01903/v1.3.2#";
const XMLNS_NAMESPACE = "http://www.w3.org/2000/xmlns/";
const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";
const INCLUSIVE_C14N = "http://www.w3.org/TR/2001/REC-xml-c14n-20010315";
const SIGNATURE_ALGORITHM = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

let cryptoEngine: Crypto | undefined;

/**
 * Wire the WebCrypto engine and DOM implementation that xadesjs/xmldsigjs need
 * when running outside a browser. Executed once, lazily, on first use.
 */
function engine(): Crypto {
  if (cryptoEngine) {
    return cryptoEngine;
  }
  setNodeDependencies({
    DOMParser: DOMParser as unknown as typeof globalThis.DOMParser,
    XMLSerializer: XMLSerializer as unknown as typeof globalThis.XMLSerializer,
    DOMImplementation: DOMImplementation as unknown as typeof globalThis.DOMImplementation,
  });
  cryptoEngine = new Crypto();
  xadesjs.Application.setEngine("NodeJS", cryptoEngine as never);
  x509.cryptoProvider.set(cryptoEngine as never);
  return cryptoEngine;
}

/**
 * Parse XML while refusing any document type definition. Rejecting DOCTYPE
 * outright disables external entity resolution, internal entity expansion and
 * the classic XXE/billion-laughs attack surface before the parser can act on
 * it. @xmldom/xmldom never fetches external resources, so this is defence in
 * depth on top of a parser that is already inert.
 */
function parseXmlSecurely(xml: string): Document {
  if (/<!DOCTYPE/i.test(xml)) {
    throw new Error(
      "XML declares a DOCTYPE; refused to parse to prevent external entity resolution (XXE)",
    );
  }
  const doc = new DOMParser().parseFromString(xml, "text/xml") as unknown as Document;
  if (doc.doctype) {
    throw new Error("XML contains a document type definition; refused for XXE safety");
  }
  return doc;
}

interface LoadedCredential {
  privateKey: forge.pki.rsa.PrivateKey;
  certificate: forge.pki.Certificate;
  certificateDer: Uint8Array;
  certificateBase64: string;
  /**
   * Every certificate in the container, leaf first: Hacienda's signature
   * validator builds the trust chain from the certificates carried INSIDE the
   * XML (it does not chase AIA redirects), and ATV llave containers ship the
   * intermediate and root CAs alongside the signing certificate.
   */
  chainBase64: string[];
}

/** Extract the private key and certificate from a PKCS#12 container. */
function loadPkcs12(input: Uint8Array, password: Uint8Array): LoadedCredential {
  const binary = Buffer.from(input).toString("binary");
  const asn1 = forge.asn1.fromDer(forge.util.createBuffer(binary));

  // node-forge's PKCS#12 parser requires the password as a JS `string`: it
  // derives the MAC/decryption keys by taking `charCodeAt` of each character
  // and encoding it big-endian (the PKCS#12 BMPString convention). We therefore
  // must materialise a transient string from the caller's password bytes.
  //
  // HONEST LIMIT: this `string` is immutable and cannot be scrubbed — it lives
  // in the engine heap until ordinary GC. That is a property of node-forge's
  // API, not something this layer can fix; the raw `Uint8Array` we were handed
  // is zeroable and is zeroed by `XadesSignatureProvider` (see xades-provider.ts),
  // but this derived string is not. We decode as UTF-8 because callers encode
  // the password with `TextEncoder` (UTF-8); for the ASCII passwords used here
  // this round-trips exactly.
  const passwordString = new TextDecoder("utf-8").decode(password);
  const p12 = forge.pkcs12.pkcs12FromAsn1(asn1, passwordString);

  const keyBagOid = forge.pki.oids.pkcs8ShroudedKeyBag ?? "";
  const certBagOid = forge.pki.oids.certBag ?? "";
  const keyBag = p12.getBags({ bagType: keyBagOid })[keyBagOid]?.[0];
  const allCertBags = p12.getBags({ bagType: certBagOid })[certBagOid] ?? [];

  const privateKey = keyBag?.key;
  const certificate = allCertBags.map((bag) => bag.cert).find(Boolean);
  if (!privateKey || !certificate) {
    throw new Error("PKCS#12 container is missing a private key or certificate");
  }

  const certificateDerString = forge.asn1
    .toDer(forge.pki.certificateToAsn1(certificate))
    .getBytes();
  const certificateDer = Uint8Array.from(certificateDerString, (c) => c.charCodeAt(0));
  const certificateBase64 = forge.util.encode64(certificateDerString);

  // Leaf first, then the remaining container certificates (intermediate(s),
  // root), deduplicated by their base64 DER encoding.
  const chainBase64 = [certificateBase64];
  for (const bag of allCertBags) {
    if (!bag.cert) continue;
    const der = forge.asn1.toDer(forge.pki.certificateToAsn1(bag.cert)).getBytes();
    const base64 = forge.util.encode64(der);
    if (!chainBase64.includes(base64)) {
      chainBase64.push(base64);
    }
  }

  return {
    privateKey: privateKey as forge.pki.rsa.PrivateKey,
    certificate,
    certificateDer,
    certificateBase64,
    chainBase64,
  };
}

/** Import a forge RSA private key into a non-extractable WebCrypto signing key. */
async function importSigningKey(privateKey: forge.pki.rsa.PrivateKey): Promise<CryptoKey> {
  const pkcs8String = forge.asn1
    .toDer(forge.pki.wrapRsaPrivateKey(forge.pki.privateKeyToAsn1(privateKey)))
    .getBytes();
  const pkcs8 = Uint8Array.from(pkcs8String, (c) => c.charCodeAt(0));
  return engine().subtle.importKey("pkcs8", toBufferView(pkcs8), SIGNATURE_ALGORITHM, false, [
    "sign",
  ]);
}

/** Copy into a Uint8Array that is provably backed by an ArrayBuffer (BufferSource). */
function toBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value.replace(/\s+/g, ""), "base64"));
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await engine().subtle.digest("SHA-256", toBufferView(bytes)));
}

const selectDs = xpath.useNamespaces({ ds: DS_NAMESPACE, xades: XADES_NAMESPACE });

function selectNodes(expression: string, node: Node): Element[] {
  return selectDs(expression, node as never) as Element[];
}

function selectString(expression: string, node: Node): string {
  return selectDs(expression, node as never) as string;
}

/**
 * Canonicalize an element using inclusive C14N while reproducing the namespace
 * context it inherits from its ancestors. Inclusive C14N renders every in-scope
 * namespace on the apex of the canonicalized subtree, but xmldsigjs only reads
 * declarations physically present on the node. We therefore walk the ancestor
 * chain, collect in-scope namespaces (default and prefixed) and inject them onto
 * a detached clone before canonicalizing — matching exactly the bytes that were
 * signed.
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
    const attributes = el.attributes;
    for (let i = 0; i < attributes.length; i++) {
      const attr = attributes.item(i);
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
  const canonical = new xmldsigjs.XmlCanonicalizer(false, false).Canonicalize(clone as never);
  return new TextEncoder().encode(canonical);
}

export class PeculiarSignatureProvider implements SignatureProvider {
  async inspectPkcs12(input: Uint8Array, password: Uint8Array): Promise<CertificateMetadata> {
    engine();
    const { certificateDer } = loadPkcs12(input, password);
    const certificate = new x509.X509Certificate(toBufferView(certificateDer));
    const fingerprint = Buffer.from(await sha256(certificateDer)).toString("hex");
    return {
      subject: certificate.subject,
      issuer: certificate.issuer,
      serialNumber: certificate.serialNumber,
      fingerprint,
      notBefore: certificate.notBefore.toISOString(),
      notAfter: certificate.notAfter.toISOString(),
    };
  }

  async signXml(input: string, pkcs12: Uint8Array, password: Uint8Array): Promise<string> {
    engine();
    // Parse defensively even for our own input so signing shares the XXE policy.
    parseXmlSecurely(input);

    const credential = loadPkcs12(pkcs12, password);
    const signingKey = await importSigningKey(credential.privateKey);

    const document = xadesjs.Parse(input);
    const signedXml = new xadesjs.SignedXml();
    await signedXml.Sign(SIGNATURE_ALGORITHM as never, signingKey, document, {
      references: [
        {
          id: "r-id-1",
          uri: "",
          hash: "SHA-256",
          transforms: ["enveloped", "c14n"],
        },
      ],
      x509: process.env.TIMBRE_SIGN_LEAF_ONLY === "true"
        ? [credential.certificateBase64]
        : credential.chainBase64,
      signingCertificate: credential.certificateBase64,
      signingTime: {},
      // EPES: commit to Hacienda's published signature policy by identifier and
      // by digest. `digestValue` is supplied from the pinned constant rather
      // than computed here, so signing never depends on network reachability.
      policy: {
        identifier: { value: HACIENDA_SIGNATURE_POLICY.identifier },
        hash: "SHA-256",
        digestValue: HACIENDA_SIGNATURE_POLICY.digestValueBase64,
      },
      signerRole: { claimed: [SIGNER_CLAIMED_ROLE] },
    });
    return signedXml.toString();
  }

  /**
   * Independently verify a signed document without relying on the xadesjs object
   * model for the cryptographic decision. Recomputes the document digest, the
   * SignedProperties digest, the RSA signature over SignedInfo, and the
   * SigningCertificate digest, and asserts the XAdES qualifying properties and
   * canonicalization method are present. Throws on any mismatch.
   */
  async verifyXml(input: string): Promise<void> {
    engine();
    const document = parseXmlSecurely(input);

    const signatures = selectNodes("//ds:Signature", document);
    if (signatures.length !== 1) {
      throw new Error(`Expected exactly one signature, found ${signatures.length}`);
    }

    // Canonicalization method must be the inclusive C14N we sign with.
    const c14nAlgorithm = selectString(
      "string(//ds:SignedInfo/ds:CanonicalizationMethod/@Algorithm)",
      document,
    );
    if (c14nAlgorithm !== INCLUSIVE_C14N) {
      throw new Error(`Unexpected canonicalization method: ${c14nAlgorithm}`);
    }

    // 1. Recompute the enveloped document-reference digest.
    const documentDigest = selectString(
      "string(//ds:Reference[@URI='']/ds:DigestValue)",
      document,
    );
    const detached = parseXmlSecurely(input);
    const detachedSignature = selectNodes("//ds:Signature", detached)[0];
    detachedSignature?.parentNode?.removeChild(detachedSignature);
    const recomputedDocumentDigest = toBase64(
      await sha256(canonicalizeWithContext(detached.documentElement as unknown as Element)),
    );
    if (recomputedDocumentDigest !== documentDigest) {
      throw new Error("Document reference digest does not match the signed value");
    }

    // 2. Recompute the XAdES SignedProperties reference digest.
    const signedProperties = selectNodes("//xades:SignedProperties", document)[0];
    if (!signedProperties) {
      throw new Error("Missing XAdES SignedProperties qualifying element");
    }
    const signedPropertiesId =
      signedProperties.getAttribute("Id") ?? signedProperties.getAttribute("xml:id");
    const signedPropertiesDigest = selectString(
      `string(//ds:Reference[@URI='#${signedPropertiesId}']/ds:DigestValue)`,
      document,
    );
    if (!signedPropertiesDigest) {
      throw new Error("SignedProperties are not covered by a signed reference");
    }
    const recomputedSignedPropertiesDigest = toBase64(
      await sha256(canonicalizeWithContext(signedProperties)),
    );
    if (recomputedSignedPropertiesDigest !== signedPropertiesDigest) {
      throw new Error("SignedProperties digest does not match the signed value");
    }

    // 3. Verify the RSA signature over the canonicalized SignedInfo.
    const signedInfo = selectNodes("//ds:SignedInfo", document)[0];
    if (!signedInfo) {
      throw new Error("Missing SignedInfo element");
    }
    const signatureValue = selectString("string(//ds:SignatureValue)", document).replace(
      /\s+/g,
      "",
    );
    const certificateBase64 = selectString("string(//ds:X509Certificate)", document).replace(
      /\s+/g,
      "",
    );
    if (!signatureValue || !certificateBase64) {
      throw new Error("Signature is missing its value or certificate");
    }
    const certificate = new x509.X509Certificate(certificateBase64);
    const publicKey = await certificate.publicKey.export(
      SIGNATURE_ALGORITHM,
      ["verify"],
      engine() as never,
    );
    const signatureValid = await engine().subtle.verify(
      { name: SIGNATURE_ALGORITHM.name },
      publicKey,
      toBufferView(fromBase64(signatureValue)),
      toBufferView(canonicalizeWithContext(signedInfo)),
    );
    if (!signatureValid) {
      throw new Error("Signature does not verify against SignedInfo");
    }

    // 4. Recompute the SigningCertificate digest carried in the qualifying properties.
    const signingCertificateDigest = selectString(
      "string(//xades:SigningCertificate//ds:DigestValue)",
      document,
    );
    if (!signingCertificateDigest) {
      throw new Error("Missing XAdES SigningCertificate digest");
    }
    const recomputedCertificateDigest = toBase64(
      await sha256(new Uint8Array(certificate.rawData)),
    );
    if (recomputedCertificateDigest !== signingCertificateDigest) {
      throw new Error("SigningCertificate digest does not match the signing certificate");
    }

    // 5. Assert a well-formed SigningTime is present in the qualifying properties.
    const signingTime = selectString("string(//xades:SigningTime)", document);
    if (!signingTime || Number.isNaN(Date.parse(signingTime))) {
      throw new Error("Missing or malformed XAdES SigningTime");
    }
  }
}
