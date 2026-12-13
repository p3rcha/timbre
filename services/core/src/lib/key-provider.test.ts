import { describe, expect, test } from "bun:test";

import { encryptCertificate } from "./crypto";
import {
  createKeyProvider,
  KeyNotAvailableError,
  keyIdOf,
  localMasterKeyProvider,
  rotatingKeyProvider,
  type KeyMaterial,
} from "./key-provider";

/**
 * Key rotation, the half that was left open.
 *
 * The seam shipped with `localMasterKeyProvider`, and the note recorded that
 * rotation still wanted a re-encryption routine. What actually blocked it was
 * smaller and more concrete: the stored envelope is `[version][iv][ciphertext]`
 * and carries **no key identifier**, so given a row there is no way to tell
 * which key sealed it. Without that you cannot run two keys during a rotation
 * window, and you cannot verify that a re-encryption pass is finished.
 *
 * These tests pin the two properties that make rotation possible at all:
 * envelopes made before the change must keep opening forever, and an envelope
 * must say which key it belongs to.
 */

const KEY_A: KeyMaterial = { id: "key-a", key: new Uint8Array(32).fill(1) };
const KEY_B: KeyMaterial = { id: "key-b", key: new Uint8Array(32).fill(2) };
const SECRET = new TextEncoder().encode("a certificate PIN, or a PKCS#12");

function utf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

describe("rotatingKeyProvider - round trip", () => {
  test("what it seals, it opens", async () => {
    const provider = rotatingKeyProvider({ current: KEY_A });

    const opened = await provider.open(await provider.seal(SECRET));

    expect(utf8(opened)).toBe(utf8(SECRET));
  });

  test("a sealed envelope names the key that sealed it", async () => {
    const provider = rotatingKeyProvider({ current: KEY_A });

    expect(keyIdOf(await provider.seal(SECRET))).toBe("key-a");
  });

  test("two seals of the same plaintext differ, so the IV is not reused", async () => {
    const provider = rotatingKeyProvider({ current: KEY_A });

    const first = await provider.seal(SECRET);
    const second = await provider.seal(SECRET);

    expect(Buffer.from(first).toString("hex")).not.toBe(
      Buffer.from(second).toString("hex"),
    );
  });
});

describe("rotatingKeyProvider - during a rotation window", () => {
  test("it opens an envelope sealed by a previous key", async () => {
    // The whole point: the new key is live and rows sealed under the old one
    // still have to be readable, or rotation means an outage.
    const before = rotatingKeyProvider({ current: KEY_A });
    const envelope = await before.seal(SECRET);

    const after = rotatingKeyProvider({ current: KEY_B, previous: [KEY_A] });

    expect(utf8(await after.open(envelope))).toBe(utf8(SECRET));
  });

  test("it seals new envelopes under the CURRENT key, not a previous one", async () => {
    const provider = rotatingKeyProvider({ current: KEY_B, previous: [KEY_A] });

    expect(keyIdOf(await provider.seal(SECRET))).toBe("key-b");
  });

  test("an envelope naming a key this deployment does not hold is a loud failure", async () => {
    // Never a silent empty result: a certificate that cannot be opened must
    // stop the document, not sign it with nothing.
    const stranger = rotatingKeyProvider({ current: KEY_A });
    const envelope = await stranger.seal(SECRET);

    const provider = rotatingKeyProvider({ current: KEY_B });

    await expect(provider.open(envelope)).rejects.toThrow(KeyNotAvailableError);
  });

  test("the failure names the missing key id, so the fix is obvious", async () => {
    const stranger = rotatingKeyProvider({ current: KEY_A });
    const envelope = await stranger.seal(SECRET);
    const provider = rotatingKeyProvider({ current: KEY_B });

    await expect(provider.open(envelope)).rejects.toThrow(/key-a/);
  });

  test("a duplicate key id is refused at construction", async () => {
    // Two different keys under one id would make an envelope's identifier
    // ambiguous, which defeats the entire point of carrying one.
    expect(() =>
      rotatingKeyProvider({
        current: KEY_A,
        previous: [{ id: "key-a", key: new Uint8Array(32).fill(9) }],
      }),
    ).toThrow(/key-a/);
  });
});

describe("rotatingKeyProvider - envelopes sealed before key ids existed", () => {
  test("a version-1 envelope still opens, given the key that sealed it", async () => {
    // Every certificate and credential already in a database is one of these.
    // Failing to read them would mean rotation costs a re-onboarding.
    const legacy = await encryptCertificate(SECRET, KEY_A.key);

    const provider = rotatingKeyProvider({ current: KEY_B, legacy: KEY_A.key });

    expect(utf8(await provider.open(legacy))).toBe(utf8(SECRET));
  });

  test("a version-1 envelope has no key id to report", async () => {
    const legacy = await encryptCertificate(SECRET, KEY_A.key);

    expect(keyIdOf(legacy)).toBeNull();
  });

  test("a version-1 envelope with no legacy key configured fails loudly", async () => {
    const legacy = await encryptCertificate(SECRET, KEY_A.key);

    const provider = rotatingKeyProvider({ current: KEY_B });

    await expect(provider.open(legacy)).rejects.toThrow(KeyNotAvailableError);
  });

  test("the legacy key is never used to seal anything new", async () => {
    const provider = rotatingKeyProvider({ current: KEY_B, legacy: KEY_A.key });

    expect(keyIdOf(await provider.seal(SECRET))).toBe("key-b");
  });
});

