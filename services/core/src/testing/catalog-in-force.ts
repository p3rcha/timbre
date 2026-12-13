import { and, eq, lte, desc } from "drizzle-orm";

import { cabysCatalogVersions, cabysCodes } from "../db/schema";
import type { CoreDatabase } from "../db/client";

/**
 * Makes a test harness's CAByS codes the ones actually in force, without the
 * harnesses fighting each other over a single global activation flag.
 *
 * ## The problem this exists for
 *
 * `resolveVersion` answers with the latest ACTIVE version effective on or
 * before the emission date. Every harness that activates a catalog therefore
 * competes with every other one, and the loser fails with `cabys_unknown`
 * naming a CAByS code -- a message that reads as a Hacienda or catalog problem
 * and is actually leftover state from something unrelated. That is
 * an order-coupling between harnesses, and it cost a release gate a run: the
 * load harness's five-code fixture (2026-01-01) silently outranked the sandbox
 * gate's catalog (2020-01-01) for every present-day emission.
 *
 * Dating your own version "today" wins that fight, but only until the next
 * harness does the same, and then it loses in the other direction.
 *
 * ## What this does instead
 *
 * **Nothing, if the catalog already in force carries the codes you need.** That
 * is the common case once any superset catalog is active -- including a real
 * ingested one, which must never be deactivated by a test.
 *
 * Only when a needed code is missing does it establish the caller's own
 * version, dated today so it outranks anything dated earlier, deactivating just
 * the version it would collide with on the `(effective_from) WHERE active`
 * partial unique index.
 *
 * The result is that running the load harness and the acceptance gate in either
 * order works, neither disturbs a catalog that would have served, and the
 * disturbance when there is one is a single row.
 */

export interface HarnessCabysCode {
  code: string;
  description: string;
  /** Decimal string, e.g. "13.00". */
  rate: string;
  isService: boolean;
}

export interface EnsureCodesInForceInput {
  /** Stable id for this harness's own version, so re-runs reuse one row. */
  versionId: string;
  /** Recorded on the row; identifies which harness owns it. */
  sourceUri: string;
  sourceSha256: string;
  /** The Costa Rica calendar date the documents will be emitted on. */
  asOf: string;
  codes: readonly HarnessCabysCode[];
}

export interface EnsureCodesInForceResult {
  versionId: string;
  /** True when an existing catalog already served and nothing was changed. */
  reusedExisting: boolean;
  /** The version deactivated to make room, if any. */
  deactivatedVersionId: string | null;
}

/** The version `resolveVersion` would answer with for `asOf`. */
async function versionInForce(
  db: CoreDatabase,
  asOf: string,
): Promise<{ id: string } | undefined> {
  const [version] = await db
    .select({ id: cabysCatalogVersions.id })
    .from(cabysCatalogVersions)
    .where(
      and(
        eq(cabysCatalogVersions.active, true),
        lte(cabysCatalogVersions.effectiveFrom, asOf),
      ),
    )
    .orderBy(desc(cabysCatalogVersions.effectiveFrom))
    .limit(1);
  return version;
}

async function versionCarriesAll(
  db: CoreDatabase,
  versionId: string,
  codes: readonly HarnessCabysCode[],
): Promise<boolean> {
  const rows = await db
    .select({ code: cabysCodes.code })
    .from(cabysCodes)
    .where(eq(cabysCodes.versionId, versionId));
  const present = new Set(rows.map((row) => row.code));
  return codes.every((entry) => present.has(entry.code));
}

export async function ensureCabysCodesAreInForce(
  db: CoreDatabase,
  input: EnsureCodesInForceInput,
): Promise<EnsureCodesInForceResult> {
  const current = await versionInForce(db, input.asOf);

  if (current !== undefined && (await versionCarriesAll(db, current.id, input.codes))) {
    // Whatever is active already sells everything this harness needs. Leaving
    // it alone is what keeps a real ingested catalog safe from a test.
    return { versionId: current.id, reusedExisting: true, deactivatedVersionId: null };
  }

  // `source_sha256` is unique across versions because it identifies CONTENT, so
  // a row already holding this snapshot IS this harness's version even when a
  // previous implementation created it under a different id. Reusing it is both
  // correct and the only way past the constraint.
  const [byContent] = await db
    .select({ id: cabysCatalogVersions.id })
    .from(cabysCatalogVersions)
    .where(eq(cabysCatalogVersions.sourceSha256, input.sourceSha256));
  const versionId = byContent?.id ?? input.versionId;

  // At most one active version may share an effective date (the schema's
  // partial unique index), so the one sitting on today's date has to step
  // aside -- and only that one.
  let deactivatedVersionId: string | null = null;
  const [colliding] = await db
    .select({ id: cabysCatalogVersions.id })
    .from(cabysCatalogVersions)
    .where(
      and(
        eq(cabysCatalogVersions.active, true),
        eq(cabysCatalogVersions.effectiveFrom, input.asOf),
      ),
    );
  if (colliding !== undefined && colliding.id !== versionId) {
    await db
      .update(cabysCatalogVersions)
      .set({ active: false })
      .where(eq(cabysCatalogVersions.id, colliding.id));
    deactivatedVersionId = colliding.id;
  }

  await db
    .insert(cabysCatalogVersions)
    .values({
      id: versionId,
      sourceUri: input.sourceUri,
      sourceSha256: input.sourceSha256,
      effectiveFrom: input.asOf,
      codeCount: input.codes.length,
      active: true,
    })
    // Re-dated and re-activated every run: a row inherited from a previous day
    // must still outrank whatever else is active today.
    .onConflictDoUpdate({
      target: cabysCatalogVersions.id,
      set: { effectiveFrom: input.asOf, active: true, codeCount: input.codes.length },
    });

  await db
    .insert(cabysCodes)
    .values(
      input.codes.map((entry) => ({
        versionId,
        code: entry.code,
        description: entry.description,
        rate: entry.rate,
        isService: entry.isService,
        status: "",
        categories: [] as string[],
      })),
    )
    .onConflictDoNothing();

  return { versionId, reusedExisting: false, deactivatedVersionId };
}
