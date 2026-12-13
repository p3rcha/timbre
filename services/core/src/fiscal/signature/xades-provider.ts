import {
  PeculiarSignatureProvider,
  type CertificateMetadata,
  type SignatureProvider,
} from "./signature-provider";

/**
 * Production hardening for Hacienda-profile XAdES signing.
 *
 * `PeculiarSignatureProvider` (see signature-provider.ts) already contains the
 * verified XAdES *crypto*: enveloped signing, and independent recomputation of
 * every digest/signature/certificate/canonicalization in `verifyXml`. This
 * class does NOT duplicate any of that. It is a thin decorator that adds the two
 * production concerns this module owns:
 *
 *   1. **Secret-buffer zeroing.** The raw `Uint8Array` buffers this provider is
 *      handed (the decrypted PKCS#12 bytes and the password bytes) are scrubbed
 *      in a `finally` block so they do not linger in the heap beyond the
 *      operation. See {@link scrub} for the honest limits of this.
 *
 *   2. **Self-verification on sign.** `signXml` never returns a document it did
 *      not just independently re-verify with `verifyXml`. This is the
 *      cryptographic half of the "revalidate the signed document" requirement
 *      `verifyXml` inspects the `ds:Signature` block's digests,
 *      SignedInfo signature, certificate-chain digest and XAdES qualifying
 *      properties directly by XPath — a *stricter* check for a signature element
 *      than generic XSD shape validation, which only checks structure and not
 *      cryptographic validity. The other half — confirming that signing did not
 *      disturb the underlying FE content's XSD-validity — is a property of the
 *      enveloped-signature transform and is asserted end-to-end in
 *      `xades-provider.test.ts` (strip the appended `ds:Signature` back out and
 *      re-run the pre-signature XSD validation on the remainder).
 */

/**
 * Zero a mutable secret buffer in place.
 *
 * HONEST LIMIT: this scrubs only the raw `Uint8Array` we were directly handed.
 * Once `node-forge` and `@peculiar/x509` have parsed those bytes into their own
 * internal representations — RSA `BigInteger` key fields, ASN.1 object trees,
 * WebCrypto `CryptoKey` handles, and (for the password) an immutable JS
 * `string` inside node-forge's PKCS#12 parser — we cannot reach in and zero
 * *those*. That is a property of those libraries' memory models, not something
 * this layer can solve. We zero what we own; we do not claim more.
 */
function scrub(buffer: Uint8Array): void {
  buffer.fill(0);
}

export class XadesSignatureProvider implements SignatureProvider {
  private readonly inner: SignatureProvider;

  constructor(inner: SignatureProvider = new PeculiarSignatureProvider()) {
    this.inner = inner;
  }

  /**
   * Read public certificate metadata, then zero the input and password buffers.
   * Callers must treat both buffers as consumed after this call.
   */
  async inspectPkcs12(
    input: Uint8Array,
    password: Uint8Array,
  ): Promise<CertificateMetadata> {
    try {
      return await this.inner.inspectPkcs12(input, password);
    } finally {
      scrub(password);
      scrub(input);
    }
  }

  /**
   * Produce an enveloped XAdES signature, independently verify it before
   * returning, then zero the PKCS#12 and password buffers. Callers must treat
   * both buffers as consumed after this call.
   */
  async signXml(
    input: string,
    pkcs12: Uint8Array,
    password: Uint8Array,
  ): Promise<string> {
    try {
      const signed = await this.inner.signXml(input, pkcs12, password);
      // Defence in depth: never emit a signature we did not just verify.
      await this.inner.verifyXml(signed);
      return signed;
    } finally {
      scrub(password);
      scrub(pkcs12);
    }
  }

  /** Independently verify a signed document (delegates to the verified core). */
  verifyXml(input: string): Promise<void> {
    return this.inner.verifyXml(input);
  }
}
