import { describe, expect, test } from "bun:test";

import { keyIdOf, KeyNotAvailableError, localMasterKeyProvider } from "../key-provider";
import {
  transitKeyProvider,
  TransitUnavailableError,
  type TransitClient,
  type TransitDataKey,
} from "./transit";

/**
 * The OpenBao / Vault Transit provider.
 *
 * Tested against a fake `TransitClient` rather than a live server, because what
 * needs pinning is Timbre's half of the contract: that the plaintext never
 * leaves this process, that a data key is used once and then unusable, that an
 * unreachable key manager is a loud failure rather than a silent one, and that
 * the envelope still says which key version sealed it so `keys:rotate` can tell
 * a stale row from a current one.
 *
 * A live OpenBao is exercised separately by the gated integration test, which
 * is the only thing that can prove the wire format is right.
 */

const SECRET = new TextEncoder().encode("a PKCS#12, or a certificate PIN");
const KEY_NAME = "timbre-secrets";

function utf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/**
 * A Transit stand-in that wraps a data key by XOR-ing it with a per-version
 * pad. Deliberately NOT real cryptography -- it exists to make "was this the
 * key Transit handed out, unwrapped by the version that wrapped it" checkable,
 * and using AES here would only obscure that.
 */
function fakeTransit(options: { version?: number } = {}) {
  let version = options.version ?? 1;
  const issued: Uint8Array[] = [];
  let dataKeyCalls = 0;
  let decryptCalls = 0;

  function pad(forVersion: number): number {
    return (forVersion * 37) % 251;
  }

  const client: TransitClient = {
    async generateDataKey(keyName) {
      if (keyName !== KEY_NAME) throw new Error(`unexpected key ${keyName}`);
      dataKeyCalls += 1;
      const plaintext = new Uint8Array(32).fill(dataKeyCalls);
      // A COPY: the provider scrubs the array it was handed, so holding the
      // live reference would make every issued key read back as zeros.
      issued.push(Uint8Array.from(plaintext));
      const wrapped = plaintext.map((byte) => byte ^ pad(version));
      return {
        plaintext,
        ciphertext: `vault:v${version}:${Buffer.from(wrapped).toString("base64")}`,
      } satisfies TransitDataKey;
    },
    async decryptDataKey(keyName, ciphertext) {
      if (keyName !== KEY_NAME) throw new Error(`unexpected key ${keyName}`);
      decryptCalls += 1;
      const match = /^vault:v(\d+):(.+)$/.exec(ciphertext);
      if (match === null) throw new Error(`unparseable ciphertext ${ciphertext}`);
      const wrappedVersion = Number(match[1]);
      const wrapped = Uint8Array.from(Buffer.from(match[2] ?? "", "base64"));
      return wrapped.map((byte) => byte ^ pad(wrappedVersion));
    },
  };

  return {
    client,
    issued,
    get dataKeyCalls() {
      return dataKeyCalls;
    },
    get decryptCalls() {
      return decryptCalls;
    },
    rotate() {
      version += 1;
    },
    get version() {
      return version;
    },
  };
}

