import { expect, test } from "bun:test";
import { decryptCertificate, encryptCertificate } from "./crypto";

const key = crypto.getRandomValues(new Uint8Array(32));

test("round-trips certificate bytes", async () => {
  const plaintext = new TextEncoder().encode("fake-p12-content");
  const encrypted = await encryptCertificate(plaintext, key);

  expect(encrypted).not.toEqual(plaintext);
  expect(await decryptCertificate(encrypted, key)).toEqual(plaintext);
});

test("rejects tampered ciphertext", async () => {
  const encrypted = await encryptCertificate(new Uint8Array([1, 2, 3]), key);
  const lastIndex = encrypted.length - 1;
  encrypted[lastIndex] = (encrypted[lastIndex] ?? 0) ^ 1;

  await expect(decryptCertificate(encrypted, key)).rejects.toThrow();
});
