import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { hashApiKey } from "../middleware/auth";
import { encryptCertificate } from "../lib/crypto";

/**
 * `certificate_password` and `hacienda_password` are `text` columns while every
 * Timbre secret is opaque envelope bytes — base64 is the boundary encoding,
 * matching `db/issuers-store.ts`.
 */
function encodeSecretColumn(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}
import { createDatabase, type CoreDatabase } from "./client";
import {
  accounts,
  apiKeys,
  issuerEnvironmentCredentials,
  issuerProfiles,
  projects,
} from "./schema";

const developmentSeedEnvironmentSchema = z.object({
  DATABASE_URL: z.url(),
  TIMBRE_MASTER_KEY: z.string().transform((value, context) => {
    const key = Buffer.from(value, "base64");
    if (key.length !== 32) {
      context.addIssue({
        code: "custom",
        message: "TIMBRE_MASTER_KEY must be a base64-encoded 32-byte key",
      });
      return z.NEVER;
    }
    return key;
  }),
  LOCAL_DEVELOPMENT_SEED_ENABLED: z.literal("true"),
  LOCAL_DEVELOPMENT_API_KEY: z.string().min(16),
  LOCAL_ACCOUNT_ID: z.uuid(),
  LOCAL_PROJECT_ID: z.uuid(),
  LOCAL_API_KEY_ID: z.uuid(),
  LOCAL_ISSUER_ID: z.uuid(),
  LOCAL_ISSUER_ENVIRONMENT_CREDENTIAL_ID: z.uuid(),
});

export interface DevelopmentSeed {
  databaseUrl: string;
  account: typeof accounts.$inferInsert;
  project: typeof projects.$inferInsert;
  apiKey: typeof apiKeys.$inferInsert;
  issuerProfile: typeof issuerProfiles.$inferInsert;
  issuerEnvironmentCredential: typeof issuerEnvironmentCredentials.$inferInsert;
}

export async function createDevelopmentSeed(
  environment: Record<string, string | undefined>,
): Promise<DevelopmentSeed> {
  const parsed = developmentSeedEnvironmentSchema.parse(environment);

  return {
    databaseUrl: parsed.DATABASE_URL,
    account: {
      id: parsed.LOCAL_ACCOUNT_ID,
      name: "Timbre Local Development Account",
    },
    project: {
      id: parsed.LOCAL_PROJECT_ID,
      accountId: parsed.LOCAL_ACCOUNT_ID,
      name: "Timbre Local Development",
      webhookUrl: "https://example.invalid/timbre-webhook",
      environment: "sandbox",
      rateLimit: 1_000,
    },
    apiKey: {
      id: parsed.LOCAL_API_KEY_ID,
      projectId: parsed.LOCAL_PROJECT_ID,
      keyHash: await hashApiKey(parsed.LOCAL_DEVELOPMENT_API_KEY),
    },
    // The VALUES are deliberately fake, but they are stored in the same AES-GCM
    // envelope format the worker expects. Storing plaintext here made every
    // local signing attempt fail on decrypt rather than on the certificate
    // itself, which is a different (and far more confusing) failure than the one
    // a developer is trying to reproduce.
    issuerProfile: {
      id: parsed.LOCAL_ISSUER_ID,
      accountId: parsed.LOCAL_ACCOUNT_ID,
      identification: "3101123456",
      tradeName: "Timbre Local Development Issuer",
      certificateP12: await encryptCertificate(
        new TextEncoder().encode("not-a-real-p12-certificate"),
        parsed.TIMBRE_MASTER_KEY,
      ),
      certificatePassword: encodeSecretColumn(
        await encryptCertificate(
          new TextEncoder().encode("not-a-real-certificate-password"),
          parsed.TIMBRE_MASTER_KEY,
        ),
      ),
      active: true,
    },
    issuerEnvironmentCredential: {
      id: parsed.LOCAL_ISSUER_ENVIRONMENT_CREDENTIAL_ID,
      issuerId: parsed.LOCAL_ISSUER_ID,
      environment: "sandbox",
      haciendaUsername: "not-a-real-hacienda-user",
      haciendaPassword: encodeSecretColumn(
        await encryptCertificate(
          new TextEncoder().encode("not-a-real-hacienda-password"),
          parsed.TIMBRE_MASTER_KEY,
        ),
      ),
    },
  };
}

