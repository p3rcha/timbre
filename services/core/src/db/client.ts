import { and, eq, isNull, lt, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { IssuerTaxProfile } from "../fiscal/v4.4/tax/types";
import type { AuthenticatedProject } from "../middleware/auth";
import { apiKeys, issuerProfiles, projects } from "./schema";
import * as schema from "./schema";

export function createDatabase(
  databaseUrl: string,
  options?: { max?: number },
) {
  /*
   * `DATABASE_URL` may point at a transaction-mode pooler (PgBouncer and
   * similar), which hands
   * out a different physical backend connection per transaction. This
   * client's own connection pool (`max: 10` by default -- overridable, e.g.
   * the RLS-phase-2 shadow connection in `server.ts` uses a much smaller one
   * so shadow-mode verification traffic cannot meaningfully compete with
   * real requests for pooler backends) sits on top of that -- and the
   * `postgres` driver auto-prepares parameterized queries by name unless
   * told not to, caching "this query text is already prepared" per logical
   * connection. Under transaction pooling that cache lies: the backend a
   * later query lands on may never have seen the PREPARE at all, and
   * Postgres refuses it with `26000 prepared statement "..." does not
   * exist`. `prepare: false` makes every query a plain (unnamed) statement,
   * which is what transaction-mode pooling requires.
   */
  const sqlClient = postgres(databaseUrl, {
    max: options?.max ?? 10,
    prepare: false,
  });

  return {
    db: drizzle(sqlClient, { schema }),
    close: () => sqlClient.end(),
  };
}

export type CoreDatabase = ReturnType<typeof createDatabase>["db"];

export async function resolveAccountIdForProject(
  db: CoreDatabase,
  projectId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  return row?.accountId ?? null;
}

export function createDataStore(db: CoreDatabase) {
  return {
    resolveAccountIdForProject: (projectId: string) =>
      resolveAccountIdForProject(db, projectId),

    /**
     * The issuer's tax regime, scoped to the project that is asking (the quote
     * endpoint). Scoped to the asking project, so one
     * project cannot learn how another project's issuer is taxed by guessing
     * an id; `null` covers "not this project's" and "inactive" alike.
     */
    async findIssuerTaxProfile(
      projectId: string,
      issuerId: string,
    ): Promise<IssuerTaxProfile | null> {
      const [row] = await db
        .select({ regime: issuerProfiles.taxRegime })
        .from(issuerProfiles)
        .innerJoin(projects, eq(issuerProfiles.accountId, projects.accountId))
        .where(
          and(
            eq(issuerProfiles.id, issuerId),
            eq(projects.id, projectId),
            eq(issuerProfiles.active, true),
          ),
        )
        .limit(1);

      return row ?? null;
    },

    async findProjectByApiKeyHash(
      hash: string,
    ): Promise<AuthenticatedProject | null> {
      const [row] = await db
        .select({
          id: projects.id,
          name: projects.name,
          rateLimit: projects.rateLimit,
          environment: projects.environment,
        })
        .from(projects)
        .innerJoin(apiKeys, eq(apiKeys.projectId, projects.id))
        .where(and(eq(apiKeys.keyHash, hash), isNull(apiKeys.revokedAt)))
        .limit(1);

      return row ?? null;
    },

    /**
     * Stamp a key's `last_used_at`, but only when it is null or older than
     * `staleBefore`, so machines recording the same key within one interval
     * write it once. See `middleware/api-key-usage.ts`.
     */
    async touchApiKeyUse(
      hash: string,
      at: Date,
      staleBefore: Date,
    ): Promise<void> {
      await db
        .update(apiKeys)
        .set({ lastUsedAt: at })
        .where(
          and(
            eq(apiKeys.keyHash, hash),
            or(isNull(apiKeys.lastUsedAt), lt(apiKeys.lastUsedAt, staleBefore)),
          ),
        );
    },
  };
}
