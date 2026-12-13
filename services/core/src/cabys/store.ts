import { and, asc, desc, eq, ilike, lte, sql } from "drizzle-orm";
import { cabysCatalogVersions, cabysCodes, type CabysCode } from "../db/schema";
import type { Database } from "./ingest";
import type { CabysFact } from "./types";

/**
 * The only read surface over the catalog.
 *
 * Every read is scoped to an `asOf` date, which resolves to the active version
 * with the greatest `effectiveFrom` on or before it. That is what makes
 * re-deriving a prior-period invoice possible: the answer depends on the
 * invoice's emission date, not on when the question is asked.
 *
 * There is no `effectiveTo` column. A version's window runs until the next
 * version's `effectiveFrom`, so the two can never disagree.
 */

const NUMERIC_QUERY = /^\d+$/;

/**
 * Escape ILIKE's metacharacters (`%`, `_`) and its escape character itself
 * (`\`) so a literal one typed by a caller cannot act as a wildcard. Without
 * this, searching for `%` or `_` -- a plausible fragment of a description --
 * matches every row in the version instead of rows that literally contain
 * that character. Not a security issue (Drizzle binds the pattern as a
 * parameter; there is no injection surface), purely a correctness one.
 */
function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

export class CatalogUnavailableError extends Error {
  readonly code = "catalog_unavailable";
  constructor(asOf: string) {
    super(`no active CAByS catalog version is effective on ${asOf}`);
    this.name = "CatalogUnavailableError";
  }
}

export interface CabysVersionRef {
  id: string;
  /** YYYY-MM-DD. */
  effectiveFrom: string;
}

export interface CabysStore {
  /** @throws {CatalogUnavailableError} when no version covers `asOf`. */
  resolveVersion(asOf: string): Promise<CabysVersionRef>;
  /** Null when the code is absent from the version in force. */
  lookup(code: string, asOf: string): Promise<CabysFact | null>;
  /** Numeric queries match a code prefix; anything else matches the description. */
  search(query: string, asOf: string, limit: number): Promise<CabysFact[]>;
}

export function createCabysStore(db: Database): CabysStore {
  async function resolveVersion(asOf: string): Promise<CabysVersionRef> {
    const [version] = await db
      .select({
        id: cabysCatalogVersions.id,
        effectiveFrom: cabysCatalogVersions.effectiveFrom,
      })
      .from(cabysCatalogVersions)
      .where(
        and(
          eq(cabysCatalogVersions.active, true),
          lte(cabysCatalogVersions.effectiveFrom, asOf),
        ),
      )
      .orderBy(desc(cabysCatalogVersions.effectiveFrom))
      .limit(1);

    if (!version) throw new CatalogUnavailableError(asOf);
    return version;
  }

  function toFact(row: CabysCode, catalogVersionId: string): CabysFact {
    return {
      code: row.code,
      description: row.description,
      rate: row.rate,
      isService: row.isService,
      status: row.status,
      catalogVersionId,
    };
  }

  return {
    resolveVersion,

    async lookup(code, asOf) {
      const version = await resolveVersion(asOf);
      const [row] = await db
        .select()
        .from(cabysCodes)
        .where(
          and(eq(cabysCodes.versionId, version.id), eq(cabysCodes.code, code)),
        );
      return row ? toFact(row, version.id) : null;
    },

    async search(query, asOf, limit) {
      const version = await resolveVersion(asOf);
      const trimmed = query.trim();

      // A numeric query is a code prefix, which the (version_id, code) unique
      // index serves directly. `trimmed` is all-digits on this branch (the
      // NUMERIC_QUERY guard), so it can never contain a LIKE metacharacter
      // and needs no escaping. Text falls back to a case-insensitive
      // description scan -- ~20,500 rows is small enough that this costs
      // milliseconds and does not justify a pg_trgm extension -- and DOES
      // need escaping, since a caller's query can contain `%` or `_`.
      const match = NUMERIC_QUERY.test(trimmed)
        ? sql`${cabysCodes.code} LIKE ${`${trimmed}%`}`
        : ilike(cabysCodes.description, `%${escapeLikePattern(trimmed)}%`);

      const rows = await db
        .select()
        .from(cabysCodes)
        .where(and(eq(cabysCodes.versionId, version.id), match))
        .orderBy(asc(cabysCodes.code))
        .limit(limit);

      return rows.map((row) => toFact(row, version.id));
    },
  };
}