export async function seedDevelopmentDatabase(
  database: CoreDatabase,
  seed: DevelopmentSeed,
): Promise<void> {
  await database.transaction(async (transaction) => {
    const [keyOwner] = await transaction
      .select({ id: apiKeys.id, projectId: apiKeys.projectId })
      .from(apiKeys)
      .where(eq(apiKeys.keyHash, seed.apiKey.keyHash))
      .limit(1);

    if (keyOwner && keyOwner.projectId !== seed.project.id) {
      throw new Error(
        "Development seed API key is already assigned to a different project",
      );
    }

    await transaction
      .insert(accounts)
      .values(seed.account)
      .onConflictDoUpdate({
        target: accounts.id,
        set: { name: seed.account.name },
      });

    await transaction
      .insert(projects)
      .values(seed.project)
      .onConflictDoUpdate({
        target: projects.id,
        set: {
          accountId: seed.project.accountId,
          name: seed.project.name,
          webhookUrl: seed.project.webhookUrl,
          environment: seed.project.environment,
          rateLimit: seed.project.rateLimit,
        },
      });

    // `api_keys` has TWO unique constraints (the id and the key hash), so a
    // single id-targeted upsert is not idempotent: a database seeded before
    // LOCAL_API_KEY_ID was pinned holds this very key under a different row id,
    // and inserting the configured id would collide on the key-hash index --
    // which is exactly how `docker compose up` fails against an older database.
    // When the key already exists, adopt that row (it is the same credential)
    // instead of minting a second one.
    if (keyOwner) {
      await transaction
        .update(apiKeys)
        .set({ projectId: seed.apiKey.projectId, revokedAt: null })
        .where(eq(apiKeys.id, keyOwner.id));
    } else {
      await transaction
        .insert(apiKeys)
        .values(seed.apiKey)
        .onConflictDoUpdate({
          target: apiKeys.id,
          set: {
            projectId: seed.apiKey.projectId,
            keyHash: seed.apiKey.keyHash,
            revokedAt: null,
          },
        });
    }

    // `issuer_profiles` is unique per account, so the same reasoning as for the
    // API key applies: adopt the account's existing profile rather than
    // inserting a second one under the configured id.
    const [existingProfile] = await transaction
      .select({ id: issuerProfiles.id })
      .from(issuerProfiles)
      .where(eq(issuerProfiles.accountId, seed.issuerProfile.accountId))
      .limit(1);
    // `$inferInsert` types the id as optional (the column has a default), but the
    // development seed always pins it from LOCAL_ISSUER_ID.
    const configuredIssuerId = seed.issuerProfile.id;
    if (typeof configuredIssuerId !== "string") {
      throw new Error("Development seed issuer profile requires an explicit id");
    }
    const issuerProfileId = existingProfile?.id ?? configuredIssuerId;

    if (existingProfile) {
      await transaction
        .update(issuerProfiles)
        .set({
          identification: seed.issuerProfile.identification,
          tradeName: seed.issuerProfile.tradeName,
          certificateP12: seed.issuerProfile.certificateP12,
          certificatePassword: seed.issuerProfile.certificatePassword,
          active: seed.issuerProfile.active,
        })
        .where(eq(issuerProfiles.id, existingProfile.id));
    } else {
      await transaction
        .insert(issuerProfiles)
        .values(seed.issuerProfile)
        .onConflictDoUpdate({
          target: issuerProfiles.id,
          set: {
            accountId: seed.issuerProfile.accountId,
            identification: seed.issuerProfile.identification,
            tradeName: seed.issuerProfile.tradeName,
            certificateP12: seed.issuerProfile.certificateP12,
            certificatePassword: seed.issuerProfile.certificatePassword,
            active: seed.issuerProfile.active,
          },
        });
    }

    // Unique per (issuer, environment) — same adoption rule, and the issuer id
    // is whichever profile row actually exists.
    const [existingCredential] = await transaction
      .select({ id: issuerEnvironmentCredentials.id })
      .from(issuerEnvironmentCredentials)
      .where(
        and(
          eq(issuerEnvironmentCredentials.issuerId, issuerProfileId),
          eq(
            issuerEnvironmentCredentials.environment,
            seed.issuerEnvironmentCredential.environment,
          ),
        ),
      )
      .limit(1);

    if (existingCredential) {
      await transaction
        .update(issuerEnvironmentCredentials)
        .set({
          haciendaUsername:
            seed.issuerEnvironmentCredential.haciendaUsername,
          haciendaPassword:
            seed.issuerEnvironmentCredential.haciendaPassword,
        })
        .where(eq(issuerEnvironmentCredentials.id, existingCredential.id));
    } else {
      await transaction
        .insert(issuerEnvironmentCredentials)
        .values({ ...seed.issuerEnvironmentCredential, issuerId: issuerProfileId })
        .onConflictDoUpdate({
          target: issuerEnvironmentCredentials.id,
          set: {
            issuerId: issuerProfileId,
            environment: seed.issuerEnvironmentCredential.environment,
            haciendaUsername:
              seed.issuerEnvironmentCredential.haciendaUsername,
            haciendaPassword:
              seed.issuerEnvironmentCredential.haciendaPassword,
          },
        });
    }
  });
}

async function runDevelopmentSeed(): Promise<void> {
  const seed = await createDevelopmentSeed(process.env);
  const database = createDatabase(seed.databaseUrl);

  try {
    await seedDevelopmentDatabase(database.db, seed);
    console.info("Development seed applied", {
      accountId: seed.account.id,
      projectId: seed.project.id,
      issuerId: seed.issuerProfile.id,
    });
  } finally {
    await database.close();
  }
}

if (import.meta.main) {
  await runDevelopmentSeed();
}
