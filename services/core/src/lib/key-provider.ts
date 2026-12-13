import { decryptCertificate, encryptCertificate } from "./crypto";
import {
  decodeTransitEnvelope,
  encodeTransitEnvelope,
  IV_LENGTH,
  KEYED_FORMAT_VERSION,
  keyIdOf,
  KeyNotAvailableError,
  LEGACY_FORMAT_VERSION,
  MalformedEnvelopeError,
  TRANSIT_FORMAT_VERSION,
  type TransitEnvelope,
} from "./envelope";
import { createHttpTransitClient } from "./kms/transit-client";
import { transitKeyProvider } from "./kms/transit";

/**
 * The cryptographic seam for secrets at rest (certificates, PINs, IdP
 * passwords): seal plaintext under the CURRENT key, open envelopes produced by
 * ANY key this deployment still knows.
 *
 * A KMS or Vault Transit provider implements the same two operations with its
 * own envelope, without any caller changing -- which is why callers hold a
 * provider instead of raw key bytes.
 *
 * ## Two envelope formats
 *
 * **Version 1** — `[1][iv 12][ciphertext]`, produced by `lib/crypto.ts` and by
 * {@link localMasterKeyProvider}. It carries **no key identifier**, which is
 * the concrete thing that made rotation impossible: given a stored row there
 * was no way to tell which key sealed it, so two keys could not be live at
 * once and a re-encryption pass could not be verified as finished.
 *
 * **Version 2** — `[2][idLength][id][iv 12][ciphertext]`, produced by
 * {@link rotatingKeyProvider}. Same AES-GCM construction; the only addition is
 * that the envelope says which key it belongs to.
 *
 * Version 1 is read forever. Every certificate and credential already in a
 * database is one, and a rotation that required re-onboarding every issuer
 * would not be a rotation anybody would run.
 */
export interface KeyProvider {
  seal(plaintext: Uint8Array): Promise<Uint8Array>;
  open(envelope: Uint8Array): Promise<Uint8Array>;
}

/**
 * The default provider: AES-GCM under a locally held 32-byte key, envelope
 * identical to `encryptCertificate`/`decryptCertificate`. The key's custody
 * (env var today, KMS-backed secret delivery tomorrow) is outside this
 * abstraction's scope.
 *
 * Deliberately still emits version 1. A deployment that never rotates is not
 * changed underneath it by rotation existing.
 */
export function localMasterKeyProvider(masterKey: Uint8Array): KeyProvider {
  return {
    async seal(plaintext) {
      return encryptCertificate(plaintext, masterKey);
    },
    async open(envelope) {
      return decryptCertificate(envelope, masterKey);
    },
  };
}

// ---------------------------------------------------------------------------
// Rotation
// ---------------------------------------------------------------------------

/** One key this deployment holds, and the id its envelopes carry. */
export interface KeyMaterial {
  /** Stable, human-meaningful, and never reused for different bytes. */
  id: string;
  /** 32 raw bytes. */
  key: Uint8Array;
}

export interface RotatingKeyProviderOptions {
  /** The key new envelopes are sealed under. */
  current: KeyMaterial;
  /** Keys retired but still needed to open stored envelopes. */
  previous?: readonly KeyMaterial[];
  /**
   * The master key that sealed version-1 envelopes -- the ones with no id.
   *
   * Supplied separately because it cannot be identified from the envelope, so
   * there can only ever be one of it, and because it is never used to seal:
   * every new envelope is version 2.
   */
  legacy?: Uint8Array;
}

/**
 * A provider that seals under one key and opens under several.
 *
 * This is what makes a rotation window possible: deploy with the new key as
 * `current` and the old one as `previous`, let `scripts/rotate-keys.ts`
 * re-encrypt every stored secret, then drop the old key once nothing names it.
 * At no point is a stored secret unreadable, which is the property that decides
 * whether a rotation is a routine operation or an outage.
 */
export function rotatingKeyProvider(options: RotatingKeyProviderOptions): KeyProvider {
  const keys = new Map<string, Uint8Array>();

  for (const material of [options.current, ...(options.previous ?? [])]) {
    if (keys.has(material.id)) {
      // Two different keys under one id would make an envelope's identifier
      // ambiguous, which defeats the entire point of carrying one.
      throw new Error(
        `Duplicate key id ${JSON.stringify(material.id)}: a key id must name exactly one key.`,
      );
    }
    if (material.key.length !== 32) {
      throw new Error(
        `Key ${JSON.stringify(material.id)} must contain 32 bytes, got ${material.key.length}.`,
      );
    }
    keys.set(material.id, material.key);
  }

  const idBytes = new TextEncoder().encode(options.current.id);
  if (idBytes.length === 0 || idBytes.length > 255) {
    throw new Error("A key id must encode to between 1 and 255 UTF-8 bytes.");
  }

  return {
    async seal(plaintext) {
      // The version-1 envelope from `crypto.ts` is reused verbatim and then
      // prefixed, so there is exactly one AES-GCM implementation in the
      // codebase rather than two that could drift apart.
      const inner = await encryptCertificate(plaintext, options.current.key);
      const payload = inner.subarray(1); // drop the version-1 marker

      const result = new Uint8Array(2 + idBytes.length + payload.length);
      result[0] = KEYED_FORMAT_VERSION;
      result[1] = idBytes.length;
      result.set(idBytes, 2);
      result.set(payload, 2 + idBytes.length);
      return result;
    },

    async open(envelope) {
      const keyId = keyIdOf(envelope);

      if (keyId === null) {
        if (options.legacy === undefined) throw new KeyNotAvailableError(null);
        return decryptCertificate(envelope, options.legacy);
      }

      const key = keys.get(keyId);
      if (key === undefined) throw new KeyNotAvailableError(keyId);

      // Rebuild the version-1 envelope `decryptCertificate` expects: the two
      // formats differ only by the id header.
      const payload = envelope.subarray(2 + new TextEncoder().encode(keyId).length);
      const inner = new Uint8Array(1 + payload.length);
      inner[0] = LEGACY_FORMAT_VERSION;
      inner.set(payload, 1);
      return decryptCertificate(inner, key);
    },
  };
}

