import { and, asc, eq, isNull } from "drizzle-orm";

import type { CoreDatabase } from "./client";
import { accounts, apiKeys, projects } from "./schema";
import type {
  AccountRecord,
  ApiKeyRecord,
  ControlPlaneRepository,
  ProjectRecord,
} from "../control/service";

/**
 * Postgres for the control plane's provisioning (`control/service.ts`).
 *
 * Thin on purpose: every rule about what may be created lives in the service,
 * where it is testable without a database. This file's only judgement call is
 * the revocation one, and it is made in SQL because it has to be atomic.
 */
const accountSelection = {
  id: accounts.id,
  name: accounts.name,
  maxIssuers: accounts.maxIssuers,
  monthlyDocumentLimit: accounts.monthlyDocumentLimit,
  representationEnabled: accounts.representationEnabled,
  createdAt: accounts.createdAt,
};

export function createControlStore(db: CoreDatabase): ControlPlaneRepository {
  return {
    async insertAccount(input): Promise<AccountRecord> {
      const [row] = await db
        .insert(accounts)
        .values({ name: input.name, maxIssuers: input.maxIssuers })
        .returning(accountSelection);
      return row!;
    },

    async updateAccountAllowance(id, maxIssuers): Promise<AccountRecord | null> {
      const [row] = await db
        .update(accounts)
        .set({ maxIssuers })
        .where(eq(accounts.id, id))
        .returning(accountSelection);
      return row ?? null;
    },

    async updateAccountDocumentAllowance(
      id,
      monthlyDocumentLimit,
    ): Promise<AccountRecord | null> {
      const [row] = await db
        .update(accounts)
        .set({ monthlyDocumentLimit })
        .where(eq(accounts.id, id))
        .returning(accountSelection);
      return row ?? null;
    },

    async updateAccountFeatures(id, features): Promise<AccountRecord | null> {
      const [row] = await db
        .update(accounts)
        .set({ representationEnabled: features.representationEnabled })
        .where(eq(accounts.id, id))
        .returning(accountSelection);
      return row ?? null;
    },

    async findAccount(id): Promise<AccountRecord | null> {
      const [row] = await db
        .select(accountSelection)
        .from(accounts)
        .where(eq(accounts.id, id));
      return row ?? null;
    },

    async listAccounts(): Promise<AccountRecord[]> {
      return db
        .select(accountSelection)
        .from(accounts)
        .orderBy(asc(accounts.createdAt));
    },

    async insertProject(input): Promise<ProjectRecord> {
      const [row] = await db
        .insert(projects)
        .values({
          accountId: input.accountId,
          name: input.name,
          environment: input.environment,
          webhookUrl: input.webhookUrl,
          rateLimit: input.rateLimit,
        })
        .returning({
          id: projects.id,
          accountId: projects.accountId,
          name: projects.name,
          environment: projects.environment,
          webhookUrl: projects.webhookUrl,
          rateLimit: projects.rateLimit,
        });
      return row!;
    },

    async findProject(id): Promise<ProjectRecord | null> {
      const [row] = await db
        .select({
          id: projects.id,
          accountId: projects.accountId,
          name: projects.name,
          environment: projects.environment,
          webhookUrl: projects.webhookUrl,
          rateLimit: projects.rateLimit,
        })
        .from(projects)
        .where(eq(projects.id, id));
      return row ?? null;
    },

    async listProjects(accountId): Promise<ProjectRecord[]> {
      return db
        .select({
          id: projects.id,
          accountId: projects.accountId,
          name: projects.name,
          environment: projects.environment,
          webhookUrl: projects.webhookUrl,
          rateLimit: projects.rateLimit,
        })
        .from(projects)
        .where(eq(projects.accountId, accountId))
        .orderBy(asc(projects.name));
    },

    async insertApiKey(input): Promise<ApiKeyRecord> {
      const [row] = await db
        .insert(apiKeys)
        .values({ projectId: input.projectId, keyHash: input.keyHash })
        .returning({
          id: apiKeys.id,
          projectId: apiKeys.projectId,
          createdAt: apiKeys.createdAt,
          revokedAt: apiKeys.revokedAt,
          lastUsedAt: apiKeys.lastUsedAt,
        });
      return row!;
    },

    async listApiKeys(projectId): Promise<ApiKeyRecord[]> {
      return db
        .select({
          id: apiKeys.id,
          projectId: apiKeys.projectId,
          createdAt: apiKeys.createdAt,
          revokedAt: apiKeys.revokedAt,
          lastUsedAt: apiKeys.lastUsedAt,
        })
        .from(apiKeys)
        .where(eq(apiKeys.projectId, projectId))
        .orderBy(asc(apiKeys.createdAt));
    },

    async revokeApiKey(id, at): Promise<ApiKeyRecord | null> {
      // `WHERE revoked_at IS NULL` rather than a read-then-write: the moment a
      // credential stopped being valid is an audit fact, and two concurrent
      // revocations must not race to overwrite it. An already-revoked key
      // updates nothing, and the row is then read back as it stands.
      const [updated] = await db
        .update(apiKeys)
        .set({ revokedAt: at })
        .where(and(eq(apiKeys.id, id), isNull(apiKeys.revokedAt)))
        .returning({
          id: apiKeys.id,
          projectId: apiKeys.projectId,
          createdAt: apiKeys.createdAt,
          revokedAt: apiKeys.revokedAt,
          lastUsedAt: apiKeys.lastUsedAt,
        });
      if (updated !== undefined) return updated;

      const [existing] = await db
        .select({
          id: apiKeys.id,
          projectId: apiKeys.projectId,
          createdAt: apiKeys.createdAt,
          revokedAt: apiKeys.revokedAt,
          lastUsedAt: apiKeys.lastUsedAt,
        })
        .from(apiKeys)
        .where(eq(apiKeys.id, id));
      return existing ?? null;
    },
  };
}
