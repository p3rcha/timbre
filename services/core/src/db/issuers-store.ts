import { and, asc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { IssuerRepository, StoredBranding } from "../issuers/service";
import type { TaxRegime } from "../fiscal/v4.4/tax/types";
import type { CoreDatabase } from "./client";
import {
  accounts,
  branches,
  sequences,
  issuerActivities,
  issuerBranding,
  issuerEnvironmentCredentials,
  issuerProfiles,
  terminals,
} from "./schema";

// `certificate_password` and `hacienda_password` are `text` columns (see
// `db/schema.ts`), while `IssuerRepository` treats every encrypted secret as
// opaque `Uint8Array` envelope bytes (see `lib/crypto.ts`). Base64 is the
// boundary encoding between the two.
function encodeSecretColumn(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function decodeSecretColumn(text: string): Uint8Array {
  return Uint8Array.from(Buffer.from(text, "base64"));
}

/** Sequences are provisioned for both environments; a project is pinned to one. */
const SEQUENCE_ENVIRONMENTS = ["sandbox", "production"] as const;
/** Every type the numbering scheme knows, even those without a generator yet. */
const SEQUENCE_DOCUMENT_TYPES = ["FE", "TE", "NC", "ND"] as const;

const issuerProfileSelection = {
  id: issuerProfiles.id,
  accountId: issuerProfiles.accountId,
  identification: issuerProfiles.identification,
  tradeName: issuerProfiles.tradeName,
  taxRegime: issuerProfiles.taxRegime,
  taxRegimeUpdatedAt: issuerProfiles.taxRegimeUpdatedAt,
  certificateP12: issuerProfiles.certificateP12,
  certificatePassword: issuerProfiles.certificatePassword,
  certificateNotBefore: issuerProfiles.certificateNotBefore,
  certificateNotAfter: issuerProfiles.certificateNotAfter,
  certificateFingerprint: issuerProfiles.certificateFingerprint,
  active: issuerProfiles.active,
};

interface IssuerProfileRow {
  id: string;
  accountId: string;
  identification: string;
  tradeName: string;
  taxRegime: TaxRegime;
  taxRegimeUpdatedAt: Date;
  certificateP12: Uint8Array;
  certificatePassword: string;
  certificateNotBefore: Date | null;
  certificateNotAfter: Date | null;
  certificateFingerprint: string | null;
  active: boolean;
}

function fromIssuerProfileRow(row: IssuerProfileRow) {
  return {
    ...row,
    certificatePassword: decodeSecretColumn(row.certificatePassword),
  };
}

const activitySelection = {
  id: issuerActivities.id,
  code: issuerActivities.code,
  name: issuerActivities.name,
  isDefault: issuerActivities.isDefault,
};

const branchSelection = {
  id: branches.id,
  code: branches.code,
  name: branches.name,
  active: branches.active,
};

const terminalSelection = {
  id: terminals.id,
  code: terminals.code,
  name: terminals.name,
  active: terminals.active,
};

// Deliberately omits `logo` -- see `IssuerRepository.getBranding`'s docstring
// in `issuers/service.ts`. Nothing above this store ever reads a logo back.
const brandingSelection = {
  logoContentType: issuerBranding.logoContentType,
  logoSha256: issuerBranding.logoSha256,
  accentColor: issuerBranding.accentColor,
  contactPhone: issuerBranding.contactPhone,
  contactEmail: issuerBranding.contactEmail,
  contactWebsite: issuerBranding.contactWebsite,
  headerStyle: issuerBranding.headerStyle,
  logoPosition: issuerBranding.logoPosition,
  footerNote: issuerBranding.footerNote,
  paymentInstructions: issuerBranding.paymentInstructions,
  showLineCodes: issuerBranding.showLineCodes,
  qrEnabled: issuerBranding.qrEnabled,
  updatedAt: issuerBranding.updatedAt,
};

function fromBrandingRow(row: {
  logoContentType: string | null;
  logoSha256: string | null;
  accentColor: string | null;
  contactPhone: string | null;
  contactEmail: string | null;
  contactWebsite: string | null;
  headerStyle: string | null;
  logoPosition: string | null;
  footerNote: string | null;
  paymentInstructions: string | null;
  showLineCodes: boolean;
  qrEnabled: boolean;
  updatedAt: Date;
}): StoredBranding {
  return { ...row, updatedAt: row.updatedAt.toISOString() };
}

/** Drizzle-backed implementation of `IssuerRepository` (see `issuers/service.ts`). */
export function createIssuersStore(db: CoreDatabase): IssuerRepository {
  return {
    async insertIssuerProfile(row) {
      const [inserted] = await db
        .insert(issuerProfiles)
        .values({
          ...row,
          certificatePassword: encodeSecretColumn(row.certificatePassword),
        })
        .returning(issuerProfileSelection);

      if (!inserted) {
        throw new Error("Issuer profile insert returned no row");
      }
      return fromIssuerProfileRow(inserted);
    },

    /**
     * Inserts only while the account is still under its issuer allowance.
     *
     * The service checks the allowance first, for a cheap and legible refusal
     * before any certificate is parsed. This is the same rule again, made true
     * under concurrency: that check is read-then-write, so two onboardings can
     * both see room and both insert.
     *
     * The account row is taken with `SELECT ... FOR UPDATE` -- the same
     * technique `fiscal/numbering.ts` uses for a consecutive -- so concurrent
     * onboardings for one account serialise on it. Raw SQL would also have
     * worked and was tried; it returned the timestamp columns as strings
     * because it bypasses the driver's type mapping, which is exactly the kind
     * of quiet difference a row lock avoids.
     *
     * Null means the account is at its allowance, or does not exist.
     */
    async insertIssuerProfileWithinAllowance(row) {
      return db.transaction(async (tx) => {
        const [account] = await tx
          .select({ maxIssuers: accounts.maxIssuers })
          .from(accounts)
          .where(eq(accounts.id, row.accountId))
          .for("update");
        if (!account) return null;

        // ACTIVE profiles only, matching the service's own optimistic check.
        // Deactivating a taxpayer frees the slot it occupied -- rows are
        // never deleted (fiscal documents reference them), so counting every
        // row would mean a vendor's cap ratcheted upward for clients they no
        // longer serve.
        const [held] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(issuerProfiles)
          .where(
            and(
              eq(issuerProfiles.accountId, row.accountId),
              eq(issuerProfiles.active, true),
            ),
          );
        if ((held?.count ?? 0) >= account.maxIssuers) return null;

        const [inserted] = await tx
          .insert(issuerProfiles)
          .values({
            ...row,
            certificatePassword: encodeSecretColumn(row.certificatePassword),
          })
          .returning(issuerProfileSelection);

        if (!inserted) {
          throw new Error("Issuer profile insert returned no row");
        }
        return fromIssuerProfileRow(inserted);
      });
    },

    async findIssuerProfileByAccountId(accountId) {
      const [row] = await db
        .select(issuerProfileSelection)
        .from(issuerProfiles)
        .where(eq(issuerProfiles.accountId, accountId))
        .limit(1);

      return row ? fromIssuerProfileRow(row) : null;
    },

    /**
     * Every issuer this account holds, oldest first.
     *
     * Ordered so that "the account's issuer" means the same row on every call
     * for a single-issuer account -- an unordered LIMIT 1 is a coin flip the
     * moment an account holds two, and the row it picks decides which taxpayer
     * signs.
     */
    async listIssuerProfilesByAccountId(accountId) {
      const rows = await db
        .select(issuerProfileSelection)
        .from(issuerProfiles)
        .where(eq(issuerProfiles.accountId, accountId))
        .orderBy(asc(issuerProfiles.id));

      return rows.map(fromIssuerProfileRow);
    },

    /**
     * A single UPDATE, and deliberately nothing else.
     *
     * No cascade, no cleanup, no `DELETE FROM sequences`: the numbering rows
     * keyed on `(issuer, environment, branch, terminal, docType)` must survive
     * a deactivation untouched, so that reactivating the taxpayer resumes its
     * consecutives where they stopped. Gapless numbering is a legal
     * requirement, and a restart at 1 would be a fiscal defect rather than an
     * inconvenience.
     *
     * Scoped by account, like every other write here: an id alone must never
     * be enough to silence another tenant's taxpayer.
     */
    async deactivateIssuerProfile(accountId, issuerId) {
      const [row] = await db
        .update(issuerProfiles)
        .set({ active: false })
        .where(
          and(
            eq(issuerProfiles.accountId, accountId),
            eq(issuerProfiles.id, issuerId),
          ),
        )
        .returning(issuerProfileSelection);

      return row ? fromIssuerProfileRow(row) : null;
    },

    /**
     * Reactivates only while the account is still under its allowance,
     * counting ACTIVE profiles.
     *
     * The same rule, the same lock and the same reason as
     * `insertIssuerProfileWithinAllowance`: the account row is taken with
     * `SELECT ... FOR UPDATE`, so a reactivation and a concurrent onboarding
     * serialise on it instead of both seeing the slot the vendor just freed.
     * Without that, a vendor at their cap could deactivate A to onboard B and
     * then reactivate A, ending up holding both.
     *
     * Null has THREE causes and the caller cannot tell them apart: no such
     * account, no such issuer under it, or the allowance refusing. Only the
     * third is reachable from `IssuerService.setIssuerActive`, which resolves
     * both rows before calling this and turns a null into
     * `issuer_limit_reached` on that basis -- see the comment there. Mirrors
     * `insertIssuerProfileWithinAllowance`, whose null is overloaded the same
     * way and for the same reason: the alternative is a discriminated return
     * whose extra states no caller can act on differently.
     *
     * An issuer that is already active is returned unchanged -- it already
     * occupies the slot, so it is never counted against itself.
     */
    async activateIssuerProfileWithinAllowance(accountId, issuerId) {
      return db.transaction(async (tx) => {
        const [account] = await tx
          .select({ maxIssuers: accounts.maxIssuers })
          .from(accounts)
          .where(eq(accounts.id, accountId))
          .for("update");
        // Cause 1 of null: no account row. Unreachable through the service,
        // which reads the allowance off this same row first.
        if (!account) return null;

        const [existing] = await tx
          .select(issuerProfileSelection)
          .from(issuerProfiles)
          .where(
            and(
              eq(issuerProfiles.accountId, accountId),
              eq(issuerProfiles.id, issuerId),
            ),
          )
          .limit(1);
        // Cause 2: no such issuer under this account -- either it does not
        // exist or it belongs to another tenant, which this scoped read
        // deliberately cannot distinguish. Unreachable through the service,
        // which resolves the issuer before calling.
        if (!existing) return null;
        if (existing.active) return fromIssuerProfileRow(existing);

        const [held] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(issuerProfiles)
          .where(
            and(
              eq(issuerProfiles.accountId, accountId),
              eq(issuerProfiles.active, true),
            ),
          );
        // Cause 3, and the only one a caller can act on: the allowance
        // refuses. This is the race the account-row lock above exists for --
        // the service's own read saw room, and a concurrent onboarding took it.
        if ((held?.count ?? 0) >= account.maxIssuers) return null;

        const [updated] = await tx
          .update(issuerProfiles)
          .set({ active: true })
          .where(eq(issuerProfiles.id, issuerId))
          .returning(issuerProfileSelection);

        return updated ? fromIssuerProfileRow(updated) : null;
      });
    },

    /** Scoped by account: an id alone must never be enough to reach a profile. */
    async findIssuerProfileForAccount(accountId, issuerId) {
      const [row] = await db
        .select(issuerProfileSelection)
        .from(issuerProfiles)
        .where(
          and(
            eq(issuerProfiles.accountId, accountId),
            eq(issuerProfiles.id, issuerId),
          ),
        )
        .limit(1);

      return row ? fromIssuerProfileRow(row) : null;
    },

    /** How many issuers this account may hold; null when the account is gone. */
    async findAccountIssuerAllowance(accountId) {
      const [row] = await db
        .select({ maxIssuers: accounts.maxIssuers })
        .from(accounts)
        .where(eq(accounts.id, accountId))
        .limit(1);

      return row?.maxIssuers ?? null;
    },

    async findIssuerProfileById(issuerId) {
      const [row] = await db
        .select(issuerProfileSelection)
        .from(issuerProfiles)
        .where(eq(issuerProfiles.id, issuerId))
        .limit(1);

      return row ? fromIssuerProfileRow(row) : null;
    },

    async updateIssuerCertificate(issuerId, values) {
      await db
        .update(issuerProfiles)
        .set({
          certificateP12: values.certificateP12,
          certificatePassword: encodeSecretColumn(values.certificatePassword),
          // Written in the same statement as the container they describe, so
          // no read can ever see a new certificate behind an old window.
          certificateNotBefore: values.certificateNotBefore,
          certificateNotAfter: values.certificateNotAfter,
          certificateFingerprint: values.certificateFingerprint,
        })
        .where(eq(issuerProfiles.id, issuerId));
    },

    async updateIssuerTaxRegime(issuerId, taxRegime) {
      const [row] = await db
        .update(issuerProfiles)
        .set({ taxRegime, taxRegimeUpdatedAt: new Date() })
        .where(eq(issuerProfiles.id, issuerId))
        .returning(issuerProfileSelection);
      return row ? fromIssuerProfileRow(row) : null;
    },

    async findActivityByCode(issuerId, code) {
      const [row] = await db
        .select({ id: issuerActivities.id })
        .from(issuerActivities)
        .where(
          and(
            eq(issuerActivities.issuerId, issuerId),
            eq(issuerActivities.code, code),
          ),
        )
        .limit(1);

      return Boolean(row);
    },

    async insertActivity(issuerId, activity) {
      const [inserted] = await db
        .insert(issuerActivities)
        .values({ issuerId, ...activity })
        .returning(activitySelection);

      if (!inserted) {
        throw new Error("Activity insert returned no row");
      }
      return inserted;
    },

    async listActivities(issuerId) {
      return db
        .select(activitySelection)
        .from(issuerActivities)
        .where(eq(issuerActivities.issuerId, issuerId));
    },

    async upsertEnvironmentCredential(issuerId, values) {
      const encodedPassword = encodeSecretColumn(values.haciendaPassword);
      const [row] = await db
        .insert(issuerEnvironmentCredentials)
        .values({
          issuerId,
          environment: values.environment,
          haciendaUsername: values.haciendaUsername,
          haciendaPassword: encodedPassword,
        })
        .onConflictDoUpdate({
          target: [
            issuerEnvironmentCredentials.issuerId,
            issuerEnvironmentCredentials.environment,
          ],
          set: {
            haciendaUsername: values.haciendaUsername,
            haciendaPassword: encodedPassword,
            // Replacing the credential retires the verdict with it. The
            // ciphertext is nonce-randomised, so this write cannot tell a
            // changed password from a re-saved one -- and keeping the old
            // verdict on the chance that nothing moved is the dangerous
            // guess: a save whose preflight then fails to reach Hacienda
            // would leave a green "accepted" describing a secret nobody has
            // ever verified. "Never checked" is the honest state for a
            // secret nothing has tested; the preflight writes a verdict
            // back immediately when Hacienda gives it one.
            verifiedAt: null,
            verificationError: null,
          },
        })
        .returning({
          id: issuerEnvironmentCredentials.id,
          environment: issuerEnvironmentCredentials.environment,
          haciendaUsername: issuerEnvironmentCredentials.haciendaUsername,
        });

      if (!row) {
        throw new Error("Environment credential upsert returned no row");
      }
      return row;
    },

    async findEnvironmentCredentialState(issuerId, environment) {
      const [row] = await db
        .select({
          haciendaUsername: issuerEnvironmentCredentials.haciendaUsername,
          verifiedAt: issuerEnvironmentCredentials.verifiedAt,
          verificationError: issuerEnvironmentCredentials.verificationError,
        })
        .from(issuerEnvironmentCredentials)
        .where(
          and(
            eq(issuerEnvironmentCredentials.issuerId, issuerId),
            eq(issuerEnvironmentCredentials.environment, environment),
          ),
        )
        .limit(1);

      return row ?? null;
    },

    /**
     * Verdicts are monotonic in `verified_at`: an observation older than the
     * one already stored is dropped rather than applied.
     *
     * Two writers reach this row and neither is ordered against the other.
     * The worker's token request is refused at T; the taxpayer repairs the
     * password at T+2s and the save's preflight writes `accepted`; the
     * worker's write lands at T+3s. A blind last-write-wins update would
     * restore `rejected` -- for a password that no longer exists -- and,
     * because only the save path ever writes an acceptance, the row would
     * stay red until the taxpayer saved again.
     */
    async recordCredentialVerification(issuerId, environment, verdict) {
      await db
        .update(issuerEnvironmentCredentials)
        .set({
          verifiedAt: verdict.verifiedAt,
          verificationError: verdict.error,
        })
        .where(
          and(
            eq(issuerEnvironmentCredentials.issuerId, issuerId),
            eq(issuerEnvironmentCredentials.environment, environment),
            or(
              isNull(issuerEnvironmentCredentials.verifiedAt),
              lt(issuerEnvironmentCredentials.verifiedAt, verdict.verifiedAt),
            ),
          ),
        );
    },

    /**
     * Withdraw a stored rejection, and only a stored rejection.
     *
     * `verification_error IS NOT NULL` makes this a no-op on every row that
     * is not currently accusing the taxpayer, which is what lets the fiscal
     * worker call it on its accepting path without turning a successful
     * filing into a write. The same `verified_at` guard as above keeps a
     * success observed before a fresher rejection from undoing it.
     *
     * Note what the caller is asserting: a token was obtained, not that the
     * stored password was re-presented and accepted. See
     * `withdrawStaleCredentialRejection` in `invoices/processor.ts`.
     */
    async clearCredentialRejection(issuerId, environment, verifiedAt) {
      await db
        .update(issuerEnvironmentCredentials)
        .set({ verifiedAt, verificationError: null })
        .where(
          and(
            eq(issuerEnvironmentCredentials.issuerId, issuerId),
            eq(issuerEnvironmentCredentials.environment, environment),
            isNotNull(issuerEnvironmentCredentials.verificationError),
            or(
              isNull(issuerEnvironmentCredentials.verifiedAt),
              lt(issuerEnvironmentCredentials.verifiedAt, verifiedAt),
            ),
          ),
        );
    },

    async findEnvironmentCredential(issuerId, environment) {
      const [row] = await db
        .select({
          haciendaUsername: issuerEnvironmentCredentials.haciendaUsername,
          haciendaPassword: issuerEnvironmentCredentials.haciendaPassword,
        })
        .from(issuerEnvironmentCredentials)
        .where(
          and(
            eq(issuerEnvironmentCredentials.issuerId, issuerId),
            eq(issuerEnvironmentCredentials.environment, environment),
          ),
        )
        .limit(1);

      return row
        ? {
            haciendaUsername: row.haciendaUsername,
            haciendaPassword: decodeSecretColumn(row.haciendaPassword),
          }
        : null;
    },

    async findBranchByCode(issuerId, code) {
      const [row] = await db
        .select({ id: branches.id })
        .from(branches)
        .where(and(eq(branches.issuerId, issuerId), eq(branches.code, code)))
        .limit(1);

      return Boolean(row);
    },

    async insertBranch(issuerId, branch) {
      const [inserted] = await db
        .insert(branches)
        .values({ issuerId, ...branch })
        .returning(branchSelection);

      if (!inserted) {
        throw new Error("Branch insert returned no row");
      }
      return inserted;
    },

    async findBranchById(issuerId, branchId) {
      const [row] = await db
        .select({ id: branches.id, code: branches.code })
        .from(branches)
        .where(and(eq(branches.id, branchId), eq(branches.issuerId, issuerId)))
        .limit(1);

      return row ?? null;
    },

    async listBranches(issuerId) {
      return db
        .select(branchSelection)
        .from(branches)
        .where(eq(branches.issuerId, issuerId));
    },

    async findTerminalByCode(branchId, code) {
      const [row] = await db
        .select({ id: terminals.id })
        .from(terminals)
        .where(
          and(eq(terminals.branchId, branchId), eq(terminals.code, code)),
        )
        .limit(1);

      return Boolean(row);
    },

    async ensureSequences({ issuerId, branchCode, terminalCode }) {
      const rows = await db
        .insert(sequences)
        .values(
          SEQUENCE_ENVIRONMENTS.flatMap((environment) =>
            SEQUENCE_DOCUMENT_TYPES.map((documentType) => ({
              issuerId,
              environment,
              branchCode,
              terminalCode,
              documentType,
              nextConsecutiveNumber: 1,
            })),
          ),
        )
        // The (issuer, environment, branch, terminal, type) unique index makes
        // this idempotent: an existing counter is never reset to 1.
        .onConflictDoNothing()
        .returning({ id: sequences.id });

      return rows.length;
    },

    async insertTerminal(branchId, terminal) {
      const [inserted] = await db
        .insert(terminals)
        .values({ branchId, ...terminal })
        .returning(terminalSelection);

      if (!inserted) {
        throw new Error("Terminal insert returned no row");
      }
      return inserted;
    },

    async listTerminals(branchId) {
      return db
        .select(terminalSelection)
        .from(terminals)
        .where(eq(terminals.branchId, branchId));
    },

    /**
     * Which of these issuers has at least one registered terminal, in one
     * query -- a `SELECT DISTINCT` joining branches to terminals, not a
     * per-issuer existence check. `listIssuers` calls this once for the
     * account's whole page, and a vendor account holding fifty taxpayers
     * would fire fifty round trips if this were fifty separate lookups
     * instead of one batched one.
     *
     * Guards the empty-input case itself: `inArray` over an empty list would
     * otherwise compile to `IN ()`, which every SQL dialect treats as an
     * error or a always-false predicate rather than "match nothing, cheaply".
     */
    async listIssuerIdsWithTerminal(issuerIds) {
      if (issuerIds.length === 0) {
        return [];
      }

      const rows = await db
        .selectDistinct({ issuerId: branches.issuerId })
        .from(terminals)
        .innerJoin(branches, eq(terminals.branchId, branches.id))
        .where(inArray(branches.issuerId, issuerIds));

      return rows.map((row) => row.issuerId);
    },

    /**
     * Which of these issuers holds Hacienda credentials for one environment,
     * in one query -- the batched twin of `listIssuerIdsWithTerminal`, with
     * the same empty-input guard so an account holding no issuers never
     * compiles to `IN ()`.
     *
     * The environment is part of the predicate, not an afterthought:
     * `issuer_environment_credentials` is keyed on (issuer, environment)
     * while branches and terminals are not scoped at all. Dropping the
     * `environment` filter would report a sandbox-only taxpayer as credentialed
     * in production, which is exactly the false "ready to issue" this column
     * exists to prevent.
     */
    async listCredentialVerdicts(issuerIds, environment) {
      if (issuerIds.length === 0) {
        return [];
      }

      // The verdict columns ride along with the existence check: the unique
      // index on (issuer_id, environment) already gives at most one row per
      // issuer, so reading what Hacienda last said costs nothing beyond the
      // query this listing was already making.
      return db
        .select({
          issuerId: issuerEnvironmentCredentials.issuerId,
          verifiedAt: issuerEnvironmentCredentials.verifiedAt,
          verificationError: issuerEnvironmentCredentials.verificationError,
        })
        .from(issuerEnvironmentCredentials)
        .where(
          and(
            inArray(issuerEnvironmentCredentials.issuerId, issuerIds),
            eq(issuerEnvironmentCredentials.environment, environment),
          ),
        );
    },

    async getBranding(issuerId) {
      const [row] = await db
        .select(brandingSelection)
        .from(issuerBranding)
        .where(eq(issuerBranding.issuerProfileId, issuerId))
        .limit(1);

      return row ? fromBrandingRow(row) : null;
    },

    /**
     * `ON CONFLICT ... SET column = issuer_branding.column` (rather than
     * `excluded.column`) for every field the caller left `undefined` --
     * referencing the target table's own column in the SET list keeps the
     * previously stored value, so this never has to read a logo's bytes back
     * into the application just to preserve them on an unrelated field's
     * update.
     *
     * An explicit `null` is a value like any other and clears the column;
     * only `undefined` means keep. That is why every branch below tests
     * `!== undefined` rather than truthiness.
     */
    async upsertBranding(issuerId, values) {
      const [row] = await db
        .insert(issuerBranding)
        .values({
          issuerProfileId: issuerId,
          logo: values.logo,
          logoContentType: values.logoContentType,
          logoSha256: values.logoSha256,
          accentColor: values.accentColor,
          contactPhone: values.contactPhone,
          contactEmail: values.contactEmail,
          contactWebsite: values.contactWebsite,
          headerStyle: values.headerStyle,
          logoPosition: values.logoPosition,
          footerNote: values.footerNote,
          paymentInstructions: values.paymentInstructions,
          showLineCodes: values.showLineCodes,
          qrEnabled: values.qrEnabled,
        })
        .onConflictDoUpdate({
          target: issuerBranding.issuerProfileId,
          set: {
            logo:
              values.logo !== undefined ? values.logo : sql`${issuerBranding.logo}`,
            logoContentType:
              values.logoContentType !== undefined
                ? values.logoContentType
                : sql`${issuerBranding.logoContentType}`,
            logoSha256:
              values.logoSha256 !== undefined
                ? values.logoSha256
                : sql`${issuerBranding.logoSha256}`,
            accentColor:
              values.accentColor !== undefined
                ? values.accentColor
                : sql`${issuerBranding.accentColor}`,
            contactPhone:
              values.contactPhone !== undefined
                ? values.contactPhone
                : sql`${issuerBranding.contactPhone}`,
            contactEmail:
              values.contactEmail !== undefined
                ? values.contactEmail
                : sql`${issuerBranding.contactEmail}`,
            contactWebsite:
              values.contactWebsite !== undefined
                ? values.contactWebsite
                : sql`${issuerBranding.contactWebsite}`,
            headerStyle:
              values.headerStyle !== undefined
                ? values.headerStyle
                : sql`${issuerBranding.headerStyle}`,
            logoPosition:
              values.logoPosition !== undefined
                ? values.logoPosition
                : sql`${issuerBranding.logoPosition}`,
            footerNote:
              values.footerNote !== undefined
                ? values.footerNote
                : sql`${issuerBranding.footerNote}`,
            paymentInstructions:
              values.paymentInstructions !== undefined
                ? values.paymentInstructions
                : sql`${issuerBranding.paymentInstructions}`,
            showLineCodes:
              values.showLineCodes !== undefined
                ? values.showLineCodes
                : sql`${issuerBranding.showLineCodes}`,
            qrEnabled:
              values.qrEnabled !== undefined
                ? values.qrEnabled
                : sql`${issuerBranding.qrEnabled}`,
            updatedAt: new Date(),
          },
        })
        .returning(brandingSelection);

      if (!row) {
        throw new Error("Branding upsert returned no row");
      }
      return fromBrandingRow(row);
    },
  };
}
