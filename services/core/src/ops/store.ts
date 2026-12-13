import { and, eq, lt, notInArray, sql } from "drizzle-orm";
import type { InvoiceStatus } from "../invoices/service";
import {
  electronicInvoices,
  representationRenders,
  webhookDeliveries,
  webhookEndpoints,
} from "../db/schema";
import type { CoreDatabase } from "../db/client";

/**
 * Operational visibility: the counts an operator needs to
 * notice trouble without writing SQL. Project-scoped, because the API's only
 * authentication is a project key; a cross-account operator view wants real
 * operator auth first.
 *
 * "Stuck" is a deadline judgement, not a state: a document sitting in any
 * non-terminal status for longer than the threshold. Hacienda's own SLA for
 * reaching a verdict is three hours, so the default threshold flags well
 * before that -- early signal beats precise alarm.
 */

/** Statuses past which nothing more will ever happen by itself. */
const TERMINAL_STATUSES: InvoiceStatus[] = [
  "accepted",
  "rejected",
  "permanent_error",
];

const NON_TERMINAL_STATUSES: InvoiceStatus[] = [
  "draft",
  "finalized",
  "queued",
  "retry_pending",
  "generated",
  "signed",
  "submitted",
  "processing",
];

export interface OpsSummaryParams {
  projectId: string;
  /** A non-terminal invoice older than this many ms is stuck. */
  stuckThresholdMs: number;
  /** How many stuck invoice ids to name at most. */
  stuckSampleLimit: number;
}

export interface OpsSummary {
  invoices: {
    byStatus: Record<string, number>;
    nonTerminalCount: number;
    oldestNonTerminalAgeMs: number | null;
    stuckCount: number;
    stuckOldestAgeMs: number | null;
    stuckIds: string[];
  };
  webhookDeliveries: {
    pending: number;
    failed: number;
    oldestPendingAgeMs: number | null;
  };
  representations: {
    pending: number;
    failed: number;
    /**
     * Seconds, unlike every other age field here (`*AgeMs`) -- this is the
     * value the JSON API and the Prometheus exposition both hand out
     * directly, so there is nowhere left for a stray `/1000` to be
     * forgotten. Null, never 0, when nothing is pending: zero would read as
     * "the oldest render is brand new" instead of "there are none".
     */
    oldestPendingAgeSeconds: number | null;
  };
}

export function createOpsStore(db: CoreDatabase) {
  return {
    async summary(params: OpsSummaryParams): Promise<OpsSummary> {
      const { projectId, stuckThresholdMs, stuckSampleLimit } = params;

      const statusRows = await db
        .select({
          status: electronicInvoices.status,
          count: sql<number>`count(*)::int`,
        })
        .from(electronicInvoices)
        .where(eq(electronicInvoices.projectId, projectId))
        .groupBy(electronicInvoices.status);

      const byStatus: Record<string, number> = {};
      for (const row of statusRows) {
        byStatus[row.status] = row.count;
      }

      const [nonTerminal] = await db
        .select({
          count: sql<number>`count(*)::int`,
          oldest: sql<Date | null>`min(${electronicInvoices.createdAt})`,
        })
        .from(electronicInvoices)
        .where(
          and(
            eq(electronicInvoices.projectId, projectId),
            notInArray(electronicInvoices.status, TERMINAL_STATUSES),
          ),
        );

      const cutoff = new Date(Date.now() - stuckThresholdMs);
      const [stuck] = await db
        .select({
          count: sql<number>`count(*)::int`,
          oldest: sql<Date | null>`min(${electronicInvoices.createdAt})`,
        })
        .from(electronicInvoices)
        .where(
          and(
            eq(electronicInvoices.projectId, projectId),
            notInArray(electronicInvoices.status, TERMINAL_STATUSES),
            lt(electronicInvoices.createdAt, cutoff),
          ),
        );

      const stuckIds = await db
        .select({ id: electronicInvoices.id })
        .from(electronicInvoices)
        .where(
          and(
            eq(electronicInvoices.projectId, projectId),
            notInArray(electronicInvoices.status, TERMINAL_STATUSES),
            lt(electronicInvoices.createdAt, cutoff),
          ),
        )
        .orderBy(electronicInvoices.createdAt)
        .limit(stuckSampleLimit);

      const [deliveries] = await db
        .select({
          pending: sql<number>`count(*) filter (where ${webhookDeliveries.status} = 'pending')::int`,
          failed: sql<number>`count(*) filter (where ${webhookDeliveries.status} = 'failed')::int`,
          oldestPending: sql<
            Date | null
          >`min(${webhookDeliveries.createdAt}) filter (where ${webhookDeliveries.status} = 'pending')`,
        })
        .from(webhookDeliveries)
        .innerJoin(
          webhookEndpoints,
          eq(webhookDeliveries.endpointId, webhookEndpoints.id),
        )
        .where(eq(webhookEndpoints.projectId, projectId));

      // Same shape as the webhook backlog query above, joined through the
      // owning invoice because `representation_renders` carries no
      // `project_id` of its own -- an invoice's project is the only
      // authority on which project a render row belongs to.
      const [renders] = await db
        .select({
          pending: sql<number>`count(*) filter (where ${representationRenders.status} = 'pending')::int`,
          failed: sql<number>`count(*) filter (where ${representationRenders.status} = 'failed')::int`,
          oldestPending: sql<
            Date | null
          >`min(${representationRenders.createdAt}) filter (where ${representationRenders.status} = 'pending')`,
        })
        .from(representationRenders)
        .innerJoin(
          electronicInvoices,
          eq(representationRenders.invoiceId, electronicInvoices.id),
        )
        .where(eq(electronicInvoices.projectId, projectId));

      const now = Date.now();
      const ageMs = (value: Date | null | undefined): number | null =>
        value ? Math.max(0, now - new Date(value).getTime()) : null;
      const ageSeconds = (value: Date | null | undefined): number | null => {
        const ms = ageMs(value);
        return ms === null ? null : Math.round(ms / 1000);
      };

      return {
        invoices: {
          byStatus,
          nonTerminalCount: nonTerminal?.count ?? 0,
          oldestNonTerminalAgeMs: ageMs(nonTerminal?.oldest),
          stuckCount: stuck?.count ?? 0,
          stuckOldestAgeMs: ageMs(stuck?.oldest),
          stuckIds: stuckIds.map((row) => row.id),
        },
        webhookDeliveries: {
          pending: deliveries?.pending ?? 0,
          failed: deliveries?.failed ?? 0,
          oldestPendingAgeMs: ageMs(deliveries?.oldestPending),
        },
        representations: {
          pending: renders?.pending ?? 0,
          failed: renders?.failed ?? 0,
          oldestPendingAgeSeconds: ageSeconds(renders?.oldestPending),
        },
      };
    },
  };
}
