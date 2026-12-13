import { describe, expect, test } from "bun:test";
import { hashApiKey } from "../middleware/auth";
import { createDevelopmentSeed } from "./seed";
import { decryptCertificate } from "../lib/crypto";

const environment = {
  DATABASE_URL: "postgres://timbre:timbre@postgres:5432/timbre",
  TIMBRE_MASTER_KEY: Buffer.alloc(32, 3).toString("base64"),
  LOCAL_DEVELOPMENT_SEED_ENABLED: "true",
  LOCAL_DEVELOPMENT_API_KEY: "timbre-local-development-key",
  LOCAL_ACCOUNT_ID: "44444444-4444-4444-8444-444444444444",
  LOCAL_PROJECT_ID: "11111111-1111-4111-8111-111111111111",
  LOCAL_API_KEY_ID: "55555555-5555-4555-8555-555555555555",
  LOCAL_ISSUER_ID: "22222222-2222-4222-8222-222222222222",
  LOCAL_ISSUER_ENVIRONMENT_CREDENTIAL_ID:
    "66666666-6666-4666-8666-666666666666",
};

describe("development seed", () => {
  test("derives deterministic sandbox records without storing the plaintext API key", async () => {
    const seed = await createDevelopmentSeed(environment);

    expect(seed.databaseUrl).toBe(environment.DATABASE_URL);
    expect(seed.account).toEqual({
      id: environment.LOCAL_ACCOUNT_ID,
      name: "Timbre Local Development Account",
    });
    expect(seed.project).toEqual({
      id: environment.LOCAL_PROJECT_ID,
      accountId: environment.LOCAL_ACCOUNT_ID,
      name: "Timbre Local Development",
      webhookUrl: "https://example.invalid/timbre-webhook",
      environment: "sandbox",
      rateLimit: 1_000,
    });
    expect(seed.apiKey).toEqual({
      id: environment.LOCAL_API_KEY_ID,
      projectId: environment.LOCAL_PROJECT_ID,
      keyHash: await hashApiKey(environment.LOCAL_DEVELOPMENT_API_KEY),
    });
    expect(seed.issuerProfile).toMatchObject({
      id: environment.LOCAL_ISSUER_ID,
      accountId: environment.LOCAL_ACCOUNT_ID,
      identification: "3101123456",
      tradeName: "Timbre Local Development Issuer",
      active: true,
    });
    expect(seed.issuerEnvironmentCredential).toMatchObject({
      id: environment.LOCAL_ISSUER_ENVIRONMENT_CREDENTIAL_ID,
      issuerId: environment.LOCAL_ISSUER_ID,
      environment: "sandbox",
      haciendaUsername: "not-a-real-hacienda-user",
    });

    // The values stay obviously fake, but they are stored in the SAME AES-GCM
    // envelope format the worker expects — plaintext here made every local
    // signing attempt die on decrypt instead of on the certificate itself.
    const masterKey = Buffer.from(environment.TIMBRE_MASTER_KEY, "base64");
    const open = async (envelope: Uint8Array) =>
      new TextDecoder().decode(await decryptCertificate(envelope, masterKey));

    expect(seed.issuerProfile.certificateP12).not.toBeUndefined();
    expect(await open(seed.issuerProfile.certificateP12 as Uint8Array)).toBe(
      "not-a-real-p12-certificate",
    );
    expect(
      await open(
        Uint8Array.from(
          Buffer.from(seed.issuerProfile.certificatePassword as string, "base64"),
        ),
      ),
    ).toBe("not-a-real-certificate-password");
    expect(
      await open(
        Uint8Array.from(
          Buffer.from(
            seed.issuerEnvironmentCredential.haciendaPassword as string,
            "base64",
          ),
        ),
      ),
    ).toBe("not-a-real-hacienda-password");
    // A reader of the raw row must not find the secret in the clear.
    expect(JSON.stringify(seed)).not.toContain("not-a-real-hacienda-password");
    expect(JSON.stringify(seed)).not.toContain(
      environment.LOCAL_DEVELOPMENT_API_KEY,
    );
  });

  test("rejects missing or invalid development seed configuration", async () => {
    await expect(
      createDevelopmentSeed({
        ...environment,
        LOCAL_ISSUER_ID: "not-a-uuid",
      }),
    ).rejects.toThrow();

    const { LOCAL_DEVELOPMENT_API_KEY: _, ...missingApiKey } = environment;
    await expect(createDevelopmentSeed(missingApiKey)).rejects.toThrow();
  });

  test("requires an explicit development seed safety opt-in", async () => {
    const { LOCAL_DEVELOPMENT_SEED_ENABLED: _, ...missingSafetyOptIn } =
      environment;

    await expect(createDevelopmentSeed(missingSafetyOptIn)).rejects.toThrow();
    await expect(
      createDevelopmentSeed({
        ...environment,
        LOCAL_DEVELOPMENT_SEED_ENABLED: "false",
      }),
    ).rejects.toThrow();
  });
});
