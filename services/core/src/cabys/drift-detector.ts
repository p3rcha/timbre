import { and, eq, isNull, sql } from "drizzle-orm";
import type { CabysHttpClient } from "../hacienda/cabys-client";
import {
  cabysCodes,
  cabysDriftEvents,
  electronicInvoiceLines,
} from "../db/schema";
import type { Database } from "./ingest";

/**
 * Comparing the active snapshot against Hacienda's live catalog.
 *
 * A full sweep is ~20,500 point lookups, which is antisocial to run often, so
 * codes are checked **in the order they matter**: codes that appear on real
 * invoices first (served by `electronic_invoice_lines_codigo_cabys_idx`), then
 * the long tail. A rate that moved under a code nobody bills is not urgent; one
 * under a code billed daily is.
 *
 * Findings are recorded, never applied. Rewriting the snapshot automatically
 * would change the tax on in-flight invoices without anyone deciding to, which
 * is precisely what pinning a version is meant to prevent.
 *
 * **`client.lookup` null-vs-throw:** a `null` result is Hacienda's confirmed
 * "this code does not exist" -- the only thing this module may record as
 * `code_absent_upstream`. Any transport or shape failure REJECTS instead (see
 * `hacienda/cabys-client.ts`'s module docstring), and this function does not
 * catch it: a sweep that cannot reach Hacienda must abort outright, not record
 * findings from a guess. A partial sweep that stops partway through is safe;
 * fabricated findings from an outage are not.
 *
 * That includes a 400. It is tempting to skip the one code that "keeps
 * failing" and carry on, but a live diagnosis (Sentry TIMBRE-CORE-2) found no
 * code that Hacienda answers with 400: unknown and malformed codes both come
 * back 200 `[]`, and the 400 that exists is the edge refusing the request
 * itself. Skipping would advance the cursor past codes that were never
 * checked while reporting a healthy sweep. The error names the code, the
 * status and who answered, which is what an operator needs to act on it.
 */

export interface DetectCabysDriftOptions {
  versionId: string;
  /** Codes to check this sweep. Keeps the job rate-limited and interruptible. */
  limit: number;
  /**
   * Resume position inside the long tail: only unbilled codes strictly after
   * this one are considered this sweep. Billed codes are always checked in
   * full regardless of the cursor -- they are the urgent set and the finding
   * dedupe keeps repeats quiet. A runner feeds `report.nextTailAfter` back in
   * on the next run so successive sweeps walk the whole catalog instead of
   * re-checking its head forever.
   */
  tailAfter?: string;
}

export interface DriftReport {
  checked: number;
  drifted: number;
  /**
   * Where the tail cursor stands after this sweep: the last tail code checked,
   * or null once the tail is exhausted (the next run should start from the top
   * again). Null also when billed codes consumed the whole limit and the tail
   * was never reached -- the caller should then resubmit an unchanged cursor.
   */
  nextTailAfter: string | null;
}

export async function detectCabysDrift(
  db: Database,
  client: CabysHttpClient,
  options: DetectCabysDriftOptions,
): Promise<DriftReport> {
  // Codes that appear on invoices sort first; within each group, by code so a
  // sweep is deterministic and resumable.
  const billedCodes = db
    .select({ code: electronicInvoiceLines.codigoCabys })
    .from(electronicInvoiceLines);

  const billed = await db
    .select({
      code: cabysCodes.code,
      rate: cabysCodes.rate,
    })
    .from(cabysCodes)
    .where(
      and(
        eq(cabysCodes.versionId, options.versionId),
        sql`${cabysCodes.code} IN ${billedCodes}`,
      ),
    )
    .orderBy(cabysCodes.code)
    .limit(options.limit);

  let tail: Array<{ code: string; rate: string }> = [];
  let nextTailAfter: string | null;

  if (billed.length >= options.limit) {
    // The urgent set filled the batch; the tail keeps its previous position.
    nextTailAfter = options.tailAfter ?? null;
  } else {
    const tailConditions = [
      eq(cabysCodes.versionId, options.versionId),
      sql`${cabysCodes.code} NOT IN ${billedCodes}`,
    ];
    if (options.tailAfter !== undefined) {
      tailConditions.push(sql`${cabysCodes.code} > ${options.tailAfter}`);
    }

    const requested = options.limit - billed.length;
    tail = await db
      .select({
        code: cabysCodes.code,
        rate: cabysCodes.rate,
      })
      .from(cabysCodes)
      .where(and(...tailConditions))
      .orderBy(cabysCodes.code)
      .limit(requested);

    nextTailAfter =
      tail.length < requested ? null : (tail[tail.length - 1]?.code ?? null);
  }

  const candidates = [...billed, ...tail];

  let drifted = 0;

  for (const candidate of candidates) {
    // Throws on anything short of a confirmed answer -- see the module
    // docstring. Deliberately uncaught: it propagates out of this loop and
    // out of `detectCabysDrift`, aborting the sweep exactly as a
    // `CabysHttpTimeoutError` already does.
    const live = await client.lookup(candidate.code);

    const kind =
      live === null
        ? "code_absent_upstream"
        : live.rate !== candidate.rate
          ? "rate_changed"
          : null;

    if (kind === null) continue;

    // An unresolved finding for the same code, version AND kind is already on
    // an operator's desk; recording it again every sweep would bury it. `kind`
    // is part of the key deliberately: an unresolved `code_absent_upstream`
    // must never mask a later, genuine `rate_changed` for the same code --
    // those are different facts and an operator needs to see both.
    const [open] = await db
      .select({ id: cabysDriftEvents.id })
      .from(cabysDriftEvents)
      .where(
        and(
          eq(cabysDriftEvents.versionId, options.versionId),
          eq(cabysDriftEvents.code, candidate.code),
          eq(cabysDriftEvents.kind, kind),
          isNull(cabysDriftEvents.resolvedAt),
        ),
      );

    if (open) continue;

    await db.insert(cabysDriftEvents).values({
      versionId: options.versionId,
      code: candidate.code,
      kind,
      snapshotRate: candidate.rate,
      liveRate: live?.rate ?? null,
    });

    drifted += 1;
  }

  return { checked: candidates.length, drifted, nextTailAfter };
}
