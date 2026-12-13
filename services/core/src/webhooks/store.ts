import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
} from "drizzle-orm";

import type { CoreDatabase } from "../db/client";
import {
  projects,
  webhookDeliveries,
  webhookEndpointSecrets,
  webhookEndpoints,
} from "../db/schema";
import type { NumberingTransaction } from "../fiscal/numbering";
import type { KeyProvider } from "../lib/key-provider";
import type {
  DueWebhookDelivery,
  WebhookAttemptRecord,
  WebhookDeliveryRepository,
} from "./delivery";
import {
  WEBHOOK_ENDPOINT_FAILING_TYPE,
  buildEndpointFailingPayload,
  type WebhookOutboxWriter,
} from "./outbox";
import type {
  WebhookAdminRepository,
  WebhookDeliveryRecord,
  WebhookEndpointRecord,
} from "./service";

/**
 * Drizzle-backed persistence for the webhook outbox: the transaction-bound
 * outbox writer, the endpoint-administration store, and the delivery worker's
 * claim/record store.
 *
 * `webhook_endpoint_secrets.secret` is a `text` column while every Timbre secret
 * is an opaque `Uint8Array` AES-GCM envelope, exactly as in `db/issuers-store.ts`
 * — base64 is the boundary encoding between the two.
 */

