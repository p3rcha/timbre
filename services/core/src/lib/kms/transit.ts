import { decryptCertificate, encryptCertificate } from "../crypto";
import {
  decodeTransitEnvelope,
  encodeTransitEnvelope,
  KeyNotAvailableError,
  MalformedEnvelopeError,
  TRANSIT_FORMAT_VERSION,
} from "../envelope";
import type { KeyProvider } from "../key-provider";

/**
 * A {@link KeyProvider} backed by an external key manager speaking the
 * **Transit** API: OpenBao, or HashiCorp Vault.
 *
 * ## Why an external key manager at all
 *
 * `localMasterKeyProvider` is not weak cryptography -- it is AES-256-GCM, the
 * same primitive used here. What it lacks is CUSTODY. The key lives in the
 * process environment, so a database dump plus a leaked `.env` is every stored
 * signing certificate, there is no way to revoke the application's access after
 * the fact, and nothing records that a certificate was ever opened.
 *
 * A key manager moves the master key somewhere this process never sees it, and
 * turns "read the certificates" into a request that can be denied, rate
 * limited, and audited. For a single self-hosted taxpayer the local provider is
 * a defensible choice; for anyone holding other people's certificates it is not.
 *
 * ## Why OpenBao specifically
 *
 * It is the Linux Foundation's MPL-2.0 fork of Vault, which moved to a
 * non-open-source licence in 2023. Self-hostable in one container, an API
 * surface of two endpoints for this purpose, and native key versioning that the
 * version-3 envelope records directly -- so `bun run keys:rotate` can already
 * tell a row sealed under an old version from a current one. A cloud KMS
 * (AWS, GCP, Azure) implements the same two operations and drops in behind
 * {@link TransitClient} without any caller changing.
 *
 * ## Envelope encryption, not remote encryption
 *
 * Transit will happily encrypt an arbitrary payload, and doing that here would
 * be wrong twice over: a PKCS#12 is several kilobytes and every signature would
 * become a round trip carrying it, and the key manager would end up holding the
 * taxpayer's private key -- which is precisely the thing we are trying to give
 * it less of, not more.
 *
 * So each secret is encrypted locally under a **single-use data key**, and only
 * that 32-byte key is sent to be wrapped. Opening sends back the wrapped key
 * and nothing else. The key manager never sees a certificate.
 */

/** One wrapped data key, as Transit's `datakey` endpoint returns it. */
export interface TransitDataKey {
  /** The raw 32-byte key. Used once, then scrubbed. */
  plaintext: Uint8Array;
  /** The key manager's own ciphertext, e.g. `vault:v2:base64...`. */
  ciphertext: string;
}

/**
 * The two operations this provider needs, as an interface so the provider can
 * be tested without a live key manager -- and so AWS KMS or Azure Key Vault can
 * be dropped in behind exactly the same shape.
 */
export interface TransitClient {
  generateDataKey(keyName: string): Promise<TransitDataKey>;
  decryptDataKey(keyName: string, ciphertext: string): Promise<Uint8Array>;
}

/**
 * The key manager could not be reached, or refused.
 *
 * Its own class so a caller can tell "we could not ask" from "the answer was
 * no". Both must stop the document either way -- a certificate that cannot be
 * opened must never be treated as absent -- but only one of them is fixed by
 * looking at the key manager.
 */
export class TransitUnavailableError extends Error {
  constructor(operation: string, cause: unknown) {
    super(
      `The transit key manager could not ${operation}: ` +
        `${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "TransitUnavailableError";
  }
}

export interface TransitKeyProviderOptions {
  client: TransitClient;
  /** The Transit key name, e.g. `timbre-secrets`. */
  keyName: string;
  /**
   * Opens envelopes this provider did not seal -- the version-1 and -2 ones
   * written before the key manager existed.
   *
   * Without it, adopting a key manager is not a migration but a cliff: every
   * certificate already stored was sealed under `TIMBRE_MASTER_KEY`, which the
   * key manager has never held, so the first document after the switch fails to
   * sign. With it, the old key stays able to READ while everything new is
   * sealed in the key manager, and `bun run keys:rotate` walks the stored rows
   * across at whatever pace suits. Exactly the arrangement
   * `rotatingKeyProvider` uses for a local key change.
   *
   * It is never used to SEAL. Every new envelope is version 3.
   */
  fallback?: KeyProvider;
}

/** `vault:{keyName}:v{n}`, parsed out of the key manager's own ciphertext. */
function keyIdFor(keyName: string, ciphertext: string): string {
  const match = /^vault:v(\d+):/.exec(ciphertext);
  if (match === null) {
    throw new Error(
      `The key manager returned a ciphertext this provider does not recognise ` +
        `(expected "vault:v<n>:..."). Its format is what records which key ` +
        `version sealed a row, so an unrecognised one cannot be stored.`,
    );
  }
  return `vault:${keyName}:v${match[1]}`;
}

export function transitKeyProvider(options: TransitKeyProviderOptions): KeyProvider {
  const { client, keyName } = options;

  return {
    async seal(plaintext) {
      let dataKey: TransitDataKey;
      try {
        dataKey = await client.generateDataKey(keyName);
      } catch (error) {
        throw new TransitUnavailableError("issue a data key", error);
      }

      if (dataKey.plaintext.length !== 32) {
        throw new Error(
          `The key manager returned a ${dataKey.plaintext.length}-byte data key; ` +
            `AES-256-GCM needs 32. Padding or truncating it would silently weaken ` +
            `every envelope sealed under it.`,
        );
      }

      try {
        // One AES implementation in the codebase: `encryptCertificate` produces
        // a version-1 envelope and the leading version byte is dropped, exactly
        // as `rotatingKeyProvider` does.
        const inner = await encryptCertificate(plaintext, dataKey.plaintext);
        return encodeTransitEnvelope({
          keyId: keyIdFor(keyName, dataKey.ciphertext),
          wrapped: dataKey.ciphertext,
          payload: inner.subarray(1),
        });
      } finally {
        // The wrapped copy is the only one that outlives this call.
        dataKey.plaintext.fill(0);
      }
    },

    async open(envelope) {
      if (envelope.length === 0) {
        throw new MalformedEnvelopeError("the value is empty");
      }
      if (envelope[0] !== TRANSIT_FORMAT_VERSION) {
        // A version-1 or -2 envelope, sealed before the key manager existed.
        // The fallback is what makes adopting one a migration rather than a
        // cliff; without it, saying so beats an unexplainable AES failure
        // several frames deeper.
        if (options.fallback !== undefined) return options.fallback.open(envelope);
        throw new KeyNotAvailableError(null);
      }

      const parts = decodeTransitEnvelope(envelope);
      if (!parts.keyId.startsWith(`vault:${keyName}:`)) {
        throw new KeyNotAvailableError(parts.keyId);
      }

      let dataKey: Uint8Array;
      try {
        dataKey = await client.decryptDataKey(keyName, parts.wrapped);
      } catch (error) {
        throw new TransitUnavailableError("unwrap a data key", error);
      }

      try {
        const inner = new Uint8Array(1 + parts.payload.length);
        inner[0] = 1; // the version-1 marker `decryptCertificate` expects
        inner.set(parts.payload, 1);
        return await decryptCertificate(inner, dataKey);
      } finally {
        dataKey.fill(0);
      }
    },
  };
}