describe("transitKeyProvider - round trip", () => {
  test("what it seals, it opens", async () => {
    const transit = fakeTransit();
    const provider = transitKeyProvider({ client: transit.client, keyName: KEY_NAME });

    const opened = await provider.open(await provider.seal(SECRET));

    expect(utf8(opened)).toBe(utf8(SECRET));
  });

  test("the envelope names the Transit key and its version", async () => {
    // `keys:rotate` skips a row already sealed under the current key, so the
    // envelope has to carry enough to answer "is this current?".
    const transit = fakeTransit({ version: 3 });
    const provider = transitKeyProvider({ client: transit.client, keyName: KEY_NAME });

    expect(keyIdOf(await provider.seal(SECRET))).toBe("vault:timbre-secrets:v3");
  });

  test("a fresh data key is requested for every seal", async () => {
    // Reusing one data key across documents would make a single unwrap enough
    // to read every certificate sealed after it.
    const transit = fakeTransit();
    const provider = transitKeyProvider({ client: transit.client, keyName: KEY_NAME });

    await provider.seal(SECRET);
    await provider.seal(SECRET);

    expect(transit.dataKeyCalls).toBe(2);
    expect(Buffer.from(transit.issued[0] ?? []).toString("hex")).not.toBe(
      Buffer.from(transit.issued[1] ?? []).toString("hex"),
    );
  });

  test("the data key is scrubbed once the envelope is built", async () => {
    // The wrapped copy is the only one that should outlive the call. A 32-byte
    // key left in the heap is a key that survives into a crash dump.
    let handedOut: Uint8Array | undefined;
    const transit = fakeTransit();
    const provider = transitKeyProvider({
      keyName: KEY_NAME,
      client: {
        async generateDataKey(keyName) {
          const key = await transit.client.generateDataKey(keyName);
          handedOut = key.plaintext;
          return key;
        },
        decryptDataKey: transit.client.decryptDataKey,
      },
    });

    await provider.seal(SECRET);

    expect(handedOut).toBeDefined();
    expect([...(handedOut ?? [])].every((byte) => byte === 0)).toBe(true);
  });

  test("two seals of the same plaintext produce different envelopes", async () => {
    const transit = fakeTransit();
    const provider = transitKeyProvider({ client: transit.client, keyName: KEY_NAME });

    const first = await provider.seal(SECRET);
    const second = await provider.seal(SECRET);

    expect(Buffer.from(first).toString("hex")).not.toBe(
      Buffer.from(second).toString("hex"),
    );
  });
});

describe("transitKeyProvider - what it sends to the key manager", () => {
  test("the plaintext secret is never sent", async () => {
    // The point of envelope encryption here: a certificate is ~7 KB and would
    // be a round trip per signature, and more importantly the key manager has
    // no business holding the taxpayer's private key.
    const sent: string[] = [];
    const transit = fakeTransit();
    const spying: TransitClient = {
      generateDataKey: transit.client.generateDataKey,
      async decryptDataKey(keyName, ciphertext) {
        sent.push(ciphertext);
        return transit.client.decryptDataKey(keyName, ciphertext);
      },
    };
    const provider = transitKeyProvider({ client: spying, keyName: KEY_NAME });

    await provider.open(await provider.seal(SECRET));

    const secretHex = Buffer.from(SECRET).toString("hex");
    for (const payload of sent) {
      expect(payload).not.toContain(secretHex);
      expect(Buffer.from(payload).toString("hex")).not.toContain(secretHex);
    }
  });

  test("opening asks the key manager to unwrap exactly once", async () => {
    const transit = fakeTransit();
    const provider = transitKeyProvider({ client: transit.client, keyName: KEY_NAME });
    const envelope = await provider.seal(SECRET);

    await provider.open(envelope);

    expect(transit.decryptCalls).toBe(1);
  });
});

describe("transitKeyProvider - rotation", () => {
  test("an envelope sealed before a rotation still opens after it", async () => {
    // Rotating in the key manager must not strand what is already stored;
    // `keys:rotate` is what eventually moves those rows forward.
    const transit = fakeTransit({ version: 1 });
    const provider = transitKeyProvider({ client: transit.client, keyName: KEY_NAME });
    const before = await provider.seal(SECRET);

    transit.rotate();

    expect(utf8(await provider.open(before))).toBe(utf8(SECRET));
  });

  test("new envelopes carry the new version, so a rotation pass can tell them apart", async () => {
    const transit = fakeTransit({ version: 1 });
    const provider = transitKeyProvider({ client: transit.client, keyName: KEY_NAME });
    const before = await provider.seal(SECRET);

    transit.rotate();
    const after = await provider.seal(SECRET);

    expect(keyIdOf(before)).toBe("vault:timbre-secrets:v1");
    expect(keyIdOf(after)).toBe("vault:timbre-secrets:v2");
  });
});

