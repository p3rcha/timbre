import { beforeAll, describe, expect, test } from "bun:test";

import { keyIdOf } from "../key-provider";
import { createHttpTransitClient } from "./transit-client";
import { transitKeyProvider } from "./transit";

/**
 * The Transit provider against a REAL OpenBao.
 *
 * `transit.test.ts` proves Timbre's half of the contract against a fake. This
 * file proves the other half -- the wire format -- and it is the only thing
 * that can. A fake I wrote agrees with the client I wrote by construction; a
 * misread of OpenBao's `datakey` response shape, its base64 conventions or its
 * ciphertext prefix would sail through every unit test in the suite and fail
 * the first time a real certificate was sealed.
 *
 *   docker compose -f compose.yaml -f compose.kms.yaml up -d
 *   docker compose -f compose.yaml -f compose.kms.yaml exec api bun run kms:init
 *   docker compose -f compose.yaml -f compose.kms.yaml exec api bun run test:kms
 *
 * Gated, like every other test that needs something running: absent the flag it
 * skips rather than failing, because a developer without OpenBao up is not
 * doing anything wrong.
 */

const describeTransit =
  process.env.RUN_TRANSIT_INTEGRATION_TESTS === "true" ? describe : describe.skip;

const SECRET = new TextEncoder().encode(
  "a PKCS#12 stands in for this: several kilobytes of private key",
);

function utf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

describeTransit("Transit provider against a live OpenBao", () => {
  const baseUrl = process.env.TIMBRE_TRANSIT_URL ?? "http://openbao:8200";
  const token = process.env.TIMBRE_TRANSIT_TOKEN ?? "timbre-dev-root";
  const mount = process.env.TIMBRE_TRANSIT_MOUNT ?? "transit";
  const keyName = process.env.TIMBRE_TRANSIT_KEY_NAME ?? "timbre-secrets";

  const client = createHttpTransitClient({ baseUrl, mount, token, timeoutMs: 10_000 });
  const provider = transitKeyProvider({ client, keyName });

  beforeAll(async () => {
    // Fail here with something readable rather than inside the first assertion.
    const response = await fetch(`${baseUrl}/v1/${mount}/keys/${keyName}`, {
      headers: { "x-vault-token": token },
    });
    if (!response.ok) {
      throw new Error(
        `OpenBao has no key "${keyName}" on mount "${mount}" (HTTP ${response.status}). ` +
          `Run \`bun run kms:init\` first.`,
      );
    }
  });

  test("a secret round-trips through the key manager", async () => {
    const opened = await provider.open(await provider.seal(SECRET));

    expect(utf8(opened)).toBe(utf8(SECRET));
  });

  test("OpenBao's ciphertext prefix is what the envelope records", async () => {
    // The provider parses `vault:v<n>:` to decide which key version sealed a
    // row. If OpenBao's prefix ever differed, rotation would silently stop
    // being able to tell current rows from stale ones.
    const keyId = keyIdOf(await provider.seal(SECRET));

    expect(keyId).toMatch(new RegExp(`^vault:${keyName}:v\\d+$`));
  });

  test("the data key really is 32 bytes of AES-256 material", async () => {
    // The provider refuses anything else, so this passing means the request
    // (`bits: 256`) and OpenBao's base64 encoding agree with each other.
    const dataKey = await client.generateDataKey(keyName);

    expect(dataKey.plaintext.length).toBe(32);
    expect(dataKey.ciphertext.startsWith("vault:")).toBe(true);
  });

  test("each seal gets its own data key", async () => {
    const first = await client.generateDataKey(keyName);
    const second = await client.generateDataKey(keyName);

    expect(Buffer.from(first.plaintext).toString("hex")).not.toBe(
      Buffer.from(second.plaintext).toString("hex"),
    );
  });

  test("a rotation leaves already-sealed secrets readable", async () => {
    // The property that decides whether rotating is routine or an outage.
    const before = await provider.seal(SECRET);
    const beforeKeyId = keyIdOf(before);

    const rotated = await fetch(`${baseUrl}/v1/${mount}/keys/${keyName}/rotate`, {
      method: "POST",
      headers: { "x-vault-token": token },
    });
    expect(rotated.ok).toBe(true);

    expect(utf8(await provider.open(before))).toBe(utf8(SECRET));

    const after = await provider.seal(SECRET);
    expect(keyIdOf(after)).not.toBe(beforeKeyId);
    expect(utf8(await provider.open(after))).toBe(utf8(SECRET));
  });

  test("a bad token is a loud failure, not an empty result", async () => {
    const wrong = transitKeyProvider({
      keyName,
      client: createHttpTransitClient({
        baseUrl,
        mount,
        token: "definitely-not-the-token",
        timeoutMs: 10_000,
      }),
    });

    await expect(wrong.seal(SECRET)).rejects.toThrow();
  });

  test("an envelope from a different key is refused rather than mis-decrypted", async () => {
    const other = transitKeyProvider({ keyName: "some-other-key", client });

    await expect(other.open(await provider.seal(SECRET))).rejects.toThrow();
  });
});
