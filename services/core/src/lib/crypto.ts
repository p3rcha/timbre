const FORMAT_VERSION = 1;
const IV_LENGTH = 12;

function arrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

async function importKey(masterKey: Uint8Array, usage: KeyUsage) {
  if (masterKey.length !== 32) {
    throw new Error("Master key must contain 32 bytes");
  }

  return crypto.subtle.importKey(
    "raw",
    arrayBufferView(masterKey),
    "AES-GCM",
    false,
    [usage],
  );
}

// Production deployments must replace the environment master key with a real
// KMS-backed envelope-encryption design such as AWS KMS or Vault Transit.
export async function encryptCertificate(
  plaintext: Uint8Array,
  masterKey: Uint8Array,
): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const key = await importKey(masterKey, "encrypt");
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      arrayBufferView(plaintext),
    ),
  );
  const result = new Uint8Array(1 + IV_LENGTH + encrypted.length);

  result[0] = FORMAT_VERSION;
  result.set(iv, 1);
  result.set(encrypted, 1 + IV_LENGTH);
  return result;
}

export async function decryptCertificate(
  serialized: Uint8Array,
  masterKey: Uint8Array,
): Promise<Uint8Array> {
  if (serialized[0] !== FORMAT_VERSION || serialized.length <= 1 + IV_LENGTH) {
    throw new Error("Unsupported or invalid encrypted certificate format");
  }

  const iv = serialized.slice(1, 1 + IV_LENGTH);
  const ciphertext = serialized.slice(1 + IV_LENGTH);
  const key = await importKey(masterKey, "decrypt");

  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: arrayBufferView(iv) },
      key,
      arrayBufferView(ciphertext),
    ),
  );
}