describe("transitKeyProvider - failure is loud", () => {
  test("an unreachable key manager throws rather than returning nothing", async () => {
    // A certificate that cannot be opened must stop the document. Degrading to
    // an empty result would sign with nothing, or file without signing.
    const provider = transitKeyProvider({
      keyName: KEY_NAME,
      client: {
        async generateDataKey() {
          throw new Error("connect ECONNREFUSED");
        },
        async decryptDataKey() {
          throw new Error("connect ECONNREFUSED");
        },
      },
    });

    await expect(provider.seal(SECRET)).rejects.toThrow(TransitUnavailableError);
    await expect(provider.open(new Uint8Array([3, 1, 65, 0, 1, 66]))).rejects.toThrow();
  });

  test("the failure names the key manager, not the secret", async () => {
    const provider = transitKeyProvider({
      keyName: KEY_NAME,
      client: {
        async generateDataKey() {
          throw new Error("connect ECONNREFUSED 127.0.0.1:8200");
        },
        async decryptDataKey() {
          throw new Error("nope");
        },
      },
    });

    await expect(provider.seal(SECRET)).rejects.toThrow(/transit/i);
  });

  test("a data key of the wrong length is refused rather than padded", async () => {
    // A short key would silently weaken every envelope sealed under it.
    const provider = transitKeyProvider({
      keyName: KEY_NAME,
      client: {
        async generateDataKey() {
          return { plaintext: new Uint8Array(16).fill(9), ciphertext: "vault:v1:AAAA" };
        },
        async decryptDataKey() {
          return new Uint8Array(16).fill(9);
        },
      },
    });

    await expect(provider.seal(SECRET)).rejects.toThrow(/32/);
  });
});

describe("transitKeyProvider - envelopes it did not produce", () => {
  test("a version-1 envelope is refused, since Transit cannot open it", async () => {
    // The local provider's envelopes are sealed under TIMBRE_MASTER_KEY, which
    // the key manager has never seen. Refusing says so; guessing would produce
    // an unexplainable decrypt failure deep inside AES.
    const transit = fakeTransit();
    const provider = transitKeyProvider({ client: transit.client, keyName: KEY_NAME });

    const legacy = new Uint8Array(1 + 12 + 16);
    legacy[0] = 1;

    await expect(provider.open(legacy)).rejects.toThrow(KeyNotAvailableError);
  });

  test("with a fallback, a version-1 envelope is opened by it", async () => {
    // Adopting a key manager has to be a MIGRATION, not a cliff: every
    // certificate already stored was sealed under the local key, and without
    // this the first document after the switch fails to sign.
    const local = localMasterKeyProvider(new Uint8Array(32).fill(5));
    const legacyEnvelope = await local.seal(SECRET);

    const transit = fakeTransit();
    const provider = transitKeyProvider({
      client: transit.client,
      keyName: KEY_NAME,
      fallback: local,
    });

    expect(utf8(await provider.open(legacyEnvelope))).toBe(utf8(SECRET));
  });

  test("the fallback is never used to SEAL", async () => {
    // If it were, adopting a key manager would quietly keep writing envelopes
    // the key manager does not protect.
    const local = localMasterKeyProvider(new Uint8Array(32).fill(5));
    const transit = fakeTransit();
    const provider = transitKeyProvider({
      client: transit.client,
      keyName: KEY_NAME,
      fallback: local,
    });

    expect(keyIdOf(await provider.seal(SECRET))).toBe("vault:timbre-secrets:v1");
    expect(transit.dataKeyCalls).toBe(1);
  });

  test("an envelope naming a DIFFERENT Transit key is refused", async () => {
    const transit = fakeTransit();
    const mine = transitKeyProvider({ client: transit.client, keyName: KEY_NAME });
    const envelope = await mine.seal(SECRET);

    const other = transitKeyProvider({ client: transit.client, keyName: "someone-elses" });

    await expect(other.open(envelope)).rejects.toThrow(KeyNotAvailableError);
  });
});
