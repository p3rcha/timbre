import { eq } from "drizzle-orm";

import { electronicInvoiceEvents, electronicInvoices } from "../db/schema";
import type { NumberingTransaction } from "../fiscal/numbering";
import {
  enqueueInvoiceWebhooks,
  webhookTypeForEvent,
  type WebhookArtifactLink,
  type WebhookInvoiceSnapshot,
} from "../webhooks/outbox";
import { createWebhookOutboxWriter } from "../webhooks/store";
import type { StoredInvoice } from "./service";

/**
 * Appending to an invoice's event log, and fanning a published event out to
 * webhook deliveries, as ONE write.
 *
 * It lives in its own module because two writers need it and must not drift:
 * the fiscal state machine (`invoices/repository.ts`) and the representation
 * outbox (`representation/store.ts`), which announces a stored PDF. Had the
 * render store grown its own copy, a change to how events are published would
 * have had to be made twice, and the one that was missed would send a webhook
 * the log does not record -- or record an event no subscriber hears about.
 */

/**
 * Append one lifecycle event and, when that event is published as a webhook, its
 * outbox rows — both inside the caller's transaction.
 *
 * This is the single place the atomicity guarantee lives: an invoice cannot reach
 * a terminal fiscal state without the corresponding `webhook_deliveries` rows
 * being committed by the same COMMIT, and a rolled-back transition leaves
 * neither. `webhookInvoice` is omitted by callers whose event is never published
 * (`created`, `queued`), so the common path costs no extra query.
 *
 * `artifacts` rides only on events that announce downloadable files; every
 * other event's payload is byte-for-byte what it was before the field existed.
 */
export async function appendInvoiceEvent(
  tx: NumberingTransaction,
  invoiceId: string,
  event: {
    type: string;
    fromStatus: StoredInvoice["status"] | null;
    toStatus: StoredInvoice["status"] | null;
    detail?: unknown;
  },
  webhookInvoice?: WebhookInvoiceSnapshot,
  artifacts?: readonly WebhookArtifactLink[],
): Promise<void> {
  const [inserted] = await tx
    .insert(electronicInvoiceEvents)
    .values({
      invoiceId,
      eventType: event.type,
      fromStatus: event.fromStatus,
      toStatus: event.toStatus,
      detail: (event.detail ?? null) as never,
    })
    .returning({
      id: electronicInvoiceEvents.id,
      createdAt: electronicInvoiceEvents.createdAt,
    });

  if (!inserted) {
    throw new Error("Invoice event insert returned no row");
  }
  if (!webhookInvoice || !webhookTypeForEvent(event.type)) {
    return;
  }
  await enqueueInvoiceWebhooks(createWebhookOutboxWriter(tx), {
    invoice: webhookInvoice,
    event: {
      eventId: inserted.id,
      eventType: event.type,
      fromStatus: event.fromStatus,
      toStatus: event.toStatus,
      occurredAt: inserted.createdAt,
      detail: event.detail,
      ...(artifacts ? { artifacts } : {}),
    },
  });
}

/**
 * The relational facts a webhook reports about one invoice, read on the
 * caller's transaction. For a writer that, unlike the state machine, does not
 * already hold them from a RETURNING clause. Null when the invoice is gone.
 */
export async function loadWebhookInvoice(
  tx: NumberingTransaction,
  invoiceId: string,
): Promise<WebhookInvoiceSnapshot | null> {
  const [row] = await tx
    .select({
      id: electronicInvoices.id,
      projectId: electronicInvoices.projectId,
      environment: electronicInvoices.environment,
      documentType: electronicInvoices.documentType,
      clave: electronicInvoices.clave,
      numeroConsecutivo: electronicInvoices.numeroConsecutivo,
      totalComprobante: electronicInvoices.totalComprobante,
      currency: electronicInvoices.currency,
    })
    .from(electronicInvoices)
    .where(eq(electronicInvoices.id, invoiceId))
    .limit(1);

  return row ?? null;
}
