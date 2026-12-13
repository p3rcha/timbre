import { desc, eq, lt } from "drizzle-orm";
import type { createDatabase } from "../db/client";
import { cabysCatalogVersions, cabysCodes } from "../db/schema";
import { isUniqueViolation } from "../lib/postgres-errors";
import type { CabysSourceRow } from "./types";

export type Database = ReturnType<typeof createDatabase>["db"];

/**
 * Writing a parsed snapshot into an immutable catalog version.
 *
 * Two properties matter more than throughput here:
 *
 *  - **Idempotent by content.** A version is keyed by the SHA-256 of the
 *    artifact it came from, so re-running an ingest cannot produce a second
 *    copy of the same catalog.
 *  - **Inactive on arrival.** Activation is a separate call, so an operator can
 *    inspect what landed before it becomes authoritative for issuance.
 */

/**
 * A snapshot smaller than this fraction of the previous version is treated as a
 * truncated download rather than a revision. The catalog has grown slowly and
 * monotonically in practice; halving is not a plausible revision.
 */
const MIN_PLAUSIBLE_RATIO = 0.5;

/** Rows per INSERT. Postgres has a bind-parameter ceiling well under 20,500 rows. */
const INSERT_CHUNK_SIZE = 500;

export class CabysIngestError extends Error {
  constructor(
    readonly code:
      | "CABYS_INGEST_IMPLAUSIBLE"
      | "CABYS_VERSION_NOT_FOUND"
      | "CABYS_INGEST_EFFECTIVE_FROM_MISMATCH",
    message: string,
  ) {
    super(message);
    this.name = "CabysIngestError";
  }
}

export interface IngestCabysInput {
  sourceUri: string;
  /** SHA-256 of the artifact these rows were parsed from. */
  sourceSha256: string;
  /** YYYY-MM-DD. */
  effectiveFrom: string;
  rows: CabysSourceRow[];
}

export interface IngestCabysResult {
  versionId: string;
  codeCount: number;
  /**
   * YYYY-MM-DD. The STORED effective date -- always equal to what was
   * requested for a fresh ingest, but a replay (`alreadyIngested: true`)
   * reports what is actually on the row, which is what a caller (the CLI in
   * particular) must print. Requesting a different date for an
   * already-ingested checksum is refused outright rather than silently
   * ignored -- see the mismatch check below.
   */
  effectiveFrom: string;
  /** True when a version with this checksum already existed; nothing was written. */
  alreadyIngested: boolean;
}

/**
 * A version with this checksum already exists but was requested under a
 * different `effectiveFrom` than it was actually stored with. This is
 * unambiguously an operator mistake -- e.g. re-running the ingest command
 * with a different `--effective-from` against a file that was already
 * ingested -- and must not proceed silently: this command decides what tax
 * every future invoice derives, and a caller told the WRONG effective date
 * back is the worst possible failure mode for it.
 */
function assertEffectiveFromMatches(
  requested: string,
  stored: { effectiveFrom: string },
): void {
  if (stored.effectiveFrom !== requested) {
    throw new CabysIngestError(
      "CABYS_INGEST_EFFECTIVE_FROM_MISMATCH",
      `refusing to ingest: a CAByS catalog version with this checksum is already stored effective ${stored.effectiveFrom}, not the requested ${requested}. Re-running with a different --effective-from does not change an already-ingested version's stored date.`,
    );
  }
}

