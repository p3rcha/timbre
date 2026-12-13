import { and, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { CoreDatabase } from "../db/client";
import { electronicInvoiceEvents, electronicInvoices } from "../db/schema";
import type { InvoiceStatus } from "./service";

/**
 * The safety net for an invoice that nothing is going to move again.
 *
 * ## The failure this exists for
 *
 * The state machine persists every failure it understands and schedules its
 * own follow-up. Only an unexpected error (a database blip, a bug) escapes to
 * BullMQ, whose job retries are a separate budget from the fiscal one. When
 * that budget runs out the job lands in the failed set and the invoice stays
 * wherever it was, `processing` say, with no job scheduled to advance it. It is
 * never filed and never escalated. A fault run observed exactly that, and the
 * row was unchanged fifteen minutes later.
 *
 * ## Why re-enqueueing is the whole fix
 *
 * Every non-terminal status is a resumable stage: the processor is written as
 * compare-and-set transitions, a `submitted` invoice queries Hacienda by key
 * before it may POST again, and a `retry_pending` one woken early simply
 * re-arms. So a stranded invoice needs nothing but a new job. This does not
 * decide anything fiscal and never writes a status; it only hands the invoice
 * back to the machine that does.
 *
 * ## What counts as stranded
 *
 * Idle, not old. Every transition, including each Hacienda poll, appends an
 * event, so the time since the last event is the time since anything
 * happened. A slow but live invoice (polling through Hacienda's window, or
 * waiting out a backoff whose `next_attempt_at` is still ahead) is excluded.
 * Drafts are excluded: they are never processed.
 */

/** Non-terminal statuses the processor can resume. `draft` is not one. */
const RESUMABLE_STATUSES: InvoiceStatus[] = [
  "finalized",
  "queued",
  "generated",
  "signed",
  "submitted",
  "processing",
  "retry_pending",
];

export interface StrandedInvoice {
  id: string;
  status: InvoiceStatus;
  attempts: number;
  pollAttempts: number;
}

export interface StrandedInvoiceStore {
  /** Resumable invoices with no event since `cutoff` and no retry still ahead of it. */
  findStranded(cutoff: Date, limit: number): Promise<StrandedInvoice[]>;
}

export function createStrandedInvoiceStore(
  db: CoreDatabase,
): StrandedInvoiceStore {
  return {
    async findStranded(cutoff, limit) {
      const lastActivity = sql<Date>`coalesce(
        (select max(${electronicInvoiceEvents.createdAt})
           from ${electronicInvoiceEvents}
          where ${electronicInvoiceEvents.invoiceId} = ${electronicInvoices.id}),
        ${electronicInvoices.finalizedAt},
        ${electronicInvoices.createdAt}
      )`;

      const rows = await db
        .select({
          id: electronicInvoices.id,
          status: electronicInvoices.status,
          attempts: electronicInvoices.attempts,
          pollAttempts: electronicInvoices.pollAttempts,
        })
        .from(electronicInvoices)
        .where(
          and(
            inArray(electronicInvoices.status, RESUMABLE_STATUSES),
            // An `sql` expression carries no column type for the driver to
            // encode a Date with, so the cutoff crosses as an ISO string.
            sql`${lastActivity} < ${cutoff.toISOString()}::timestamptz`,
            or(
              isNull(electronicInvoices.nextAttemptAt),
              lt(electronicInvoices.nextAttemptAt, cutoff),
            ),
          ),
        )
        .orderBy(lastActivity)
        .limit(limit);

      return rows.map((row) => ({
        ...row,
        status: row.status as InvoiceStatus,
      }));
    },
  };
}

export interface StrandedInvoiceRescuerOptions {
  store: StrandedInvoiceStore;
  scheduleFollowUp: (
    invoiceId: string,
    delayMs: number,
    token: string,
  ) => Promise<void>;
  /** How long an invoice may sit without an event before it counts as stranded. */
  idleMs: number;
  /** At most this many invoices per sweep. */
  batchSize: number;
  now?: () => Date;
}

export interface RescueResult {
  rescued: string[];
}

/**
 * One sweep. The job id carries a window number (`now / idleMs`), because
 * BullMQ silently drops an `add` whose id is still present and failed jobs are
 * kept (`removeOnFail: false`): a fixed token would be swallowed on the second
 * sweep and the invoice stranded again. One new id per idle window also keeps
 * a persistently failing invoice at one rescue per window rather than one per
 * tick.
 */
export function createStrandedInvoiceRescuer(
  options: StrandedInvoiceRescuerOptions,
): () => Promise<RescueResult> {
  const now = options.now ?? (() => new Date());

  return async () => {
    const at = now();
    const cutoff = new Date(at.getTime() - options.idleMs);
    const window = Math.floor(at.getTime() / options.idleMs);
    const stranded = await options.store.findStranded(
      cutoff,
      options.batchSize,
    );

    for (const invoice of stranded) {
      await options.scheduleFollowUp(
        invoice.id,
        0,
        `rescue-${invoice.attempts}-${invoice.pollAttempts}-${window}`,
      );
    }

    return { rescued: stranded.map((invoice) => invoice.id) };
  };
}