describe("localMasterKeyProvider - unchanged", () => {
  test("it still produces the version-1 envelope its callers already store", async () => {
    // The default provider is not being changed underneath anyone: a
    // deployment that never rotates keeps working exactly as before.
    const provider = localMasterKeyProvider(KEY_A.key);

    expect(keyIdOf(await provider.seal(SECRET))).toBeNull();
  });

  test("a rotating provider can read what the local provider sealed", async () => {
    // This is the migration path: point a rotating provider at the old master
    // key as `legacy` and nothing needs re-onboarding.
    const local = localMasterKeyProvider(KEY_A.key);
    const envelope = await local.seal(SECRET);

    const rotating = rotatingKeyProvider({ current: KEY_B, legacy: KEY_A.key });

    expect(utf8(await rotating.open(envelope))).toBe(utf8(SECRET));
  });
});

describe("keyIdOf", () => {
  test("it refuses to guess at bytes that are not an envelope", () => {
    expect(() => keyIdOf(new Uint8Array([9, 9, 9]))).toThrow();
  });

  test("it refuses an empty input rather than reporting no key", () => {
    expect(() => keyIdOf(new Uint8Array())).toThrow();
  });
});

describe("createKeyProvider", () => {
  const LEGACY = new Uint8Array(32).fill(7);

  test("with no rotation configured it behaves exactly as before", async () => {
    const provider = createKeyProvider({
      masterKey: LEGACY,
      currentKeyId: undefined,
      currentKey: undefined,
      previousKeys: [],
    });

    // Version 1, the format every existing row is already in.
    expect(keyIdOf(await provider.seal(SECRET))).toBeNull();
  });

  test("with rotation configured it seals under the current key", async () => {
    const provider = createKeyProvider({
      masterKey: LEGACY,
      currentKeyId: KEY_B.id,
      currentKey: KEY_B.key,
      previousKeys: [],
    });

    expect(keyIdOf(await provider.seal(SECRET))).toBe("key-b");
  });

  test("with rotation configured it still opens the master key's old envelopes", async () => {
    // The migration path, and the reason rotation is not a re-onboarding: the
    // rows already in the database were sealed under TIMBRE_MASTER_KEY.
    const before = localMasterKeyProvider(LEGACY);
    const envelope = await before.seal(SECRET);

    const after = createKeyProvider({
      masterKey: LEGACY,
      currentKeyId: KEY_B.id,
      currentKey: KEY_B.key,
      previousKeys: [],
    });

    expect(utf8(await after.open(envelope))).toBe(utf8(SECRET));
  });

  test("half a rotation configuration is refused, not silently ignored", async () => {
    // Falling back to the old provider here would be the worst possible
    // behaviour: an operator who believes they have rotated, has not, and gets
    // no signal at all.
    expect(() =>
      createKeyProvider({
        masterKey: LEGACY,
        currentKeyId: "key-b",
        currentKey: undefined,
        previousKeys: [],
      }),
    ).toThrow(/TIMBRE_KEY_CURRENT/);

    expect(() =>
      createKeyProvider({
        masterKey: LEGACY,
        currentKeyId: undefined,
        currentKey: KEY_B.key,
        previousKeys: [],
      }),
    ).toThrow(/TIMBRE_KEY_CURRENT_ID/);
  });

  test("previous keys configured without a current key are refused too", () => {
    expect(() =>
      createKeyProvider({
        masterKey: LEGACY,
        currentKeyId: undefined,
        currentKey: undefined,
        previousKeys: [KEY_A],
      }),
    ).toThrow(/TIMBRE_KEY_PREVIOUS/);
  });

  test("it opens envelopes sealed under a retired key", async () => {
    const old = createKeyProvider({
      masterKey: LEGACY,
      currentKeyId: KEY_A.id,
      currentKey: KEY_A.key,
      previousKeys: [],
    });
    const envelope = await old.seal(SECRET);

    const now = createKeyProvider({
      masterKey: LEGACY,
      currentKeyId: KEY_B.id,
      currentKey: KEY_B.key,
      previousKeys: [KEY_A],
    });

    expect(utf8(await now.open(envelope))).toBe(utf8(SECRET));
  });
});

describe("createKeyProvider - external key manager", () => {
  const LEGACY = new Uint8Array(32).fill(7);

  function base() {
    return {
      masterKey: LEGACY,
      currentKeyId: undefined,
      currentKey: undefined,
      previousKeys: [],
    };
  }

  test("half a transit configuration is refused, not silently ignored", () => {
    // Falling back to the local key here is the worst outcome available: an
    // operator who believes their certificates are in a key manager, and is
    // wrong, and gets no signal.
    expect(() =>
      createKeyProvider({ ...base(), transitUrl: "http://openbao:8200" }),
    ).toThrow(/TIMBRE_TRANSIT_TOKEN/);

    expect(() => createKeyProvider({ ...base(), transitToken: "t" })).toThrow(
      /TIMBRE_TRANSIT_URL/,
    );
  });

  test("a full transit configuration wins over the local key", async () => {
    // Constructing must not touch the network -- only sealing does.
    const provider = createKeyProvider({
      ...base(),
      transitUrl: "http://openbao.invalid:8200",
      transitToken: "root",
      transitKeyName: "timbre-secrets",
      transitMount: "transit",
      transitTimeoutMs: 50,
    });

    // Reaching an address that does not resolve proves it went to the key
    // manager rather than sealing locally, without needing one running.
    await expect(provider.seal(SECRET)).rejects.toThrow(/transit/i);
  });

  test("it wins over a configured rotating local key too", async () => {
    // Both configured is a misconfiguration, but it must resolve to the
    // STRONGER custody story rather than to whichever branch is checked first.
    const provider = createKeyProvider({
      masterKey: LEGACY,
      currentKeyId: "local",
      currentKey: KEY_B.key,
      previousKeys: [],
      transitUrl: "http://openbao.invalid:8200",
      transitToken: "root",
      transitTimeoutMs: 50,
    });

    await expect(provider.seal(SECRET)).rejects.toThrow(/transit/i);
  });
});
