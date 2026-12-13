import { describe, expect, test } from "bun:test";
import { count, eq, inArray } from "drizzle-orm";
import { createDatabase } from "./client";
import { rejectionOf } from "../testing/expect-rejection";
import {
  createDevelopmentSeed,
  type DevelopmentSeed,
  seedDevelopmentDatabase,
} from "./seed";
import {
  accounts,
  apiKeys,
  issuerEnvironmentCredentials,
  issuerProfiles,
  projects,
} from "./schema";

const accountId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const conflictingAccountId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc2";
const rollbackAccountId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc3";
const missingAccountId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc4";

const projectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const conflictingProjectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const rollbackProjectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";

const apiKeyId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
const conflictingApiKeyId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd2";
const rollbackApiKeyId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd3";
const legacyApiKeyId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd4";
const legacyIssuerId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4";
const legacyCredentialId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee4";

const issuerId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const conflictingIssuerId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const rollbackIssuerId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3";

const credentialId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
const conflictingCredentialId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2";
const rollbackCredentialId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3";

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true"
    ? describe
    : describe.skip;

describeDatabase(
  "development seed database integration (requires existing migrations to be applied)",
  () => {
    test("upserts atomically and reports API key ownership conflicts", async () => {
      const databaseUrl = process.env.DATABASE_URL;

      if (!databaseUrl) {
        throw new Error(
          "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
        );
      }

      const database = createDatabase(databaseUrl);

      const cleanup = async () => {
        await database.db
          .delete(issuerEnvironmentCredentials)
          .where(
            inArray(issuerEnvironmentCredentials.id, [
              credentialId,
              conflictingCredentialId,
              rollbackCredentialId,
              legacyCredentialId,
            ]),
          );
        await database.db
          .delete(apiKeys)
          .where(
            inArray(apiKeys.id, [
              apiKeyId,
              conflictingApiKeyId,
              rollbackApiKeyId,
              legacyApiKeyId,
            ]),
          );
        await database.db
          .delete(issuerProfiles)
          .where(
            inArray(issuerProfiles.id, [
              issuerId,
              conflictingIssuerId,
              legacyIssuerId,
            ]),
          );
        await database.db
          .delete(projects)
          .where(
            inArray(projects.id, [
              projectId,
              conflictingProjectId,
              rollbackProjectId,
            ]),
          );
        await database.db
          .delete(accounts)
          .where(
            inArray(accounts.id, [
              accountId,
              conflictingAccountId,
              rollbackAccountId,
            ]),
          );
      };

      const environment = {
        DATABASE_URL: databaseUrl,
        TIMBRE_MASTER_KEY: Buffer.alloc(32, 3).toString("base64"),
        LOCAL_DEVELOPMENT_SEED_ENABLED: "true",
        LOCAL_DEVELOPMENT_API_KEY: "integration-development-key-001",
        LOCAL_ACCOUNT_ID: accountId,
        LOCAL_PROJECT_ID: projectId,
        LOCAL_API_KEY_ID: apiKeyId,
        LOCAL_ISSUER_ID: issuerId,
        LOCAL_ISSUER_ENVIRONMENT_CREDENTIAL_ID: credentialId,
      };

      try {
        await cleanup();

        const seed = await createDevelopmentSeed(environment);
        await seedDevelopmentDatabase(database.db, seed);

        expect(
          await database.db
            .select({ id: projects.id })
            .from(projects)
            .where(eq(projects.id, projectId)),
        ).toEqual([{ id: projectId }]);
        expect(
          await database.db
            .select({ id: issuerProfiles.id })
            .from(issuerProfiles)
            .where(eq(issuerProfiles.id, issuerId)),
        ).toEqual([{ id: issuerId }]);

        const updatedSeed: DevelopmentSeed = {
          ...seed,
          project: { ...seed.project, name: "Updated Integration Project" },
          issuerProfile: {
            ...seed.issuerProfile,
            tradeName: "Updated Integration Issuer",
          },
        };
        await seedDevelopmentDatabase(database.db, updatedSeed);

        expect(
          await database.db
            .select({ name: projects.name })
            .from(projects)
            .where(eq(projects.id, projectId)),
        ).toEqual([{ name: "Updated Integration Project" }]);
        expect(
          await database.db
            .select({ tradeName: issuerProfiles.tradeName })
            .from(issuerProfiles)
            .where(eq(issuerProfiles.id, issuerId)),
        ).toEqual([{ tradeName: "Updated Integration Issuer" }]);

        const [projectCount] = await database.db
          .select({ value: count() })
          .from(projects)
          .where(eq(projects.id, projectId));
        const [issuerCount] = await database.db
          .select({ value: count() })
          .from(issuerProfiles)
          .where(eq(issuerProfiles.id, issuerId));
        expect(projectCount?.value).toBe(1);
        expect(issuerCount?.value).toBe(1);

        const rollbackBaseSeed = await createDevelopmentSeed({
          ...environment,
          LOCAL_DEVELOPMENT_API_KEY: "integration-rollback-key-002",
          LOCAL_ACCOUNT_ID: rollbackAccountId,
          LOCAL_PROJECT_ID: rollbackProjectId,
          LOCAL_API_KEY_ID: rollbackApiKeyId,
          LOCAL_ISSUER_ID: rollbackIssuerId,
          LOCAL_ISSUER_ENVIRONMENT_CREDENTIAL_ID: rollbackCredentialId,
        });
        const rollbackSeed: DevelopmentSeed = {
          ...rollbackBaseSeed,
          issuerProfile: {
            ...rollbackBaseSeed.issuerProfile,
            accountId: missingAccountId,
          },
        };
        // `rejectionOf` rather than `.rejects.toThrow()`: the seed fails on
        // a real foreign-key violation, and that matcher never settles
        // against a `PostgresError`. See `testing/expect-rejection.ts`.
        expect(
          await rejectionOf(seedDevelopmentDatabase(database.db, rollbackSeed)),
        ).toBeInstanceOf(Error);
        expect(
          await database.db
            .select({ id: projects.id })
            .from(projects)
            .where(eq(projects.id, rollbackProjectId)),
        ).toEqual([]);

        const conflictingSeed: DevelopmentSeed = {
          ...seed,
          account: { ...seed.account, id: conflictingAccountId },
          project: {
            ...seed.project,
            id: conflictingProjectId,
            accountId: conflictingAccountId,
          },
          apiKey: { ...seed.apiKey, id: conflictingApiKeyId, projectId: conflictingProjectId },
          issuerProfile: {
            ...seed.issuerProfile,
            id: conflictingIssuerId,
            accountId: conflictingAccountId,
          },
          issuerEnvironmentCredential: {
            ...seed.issuerEnvironmentCredential,
            id: conflictingCredentialId,
            issuerId: conflictingIssuerId,
          },
        };
        // Unlike the rollback above, this one never reaches the database's
        // own constraints: the seed's guard sees the key already belongs to
        // another project and throws a plain `Error` before the first insert.
        // `rejectionOf` here is only the file's uniform way of holding a
        // rejection, not the driver workaround it is for the rollback.
        expect(
          await rejectionOf(
            seedDevelopmentDatabase(database.db, conflictingSeed),
          ),
        ).toMatchObject({
          message:
            "Development seed API key is already assigned to a different project",
        });

        // A database seeded before the LOCAL_*_ID variables were pinned holds
        // these rows under different ids. Every one of these tables carries a
        // SECOND unique constraint besides its primary key, so an id-targeted
        // upsert would insert a duplicate and collide on that other index --
        // which is exactly how `docker compose up` fails on an older database.
        // Re-seeding must adopt the existing rows instead.
        await database.db
          .update(apiKeys)
          .set({ id: legacyApiKeyId })
          .where(eq(apiKeys.id, apiKeyId));
        // The credential's foreign key pins the profile id, so it is removed
        // and re-created around the profile's own re-identification.
        await database.db
          .delete(issuerEnvironmentCredentials)
          .where(eq(issuerEnvironmentCredentials.id, credentialId));
        await database.db
          .update(issuerProfiles)
          .set({ id: legacyIssuerId })
          .where(eq(issuerProfiles.id, issuerId));
        await database.db.insert(issuerEnvironmentCredentials).values({
          ...seed.issuerEnvironmentCredential,
          id: legacyCredentialId,
          issuerId: legacyIssuerId,
        });

        await seedDevelopmentDatabase(database.db, seed);

        expect(
          await database.db
            .select({ id: apiKeys.id, projectId: apiKeys.projectId })
            .from(apiKeys)
            .where(eq(apiKeys.keyHash, seed.apiKey.keyHash)),
        ).toEqual([{ id: legacyApiKeyId, projectId: projectId }]);
        expect(
          await database.db
            .select({ id: issuerProfiles.id })
            .from(issuerProfiles)
            .where(eq(issuerProfiles.accountId, accountId)),
        ).toEqual([{ id: legacyIssuerId }]);
        expect(
          await database.db
            .select({
              id: issuerEnvironmentCredentials.id,
              issuerId: issuerEnvironmentCredentials.issuerId,
            })
            .from(issuerEnvironmentCredentials)
            .where(eq(issuerEnvironmentCredentials.issuerId, legacyIssuerId)),
        ).toEqual([{ id: legacyCredentialId, issuerId: legacyIssuerId }]);

        // And a second re-seed is still a clean no-op.
        await seedDevelopmentDatabase(database.db, seed);
      } finally {
        await cleanup();
        await database.close();
      }
    });
  },
);