function encodeSecretColumn(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function decodeSecretColumn(text: string): Uint8Array {
  return Uint8Array.from(Buffer.from(text, "base64"));
}

// ---------------------------------------------------------------------------
// Outbox writer (transaction-bound)
// ---------------------------------------------------------------------------

/**
 * The writer `invoices/repository.ts` hands to `enqueueInvoiceWebhooks`, bound to
 * the caller's open transaction. Because both statements run on `tx`, the
 * deliveries and the `electronic_invoice_events` row they report commit together
 * or not at all.
 */
export function createWebhookOutboxWriter(
  tx: NumberingTransaction,
): WebhookOutboxWriter {
  return {
    async listActiveEndpointIds(projectId) {
      const rows = await tx
        .select({ id: webhookEndpoints.id })
        .from(webhookEndpoints)
        .where(
          and(
            eq(webhookEndpoints.projectId, projectId),
            eq(webhookEndpoints.active, true),
          ),
        )
        .orderBy(asc(webhookEndpoints.createdAt));

      return rows.map((row) => row.id);
    },

    async insertDeliveries(deliveries) {
      if (deliveries.length === 0) {
        return;
      }
      await tx
        .insert(webhookDeliveries)
        .values(
          deliveries.map((delivery) => ({
            id: delivery.id,
            endpointId: delivery.endpointId,
            invoiceId: delivery.invoiceId,
            eventId: delivery.eventId,
            eventType: delivery.eventType,
            payload: delivery.payload,
          })),
        )
        // The `(endpoint_id, event_id)` unique index makes the fan-out
        // at-most-once per event. A conflict means this transition was already
        // recorded — a successful no-op, never an error.
        .onConflictDoNothing();
    },
  };
}

// ---------------------------------------------------------------------------
// Endpoint administration
// ---------------------------------------------------------------------------

const endpointColumns = {
  id: webhookEndpoints.id,
  projectId: webhookEndpoints.projectId,
  url: webhookEndpoints.url,
  description: webhookEndpoints.description,
  active: webhookEndpoints.active,
  createdAt: webhookEndpoints.createdAt,
  disabledAt: webhookEndpoints.disabledAt,
};

const deliveryColumns = {
  id: webhookDeliveries.id,
  endpointId: webhookDeliveries.endpointId,
  invoiceId: webhookDeliveries.invoiceId,
  eventType: webhookDeliveries.eventType,
  status: webhookDeliveries.status,
  attempts: webhookDeliveries.attempts,
  nextAttemptAt: webhookDeliveries.nextAttemptAt,
  lastStatusCode: webhookDeliveries.lastStatusCode,
  lastResponseSample: webhookDeliveries.lastResponseSample,
  lastError: webhookDeliveries.lastError,
  lastDurationMs: webhookDeliveries.lastDurationMs,
  deliveredAt: webhookDeliveries.deliveredAt,
  createdAt: webhookDeliveries.createdAt,
};

export function createWebhookAdminStore(
  db: CoreDatabase,
): WebhookAdminRepository {
  return {
    async insertEndpoint(params): Promise<WebhookEndpointRecord> {
      const [row] = await db
        .insert(webhookEndpoints)
        .values({
          projectId: params.projectId,
          url: params.url,
          description: params.description ?? null,
        })
        .returning(endpointColumns);

      if (!row) {
        throw new Error("Webhook endpoint insert returned no row");
      }
      return row;
    },

    async listEndpoints(projectId): Promise<WebhookEndpointRecord[]> {
      return db
        .select(endpointColumns)
        .from(webhookEndpoints)
        .where(eq(webhookEndpoints.projectId, projectId))
        .orderBy(asc(webhookEndpoints.createdAt));
    },

    async findEndpoint(
      projectId,
      endpointId,
    ): Promise<WebhookEndpointRecord | null> {
      const [row] = await db
        .select(endpointColumns)
        .from(webhookEndpoints)
        .where(
          and(
            eq(webhookEndpoints.id, endpointId),
            eq(webhookEndpoints.projectId, projectId),
          ),
        )
        .limit(1);

      return row ?? null;
    },

    async disableEndpoint(
      projectId,
      endpointId,
      disabledAt,
    ): Promise<WebhookEndpointRecord | null> {
      const [row] = await db
        .update(webhookEndpoints)
        .set({ active: false, disabledAt })
        .where(
          and(
            eq(webhookEndpoints.id, endpointId),
            eq(webhookEndpoints.projectId, projectId),
          ),
        )
        .returning(endpointColumns);

      return row ?? null;
    },

    async insertSecret(secret): Promise<void> {
      await db.insert(webhookEndpointSecrets).values({
        endpointId: secret.endpointId,
        secret: encodeSecretColumn(secret.secret),
      });
    },

    async expireCurrentSecrets(endpointId, expiresAt): Promise<number> {
      const rows = await db
        .update(webhookEndpointSecrets)
        .set({ expiresAt })
        .where(
          and(
            eq(webhookEndpointSecrets.endpointId, endpointId),
            isNull(webhookEndpointSecrets.expiresAt),
          ),
        )
        .returning({ id: webhookEndpointSecrets.id });

      return rows.length;
    },

    async insertTestDelivery(delivery): Promise<void> {
      await db.insert(webhookDeliveries).values({
        id: delivery.id,
        endpointId: delivery.endpointId,
        eventType: delivery.eventType,
        payload: delivery.payload,
      });
    },

    async listDeliveries(projectId, filter): Promise<WebhookDeliveryRecord[]> {
      const conditions = [eq(webhookEndpoints.projectId, projectId)];
      if (filter.invoiceId !== undefined) {
        conditions.push(eq(webhookDeliveries.invoiceId, filter.invoiceId));
      }
      if (filter.status !== undefined) {
        conditions.push(eq(webhookDeliveries.status, filter.status));
      }

      return db
        .select(deliveryColumns)
        .from(webhookDeliveries)
        .innerJoin(
          webhookEndpoints,
          eq(webhookEndpoints.id, webhookDeliveries.endpointId),
        )
        .where(and(...conditions))
        .orderBy(desc(webhookDeliveries.createdAt))
        .limit(filter.limit);
    },

    async findDelivery(
      projectId,
      deliveryId,
    ): Promise<WebhookDeliveryRecord | null> {
      const [row] = await db
        .select(deliveryColumns)
        .from(webhookDeliveries)
        .innerJoin(
          webhookEndpoints,
          eq(webhookEndpoints.id, webhookDeliveries.endpointId),
        )
        .where(
          and(
            eq(webhookDeliveries.id, deliveryId),
            eq(webhookEndpoints.projectId, projectId),
          ),
        )
        .limit(1);

      return row ?? null;
    },

    async requeueFailedDelivery(
      projectId,
      deliveryId,
      nextAttemptAt,
    ): Promise<WebhookDeliveryRecord | null> {
      const [row] = await db
        .update(webhookDeliveries)
        .set({ status: "pending", attempts: 0, nextAttemptAt })
        .where(
          and(
            eq(webhookDeliveries.id, deliveryId),
            eq(webhookDeliveries.status, "failed"),
            inArray(
              webhookDeliveries.endpointId,
              db
                .select({ id: webhookEndpoints.id })
                .from(webhookEndpoints)
                .where(eq(webhookEndpoints.projectId, projectId)),
            ),
          ),
        )
        .returning(deliveryColumns);

      return row ?? null;
    },
  };
}

// ---------------------------------------------------------------------------
// Delivery worker store
// ---------------------------------------------------------------------------

export interface WebhookDeliveryStoreOptions {
  /** Opens webhook signing secrets at rest (see `lib/key-provider.ts`). */
  keyProvider: KeyProvider;
  /**
   * How long a claimed delivery is reserved for. Implemented by pushing
   * `next_attempt_at` this far out inside the claiming transaction, so a worker
   * that crashes mid-attempt has its rows re-attempted once the lease lapses
   * rather than stranding them. Must exceed the delivery timeout.
   */
  leaseMs: number;
  onError?: (message: string, context: Record<string, unknown>) => void;
}

export function createWebhookDeliveryStore(
  db: CoreDatabase,
  options: WebhookDeliveryStoreOptions,
): WebhookDeliveryRepository {
  const onError =
    options.onError ??
    ((message, context) => {
      console.error(message, context);
    });

  /** Decrypt an endpoint's currently-valid secrets, newest generation first. */
  async function loadSecrets(
    endpointIds: string[],
    now: Date,
  ): Promise<Map<string, string[]>> {
    const byEndpoint = new Map<string, string[]>();
    if (endpointIds.length === 0) {
      return byEndpoint;
    }

    const rows = await db
      .select({
        endpointId: webhookEndpointSecrets.endpointId,
        secret: webhookEndpointSecrets.secret,
      })
      .from(webhookEndpointSecrets)
      .where(
        and(
          inArray(webhookEndpointSecrets.endpointId, endpointIds),
          // A rotation's superseded generation keeps signing until it lapses.
          or(
            isNull(webhookEndpointSecrets.expiresAt),
            gt(webhookEndpointSecrets.expiresAt, now),
          ),
        ),
      )
      .orderBy(desc(webhookEndpointSecrets.createdAt));

    for (const row of rows) {
      let plaintext: Uint8Array;
      try {
        plaintext = await options.keyProvider.open(
          decodeSecretColumn(row.secret),
        );
      } catch (error) {
        // A secret encrypted under a retired master key must not take the whole
        // batch down; the delivery surfaces as "no usable signing secret".
        onError("Unable to decrypt a webhook signing secret", {
          endpointId: row.endpointId,
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
        continue;
      }
      try {
        const secrets = byEndpoint.get(row.endpointId) ?? [];
        secrets.push(new TextDecoder().decode(plaintext));
        byEndpoint.set(row.endpointId, secrets);
      } finally {
        plaintext.fill(0);
      }
    }
    return byEndpoint;
  }

  return {
    async claimDue(limit, now): Promise<DueWebhookDelivery[]> {
      const claimed = await db.transaction(async (tx) => {
        const rows = await tx
          .select({
            id: webhookDeliveries.id,
            endpointId: webhookDeliveries.endpointId,
            eventType: webhookDeliveries.eventType,
            payload: webhookDeliveries.payload,
            attempts: webhookDeliveries.attempts,
            url: webhookEndpoints.url,
          })
          .from(webhookDeliveries)
          .innerJoin(
            webhookEndpoints,
            eq(webhookEndpoints.id, webhookDeliveries.endpointId),
          )
          .where(
            and(
              eq(webhookDeliveries.status, "pending"),
              lte(webhookDeliveries.nextAttemptAt, now),
              // A disabled endpoint stops receiving; its pending rows simply
              // stay pending rather than being deleted, preserving the evidence.
              eq(webhookEndpoints.active, true),
            ),
          )
          .orderBy(asc(webhookDeliveries.nextAttemptAt))
          .limit(limit)
          // SKIP LOCKED is the concurrency control: several workers can claim
          // disjoint batches from the same outbox without coordination.
          .for("update", { of: webhookDeliveries, skipLocked: true });

        if (rows.length > 0) {
          await tx
            .update(webhookDeliveries)
            .set({ nextAttemptAt: new Date(now.getTime() + options.leaseMs) })
            .where(
              inArray(
                webhookDeliveries.id,
                rows.map((row) => row.id),
              ),
            );
        }
        return rows;
      });

      const secrets = await loadSecrets(
        [...new Set(claimed.map((row) => row.endpointId))],
        now,
      );

      return claimed.map((row) => ({
        id: row.id,
        endpointId: row.endpointId,
        url: row.url,
        eventType: row.eventType,
        payload: row.payload,
        attempts: row.attempts,
        secrets: secrets.get(row.endpointId) ?? [],
      }));
    },

    async markDelivered(id, record): Promise<void> {
      await db.transaction(async (tx) => {
        const [row] = await tx
          .update(webhookDeliveries)
          .set({
            status: "delivered",
            deliveredAt: record.deliveredAt,
            ...attemptValues(record),
          })
          .where(eq(webhookDeliveries.id, id))
          .returning({ endpointId: webhookDeliveries.endpointId });

        // A success ends the streak, so the next outage is announced again.
        if (row) {
          await tx
            .update(webhookEndpoints)
            .set({ failingSince: null })
            .where(
              and(
                eq(webhookEndpoints.id, row.endpointId),
                isNotNull(webhookEndpoints.failingSince),
              ),
            );
        }
      });
    },

    async scheduleRetry(id, record): Promise<void> {
      await db
        .update(webhookDeliveries)
        .set({
          status: "pending",
          nextAttemptAt: record.nextAttemptAt,
          ...attemptValues(record),
        })
        .where(eq(webhookDeliveries.id, id));
    },

    async markFailed(id, record): Promise<void> {
      await db.transaction(async (tx) => {
        const [failed] = await tx
          .update(webhookDeliveries)
          .set({ status: "failed", ...attemptValues(record) })
          .where(eq(webhookDeliveries.id, id))
          .returning({
            endpointId: webhookDeliveries.endpointId,
            eventType: webhookDeliveries.eventType,
          });
        if (!failed) return;

        // Conditional on `failing_since IS NULL`: only the delivery that
        // turns a healthy endpoint into a failing one announces it, and two
        // workers failing deliveries to the same endpoint at once cannot
        // both win this row.
        const [stamped] = await tx
          .update(webhookEndpoints)
          .set({ failingSince: record.failedAt })
          .where(
            and(
              eq(webhookEndpoints.id, failed.endpointId),
              isNull(webhookEndpoints.failingSince),
            ),
          )
          .returning({
            id: webhookEndpoints.id,
            projectId: webhookEndpoints.projectId,
            url: webhookEndpoints.url,
          });
        if (!stamped) return;

        const [project] = await tx
          .select({ environment: projects.environment })
          .from(projects)
          .where(eq(projects.id, stamped.projectId));
        const recipients = await tx
          .select({ id: webhookEndpoints.id })
          .from(webhookEndpoints)
          .where(
            and(
              eq(webhookEndpoints.projectId, stamped.projectId),
              eq(webhookEndpoints.active, true),
              ne(webhookEndpoints.id, stamped.id),
            ),
          );
        if (!project || recipients.length === 0) return;

        await tx.insert(webhookDeliveries).values(
          recipients.map((recipient) => {
            const deliveryId = crypto.randomUUID();
            return {
              id: deliveryId,
              endpointId: recipient.id,
              eventType: WEBHOOK_ENDPOINT_FAILING_TYPE,
              payload: buildEndpointFailingPayload({
                deliveryId,
                environment: project.environment,
                endpoint: { id: stamped.id, url: stamped.url },
                failingSince: record.failedAt,
                failedDelivery: {
                  id,
                  eventType: failed.eventType,
                  lastStatusCode: record.statusCode,
                  lastError: record.error,
                },
              }),
            };
          }),
        );
      });
    },
  };
}

/** The bookkeeping columns every attempt writes. Never touches payload/identity. */
function attemptValues(record: WebhookAttemptRecord) {
  return {
    attempts: record.attempts,
    lastStatusCode: record.statusCode,
    lastResponseSample: record.responseSample,
    lastError: record.error,
    lastDurationMs: record.durationMs,
  };
}
