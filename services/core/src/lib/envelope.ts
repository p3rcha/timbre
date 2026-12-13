/**
 * The on-disk shape of a sealed secret, and nothing else.
 *
 * Split out of `key-provider.ts` so the providers can import the format without
 * the format importing them back. `kms/transit.ts` needs to build a version-3
 * envelope and `key-provider.ts` needs to construct the Transit provider, which
 * would be a module cycle if the format lived in either one.
 *
 * Three versions, and every one of them is still READ:
 *
 *   1  `[1][iv][ciphertext]`                                   -- no key identity
 *   2  `[2][idLen][id][iv][ciphertext]`                        -- a named local key
 *   3  `[3][idLen][id][wrappedLen][wrapped][iv][ciphertext]`   -- an external key manager
 *
 * Version 1 is what every certificate already stored is sealed in. Dropping
 * support for it would turn a key rotation into a re-onboarding of every
 * issuer, which is not a rotation anybody would run.
 */

export class MalformedEnvelopeError extends Error {
  constructor(reason: string) {
    super(`Not a recognisable secret envelope: ${reason}`);
    this.name = "MalformedEnvelopeError";
  }
}

export const LEGACY_FORMAT_VERSION = 1;
export const KEYED_FORMAT_VERSION = 2;
/**
 * Envelope encryption under an external key manager (`lib/kms/transit.ts`).
 *
 * `[3][idLength][id][wrappedLength(2, big-endian)][wrapped][iv][ciphertext]`
 *
 * The plaintext is encrypted locally under a single-use data key, and only that
 * data key is sent to the key manager to be wrapped. Two reasons, and the
 * second is the one that matters: a PKCS#12 is several kilobytes and would be a
 * round trip per signature, and the key manager has no business ever holding a
 * taxpayer's private key.
 */
export const TRANSIT_FORMAT_VERSION = 3;
export const IV_LENGTH = 12;

/**
 * Which key sealed this envelope, or `null` for a version-1 envelope that
 * predates key identifiers.
 *
 * Throws on anything that is not an envelope at all rather than returning
 * `null`, because "no key id" and "not an envelope" are different facts and a
 * rotation routine acts on them differently: the first is re-encryptable, the
 * second is a corrupt row that must be reported, not rewritten.
 */
export function keyIdOf(envelope: Uint8Array): string | null {
  if (envelope.length === 0) {
    throw new MalformedEnvelopeError("the value is empty");
  }
  const version = envelope[0];

  if (version === LEGACY_FORMAT_VERSION) {
    if (envelope.length <= 1 + IV_LENGTH) {
      throw new MalformedEnvelopeError("a version-1 envelope is too short to hold a payload");
    }
    return null;
  }

  if (version === TRANSIT_FORMAT_VERSION) {
    return decodeTransitEnvelope(envelope).keyId;
  }

  if (version === KEYED_FORMAT_VERSION) {
    const idLength = envelope[1];
    if (idLength === undefined || idLength === 0) {
      throw new MalformedEnvelopeError("a version-2 envelope carries no key id");
    }
    if (envelope.length <= 2 + idLength + IV_LENGTH) {
      throw new MalformedEnvelopeError("a version-2 envelope is too short to hold a payload");
    }
    return new TextDecoder().decode(envelope.subarray(2, 2 + idLength));
  }

  throw new MalformedEnvelopeError(`unknown format version ${String(version)}`);
}

/** The parts of a version-3 envelope, as `lib/kms/transit.ts` assembles them. */
export interface TransitEnvelope {
  /** `vault:{keyName}:v{n}` -- which key manager key and version wrapped it. */
  keyId: string;
  /** The key manager's own ciphertext for the data key. */
  wrapped: string;
  /** `[iv][ciphertext]`, ready to be handed to the version-1 decryptor. */
  payload: Uint8Array;
}

export function encodeTransitEnvelope(parts: TransitEnvelope): Uint8Array {
  const id = new TextEncoder().encode(parts.keyId);
  const wrapped = new TextEncoder().encode(parts.wrapped);

  if (id.length === 0 || id.length > 255) {
    throw new Error("A transit key id must encode to between 1 and 255 UTF-8 bytes.");
  }
  if (wrapped.length === 0 || wrapped.length > 65_535) {
    throw new Error("A wrapped data key must encode to between 1 and 65535 UTF-8 bytes.");
  }

  const out = new Uint8Array(1 + 1 + id.length + 2 + wrapped.length + parts.payload.length);
  let offset = 0;
  out[offset++] = TRANSIT_FORMAT_VERSION;
  out[offset++] = id.length;
  out.set(id, offset);
  offset += id.length;
  // Big-endian, because a wrapped key is comfortably larger than 255 bytes.
  out[offset++] = (wrapped.length >> 8) & 0xff;
  out[offset++] = wrapped.length & 0xff;
  out.set(wrapped, offset);
  offset += wrapped.length;
  out.set(parts.payload, offset);
  return out;
}

export function decodeTransitEnvelope(envelope: Uint8Array): TransitEnvelope {
  if (envelope[0] !== TRANSIT_FORMAT_VERSION) {
    throw new MalformedEnvelopeError(
      `expected a version-${TRANSIT_FORMAT_VERSION} envelope, got version ${String(envelope[0])}`,
    );
  }
  const idLength = envelope[1];
  if (idLength === undefined || idLength === 0) {
    throw new MalformedEnvelopeError("a version-3 envelope carries no key id");
  }
  let offset = 2 + idLength;
  const high = envelope[offset];
  const low = envelope[offset + 1];
  if (high === undefined || low === undefined) {
    throw new MalformedEnvelopeError("a version-3 envelope is truncated before its wrapped key");
  }
  const wrappedLength = (high << 8) | low;
  offset += 2;

  if (wrappedLength === 0 || envelope.length <= offset + wrappedLength + IV_LENGTH) {
    throw new MalformedEnvelopeError("a version-3 envelope is too short to hold a payload");
  }

  const decoder = new TextDecoder();
  return {
    keyId: decoder.decode(envelope.subarray(2, 2 + idLength)),
    wrapped: decoder.decode(envelope.subarray(offset, offset + wrappedLength)),
    payload: envelope.subarray(offset + wrappedLength),
  };
}

/**
 * An envelope names a key this deployment does not hold.
 *
 * Its own class so callers can tell "we cannot read this" apart from "this is
 * corrupt" -- the first is a deployment-configuration problem with an obvious
 * fix, the second is not. Both must stop the document either way: a
 * certificate that cannot be opened must never be silently treated as absent.
 */
export class KeyNotAvailableError extends Error {
  readonly keyId: string | null;

  constructor(keyId: string | null) {
    super(
      keyId === null
        ? "This envelope predates key identifiers and no legacy key is configured; " +
          "set the master key that sealed it as the rotating provider's `legacy` key."
        : `No key with id ${JSON.stringify(keyId)} is available to this deployment; ` +
          `it sealed an envelope that is still stored.`,
    );
    this.name = "KeyNotAvailableError";
    this.keyId = keyId;
  }
}
