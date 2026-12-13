import { describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { hashApiKey } from "../middleware/auth";
import { createDatabase, createDataStore } from "./client";
import { accounts, apiKeys, issuerProfiles, projects } from "./schema";

const accountId = "ffffffff-ffff-4fff-8fff-fffffffffff1";
const otherAccountId = "ffffffff-ffff-4fff-8fff-fffffffffff2";

const projectId = "11111111-2222-4333-8444-555555555551";
const otherProjectId = "11111111-2222-4333-8444-555555555552";

const apiKeyId = "22222222-3333-4444-8555-666666666661";

const issuerId = "33333333-4444-4555-8666-777777777771";

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true"
    ? describe
    : describe.skip;

describeDatabase(
  "data store database integration (requires existing migrations to be applied)",
  () => {
    test("excludes revoked API keys and enforces account-scoped issuer lookups", async () => {
      const databaseUrl = process.env.DATABASE_URL;

      if (!databaseUrl) {
        throw new Error(
          "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
        );
      }

      const database = createDatabase(databaseUrl);
      const store = createDataStore(database.db);

      const cleanup = async () => {
        await database.db
          .delete(apiKeys)
          .where(inArray(apiKeys.id, [apiKeyId]));
        await database.db
          .delete(issuerProfiles)
          .where(inArray(issuerProfiles.id, [issuerId]));
        await database.db
          .delete(projects)
          .where(inArray(projects.id, [projectId, otherProjectId]));
        await database.db
          .delete(accounts)
          .where(inArray(accounts.id, [accountId, otherAccountId]));
      };

      try {
        await cleanup();

        await database.db.insert(accounts).values([
          { id: accountId, name: "Client Integration Account" },
          { id: otherAccountId, name: "Other Account" },
        ]);
        await database.db.insert(projects).values([
          {
            id: projectId,
            accountId,
            name: "Client Integration Project",
            webhookUrl: "https://example.invalid/webhook",
            environment: "sandbox",
            rateLimit: 100,
          },
          {
            id: otherProjectId,
            accountId: otherAccountId,
            name: "Other Project",
            webhookUrl: "https://example.invalid/webhook",
            environment: "sandbox",
            rateLimit: 100,
          },
        ]);
        await database.db.insert(issuerProfiles).values({
          id: issuerId,
          accountId,
          identification: "3101999999",
          tradeName: "Client Integration Issuer",
          certificateP12: new TextEncoder().encode("not-a-real-cert"),
          certificatePassword: "not-a-real-password",
          active: true,
        });

        const keyHash = await hashApiKey("client-integration-test-key");
        await database.db.insert(apiKeys).values({
          id: apiKeyId,
          projectId,
          keyHash,
        });

        // 1. An active API key resolves to its owning project.
        const found = await store.findProjectByApiKeyHash(keyHash);
        expect(found).toMatchObject({ id: projectId });

        // 1b. Recording use stamps last_used_at, and a second recording
        // inside the interval leaves the first stamp alone -- the conditional
        // write is what keeps several machines to one write per interval.
        const lastUsed = async () =>
          (
            await database.db
              .select({ lastUsedAt: apiKeys.lastUsedAt })
              .from(apiKeys)
              .where(eq(apiKeys.id, apiKeyId))
          )[0]!.lastUsedAt;
        expect(await lastUsed()).toBeNull();

        const first = new Date("2026-10-01T12:00:00.000Z");
        await store.touchApiKeyUse(
          keyHash,
          first,
          new Date(first.getTime() - 300_000),
        );
        expect((await lastUsed())?.toISOString()).toBe(first.toISOString());

        const soon = new Date(first.getTime() + 60_000);
        await store.touchApiKeyUse(
          keyHash,
          soon,
          new Date(soon.getTime() - 300_000),
        );
        expect((await lastUsed())?.toISOString()).toBe(first.toISOString());

        const later = new Date(first.getTime() + 301_000);
        await store.touchApiKeyUse(
          keyHash,
          later,
          new Date(later.getTime() - 300_000),
        );
        expect((await lastUsed())?.toISOString()).toBe(later.toISOString());

        // 2. Revoking the key excludes it from lookup, proving api_keys are
        // separately revocable entities rather than a single always-valid hash.
        await database.db
          .update(apiKeys)
          .set({ revokedAt: new Date() })
          .where(eq(apiKeys.id, apiKeyId));

        expect(await store.findProjectByApiKeyHash(keyHash)).toBeNull();

        // 3. The issuer is active and belongs to the requesting project's account.
        expect(await store.findIssuerTaxProfile(projectId, issuerId)).not.toBeNull();

        // 4. A project belonging to a different account cannot see the issuer,
        // proving the account-scoped join replaced the old direct project FK.
        expect(
          await store.findIssuerTaxProfile(otherProjectId, issuerId),
        ).toBeNull();

        // 5. An inactive issuer is excluded even for its own account's project.
        await database.db
          .update(issuerProfiles)
          .set({ active: false })
          .where(eq(issuerProfiles.id, issuerId));

        expect(await store.findIssuerTaxProfile(projectId, issuerId)).toBeNull();
      } finally {
        await cleanup();
        await database.close();
      }
    });
  },
);