/**
 * The provider every entry point builds: `server.ts`, `worker.ts`, the sandbox
 * harness and `scripts/rotate-keys.ts`.
 *
 * Centralised so all of them agree. Two of them disagreeing would be the worst
 * possible bug in this file -- the API sealing envelopes the worker cannot open
 * means documents that number correctly and then never sign.
 *
 * With no rotation configured it returns {@link localMasterKeyProvider}, byte
 * for byte what the deployment already had. Rotation is opt-in and additive.
 */
export function createKeyProvider(config: {
  masterKey: Uint8Array;
  currentKeyId: string | undefined;
  currentKey: Uint8Array | undefined;
  previousKeys: readonly KeyMaterial[];
  transitUrl?: string | undefined;
  transitToken?: string | undefined;
  transitKeyName?: string;
  transitMount?: string;
  transitTimeoutMs?: number;
}): KeyProvider {
  const { masterKey, currentKeyId, currentKey, previousKeys } = config;

  // An external key manager, when one is configured, outranks both local
  // options: it is the only arrangement in which this process never holds the
  // key that protects a taxpayer's certificate.
  if (config.transitUrl !== undefined || config.transitToken !== undefined) {
    if (config.transitUrl === undefined || config.transitToken === undefined) {
      throw new Error(
        "TIMBRE_TRANSIT_URL and TIMBRE_TRANSIT_TOKEN must be set together. Starting with " +
          "one of them would silently fall back to the local key, and an operator who " +
          "believes their certificates are in a key manager would be wrong.",
      );
    }
    return createTransitKeyProvider({
      baseUrl: config.transitUrl,
      token: config.transitToken,
      keyName: config.transitKeyName ?? "timbre-secrets",
      mount: config.transitMount ?? "transit",
      timeoutMs: config.transitTimeoutMs ?? 5_000,
      // Whatever this deployment used BEFORE the key manager keeps its ability
      // to read. Adopting a key manager has to be a migration, not a cliff:
      // every certificate already stored was sealed under the local key.
      fallback: createLocalProvider(config),
    });
  }

  // Half a configuration is refused rather than quietly falling back. An
  // operator who believes they have rotated, has not, and gets no signal at all
  // is the worst outcome available here -- worse than a failed start, because
  // it is discovered later and by something else.
  if (currentKeyId !== undefined && currentKey === undefined) {
    throw new Error(
      "TIMBRE_KEY_CURRENT_ID is set without TIMBRE_KEY_CURRENT: key rotation needs both, " +
        "and starting without rotation would silently keep sealing under the old key.",
    );
  }
  if (currentKey !== undefined && currentKeyId === undefined) {
    throw new Error(
      "TIMBRE_KEY_CURRENT is set without TIMBRE_KEY_CURRENT_ID: an envelope must be able to " +
        "name the key that sealed it, so the id is not optional.",
    );
  }
  if (currentKeyId === undefined && previousKeys.length > 0) {
    throw new Error(
      "TIMBRE_KEY_PREVIOUS is set without TIMBRE_KEY_CURRENT_ID/TIMBRE_KEY_CURRENT: retired " +
        "keys only mean something alongside a current one.",
    );
  }

  return createLocalProvider(config);
}

/**
 * Whichever LOCAL provider this configuration describes.
 *
 * Extracted because it is needed twice: on its own when no key manager is
 * configured, and as the read-only fallback behind one. Two copies of this
 * choice could disagree, and the way they would disagree is a deployment that
 * can seal but not open.
 */
function createLocalProvider(config: {
  masterKey: Uint8Array;
  currentKeyId: string | undefined;
  currentKey: Uint8Array | undefined;
  previousKeys: readonly KeyMaterial[];
}): KeyProvider {
  if (config.currentKeyId === undefined || config.currentKey === undefined) {
    return localMasterKeyProvider(config.masterKey);
  }

  return rotatingKeyProvider({
    current: { id: config.currentKeyId, key: config.currentKey },
    previous: config.previousKeys,
    // Everything sealed before rotation existed was sealed under this.
    legacy: config.masterKey,
  });
}

/**
 * Builds the Transit provider from plain options.
 *
 * `kms/transit.ts` imports this file's envelope helpers and this file imports
 * its constructor, which is a module cycle. It is broken by keeping the
 * envelope format in `lib/envelope.ts`, which neither of them exports back
 * into -- so both imports are static and there is no load-order hazard to
 * reason about at runtime.
 */
function createTransitKeyProvider(options: {
  baseUrl: string;
  token: string;
  keyName: string;
  mount: string;
  timeoutMs: number;
  fallback: KeyProvider;
}): KeyProvider {
  return transitKeyProvider({
    keyName: options.keyName,
    fallback: options.fallback,
    client: createHttpTransitClient({
      baseUrl: options.baseUrl,
      mount: options.mount,
      token: options.token,
      timeoutMs: options.timeoutMs,
    }),
  });
}

/**
 * Re-exported so every existing caller keeps importing the envelope surface
 * from here; `lib/envelope.ts` exists to break a module cycle, not to move
 * the public API.
 */
export {
  decodeTransitEnvelope,
  encodeTransitEnvelope,
  keyIdOf,
  KeyNotAvailableError,
  MalformedEnvelopeError,
  TRANSIT_FORMAT_VERSION,
  type TransitEnvelope,
};