export async function ingestCabysSnapshot(
  db: Database,
  input: IngestCabysInput,
): Promise<IngestCabysResult> {
  const [existing] = await db
    .select()
    .from(cabysCatalogVersions)
    .where(eq(cabysCatalogVersions.sourceSha256, input.sourceSha256));

  if (existing) {
    assertEffectiveFromMatches(input.effectiveFrom, existing);
    return {
      versionId: existing.id,
      codeCount: existing.codeCount,
      effectiveFrom: existing.effectiveFrom,
      alreadyIngested: true,
    };
  }

  if (input.rows.length === 0) {
    throw new CabysIngestError(
      "CABYS_INGEST_IMPLAUSIBLE",
      "refusing to ingest an empty CAByS snapshot",
    );
  }

  // Nearest predecessor BY EFFECTIVE DATE, not the globally-latest version:
  // the schema's partial unique index on `(effectiveFrom) WHERE active`
  // deliberately allows several active versions at different effective
  // dates, so a version can be backfilled out of order (e.g. an earlier
  // date ingested after a later one already exists). Comparing against
  // whichever version happens to be latest overall would measure a
  // backfill against the wrong predecessor.
  const [previous] = await db
    .select()
    .from(cabysCatalogVersions)
    .where(lt(cabysCatalogVersions.effectiveFrom, input.effectiveFrom))
    .orderBy(desc(cabysCatalogVersions.effectiveFrom))
    .limit(1);

  if (previous && input.rows.length < previous.codeCount * MIN_PLAUSIBLE_RATIO) {
    throw new CabysIngestError(
      "CABYS_INGEST_IMPLAUSIBLE",
      `refusing to ingest ${input.rows.length} codes against a previous version of ${previous.codeCount}: this looks like a truncated download, not a revision`,
    );
  }

  try {
    return await db.transaction(async (tx) => {
      const [version] = await tx
        .insert(cabysCatalogVersions)
        .values({
          sourceUri: input.sourceUri,
          sourceSha256: input.sourceSha256,
          effectiveFrom: input.effectiveFrom,
          codeCount: input.rows.length,
        })
        .returning();

      for (let index = 0; index < input.rows.length; index += INSERT_CHUNK_SIZE) {
        const chunk = input.rows.slice(index, index + INSERT_CHUNK_SIZE);
        await tx.insert(cabysCodes).values(
          chunk.map((row) => ({
            versionId: version!.id,
            code: row.code,
            description: row.description,
            rate: row.rate,
            isService: row.isService,
            status: row.status,
            categories: row.categories,
          })),
        );
      }

      return {
        versionId: version!.id,
        codeCount: input.rows.length,
        effectiveFrom: input.effectiveFrom,
        alreadyIngested: false,
      };
    });
  } catch (error) {
    // Two concurrent ingests of the same new checksum can both pass the
    // existing-checksum check above before either commits, then race on
    // this transaction's insert -- the loser hits the unique index on
    // `sourceSha256` rather than the `existing` early-return. Resolve the
    // same way a sequential re-ingest would: whoever actually won is
    // authoritative, and this call reports the replay, not a raw error.
    // A duplicate CODE within THIS input (a different unique index) rolls
    // back to no matching `sourceSha256` row, so the lookup below finds
    // nothing and the original error propagates unchanged -- exactly the
    // "no partial version behind" contract.
    if (isUniqueViolation(error)) {
      const [winner] = await db
        .select()
        .from(cabysCatalogVersions)
        .where(eq(cabysCatalogVersions.sourceSha256, input.sourceSha256));

      if (winner) {
        // The race's loser must refuse exactly as a sequential replay would
        // if the two concurrent callers disagreed about the effective date.
        assertEffectiveFromMatches(input.effectiveFrom, winner);
        return {
          versionId: winner.id,
          codeCount: winner.codeCount,
          effectiveFrom: winner.effectiveFrom,
          alreadyIngested: true,
        };
      }
    }

    throw error;
  }
}

/**
 * Make a version authoritative. Deliberately separate from ingestion so a
 * catalog can be loaded and inspected before anything issues against it.
 */
export async function activateCabysVersion(
  db: Database,
  versionId: string,
): Promise<void> {
  const updated = await db
    .update(cabysCatalogVersions)
    .set({ active: true })
    .where(eq(cabysCatalogVersions.id, versionId))
    .returning({ id: cabysCatalogVersions.id });

  if (updated.length === 0) {
    throw new CabysIngestError(
      "CABYS_VERSION_NOT_FOUND",
      `no CAByS catalog version with id ${versionId}`,
    );
  }
}
