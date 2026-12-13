import type { Environment } from "../issuers/schemas";
import type { TimbreDocumentType } from "../fiscal/numbering";
import type { InvoiceStatus } from "../invoices/service";
import { canonicalJson } from "../lib/canonical-json";

/**
 * The webhook OUTBOX: turning an invoice lifecycle event into durable
 * delivery records.
 *
 * The design rule this module exists to enforce is that a notification is owed
 * the moment the fiscal fact is committed. Callers invoke
 * {@link enqueueInvoiceWebhooks} with a writer bound to the SAME transaction
 * that appended the `electronic_invoice_events` row (see
 * `invoices/repository.ts`), so either both the event and its deliveries commit
 * or neither does. There is no "notify after commit" gap in which a crash could
 * lose an `aceptado`.
 *
 * The inverse coupling is deliberately absent: nothing in this module, or in
 * `delivery.ts`, can write to `electronic_invoices`. A consumer that is down,
 * slow, or returning 500 forever cannot move an accepted invoice off
 * `accepted` — it can only accumulate delivery attempts.
 */

/** Bumped only for a breaking change to the payload envelope. */
export const WEBHOOK_PAYLOAD_VERSION = 1;

/**
 * Invoice event type → public webhook type.
 *
 * Terminal fiscal verdicts plus two selected non-terminal milestones. Everything
 * else the state machine appends (`generated`, `signed`, `submission_started`,
 * `poll_scheduled`, `retry_scheduled`, …) describes Timbre's own mechanics, can
 * fire many times per invoice, and is available through
 * `GET /v1/invoices/:id/events` for anyone who wants it. Publishing those as
 * webhooks would spend a consumer's error budget on our implementation detail.
 */
const WEBHOOK_EVENT_TYPES: Readonly<Record<string, string>> = {
  finalized: "invoice.finalized",
  processing: "invoice.processing",
  accepted: "invoice.accepted",
  rejected: "invoice.rejected",
  permanent_error: "invoice.permanent_error",
  // Not fiscal transitions: the representation outbox announcing that the PDF
  // was stored, or that its render budget ran out and none is coming. Both
  // fire at most once per document, so neither spends a consumer's error
  // budget on our mechanics -- and `invoice.accepted` alone cannot say when a
  // PDF exists, because it is sent before the render runs.
  representation_ready: "invoice.representation_ready",
  representation_failed: "invoice.representation_failed",
};

/** The public webhook type for an invoice event, or null when it is not published. */
export function webhookTypeForEvent(eventType: string): string | null {
  return WEBHOOK_EVENT_TYPES[eventType] ?? null;
}

/**
 * Not an invoice event: one of the project's endpoints has a delivery that
 * used up every retry, after succeeding (or never having been tried) before.
 * Sent once per such streak to the project's OTHER active endpoints -- the
 * failing one evidently cannot hear it -- and Timbre Cloud's own endpoint is
 * one of those, which is how its owners get an email. See `store.ts`'s
 * `markFailed`.
 */
export const WEBHOOK_ENDPOINT_FAILING_TYPE = "webhook_endpoint.failing";

/** Every public webhook type, for documentation and endpoint validation. */
export const WEBHOOK_TYPES: readonly string[] = Object.freeze([
  ...Object.values(WEBHOOK_EVENT_TYPES),
  WEBHOOK_ENDPOINT_FAILING_TYPE,
]);

// ---------------------------------------------------------------------------
// Payload
// ---------------------------------------------------------------------------

/** The invoice facts a webhook reports. Relational columns only — never a snapshot. */
export interface WebhookInvoiceSnapshot {
  id: string;
  projectId: string;
  environment: Environment;
  documentType: TimbreDocumentType;
  clave: string | null;
  numeroConsecutivo: string | null;
  totalComprobante: string | null;
  currency: string | null;
}

/**
 * Where to fetch one stored artifact, and the hash to check it against.
 *
 * `url` is a path, not an absolute URL: the engine has no public address of its
 * own -- integrators reach it through a deployment's proxy, which serves the
 * same `/core/v1/...` path -- so only the caller knows the host to prefix.
 * Fetching it needs the project's API key, exactly like any other read.
 */
export interface WebhookArtifactLink {
  type: string;
  url: string;
  sha256: string;
  contentType: string;
}

export interface InvoiceWebhookEvent {
  /** The `electronic_invoice_events` row this delivery reports. */
  eventId: string;
  /** The internal event type (`accepted`, `rejected`, …), not the public one. */
  eventType: string;
  fromStatus: InvoiceStatus | null;
  toStatus: InvoiceStatus | null;
  occurredAt: Date;
  detail?: unknown;
  /** Only on events that announce downloadable files (`representation_ready`). */
  artifacts?: readonly WebhookArtifactLink[];
}

/**
 * Detail keys that may be forwarded to a third party, with the shape the state
 * machine writes them in. An allowlist rather than a denylist: a future event
 * detail cannot leak a field simply because nobody thought to redact it.
 */
const DETAIL_STRING_KEYS = [
  "stage",
  "reason",
  "state",
  "artifact",
  "clave",
  "error",
  "resumeAt",
] as const;
const DETAIL_NUMBER_KEYS = [
  "attempts",
  "pollAttempts",
  "delayMs",
] as const;
const DETAIL_BOOLEAN_KEYS = ["reused"] as const;

/** Upper bound on any single forwarded detail string. */
const MAX_DETAIL_STRING_LENGTH = 500;

function truncate(value: string): string {
  return value.length <= MAX_DETAIL_STRING_LENGTH
    ? value
    : `${value.slice(0, MAX_DETAIL_STRING_LENGTH)}...[truncated]`;
}

/**
 * Project an event detail onto the allowlisted, bounded subset that is safe to
 * send to a customer endpoint. Returns null when nothing survives, so the
 * payload carries an explicit `null` rather than an empty object.
 */
export function sanitizeWebhookDetail(detail: unknown): unknown {
  if (detail === null || typeof detail !== "object" || Array.isArray(detail)) {
    return null;
  }
  const source = detail as Record<string, unknown>;
  const sanitized: Record<string, unknown> = {};

  for (const key of DETAIL_STRING_KEYS) {
    const value = source[key];
    if (typeof value === "string") {
      sanitized[key] = truncate(value);
    }
  }
  for (const key of DETAIL_NUMBER_KEYS) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      sanitized[key] = value;
    }
  }
  for (const key of DETAIL_BOOLEAN_KEYS) {
    const value = source[key];
    if (typeof value === "boolean") {
      sanitized[key] = value;
    }
  }

  return Object.keys(sanitized).length > 0 ? sanitized : null;
}

export interface BuildWebhookPayloadParams {
  /** This delivery's identifier — embedded so the body alone is deduplicable. */
  deliveryId: string;
  /** The public webhook type from {@link webhookTypeForEvent}. */
  type: string;
  invoice: WebhookInvoiceSnapshot;
  event: InvoiceWebhookEvent;
}

/**
 * The exact bytes that are signed and sent. Canonical JSON (sorted keys, no
 * whitespace) so a consumer recomputing the HMAC over the received body arrives
 * at the identical string, and so a retry re-signs byte-identical content.
 */
export function buildWebhookPayload(params: BuildWebhookPayloadParams): string {
  const { deliveryId, type, invoice, event } = params;
  return canonicalJson({
    specVersion: WEBHOOK_PAYLOAD_VERSION,
    id: deliveryId,
    type,
    environment: invoice.environment,
    data: {
      invoiceId: invoice.id,
      eventId: event.eventId,
      eventType: event.eventType,
      status: event.toStatus,
      previousStatus: event.fromStatus,
      documentType: invoice.documentType,
      environment: invoice.environment,
      clave: invoice.clave,
      numeroConsecutivo: invoice.numeroConsecutivo,
      totalComprobante: invoice.totalComprobante,
      currency: invoice.currency,
      occurredAt: event.occurredAt.toISOString(),
      detail: sanitizeWebhookDetail(event.detail),
      // Added only when present, so every payload that predates the field is
      // byte-identical -- the signature covers these exact bytes, and a
      // consumer pinning a fixture should not see it move under them.
      ...(event.artifacts
        ? {
            artifacts: event.artifacts.map((artifact) => ({
              type: artifact.type,
              url: artifact.url,
              sha256: artifact.sha256,
              contentType: artifact.contentType,
            })),
          }
        : {}),
    },
  });
}

export interface BuildEndpointFailingPayloadParams {
  deliveryId: string;
  environment: Environment;
  endpoint: { id: string; url: string };
  /** When the streak began: the moment this delivery gave up. */
  failingSince: Date;
  /** The delivery that used up its retries, as its last attempt left it. */
  failedDelivery: {
    id: string;
    eventType: string;
    lastStatusCode: number | null;
    lastError: string | null;
  };
}

/**
 * The `webhook_endpoint.failing` body, canonical like every other payload.
 * `lastError` is the worker's own description of the last attempt (already
 * redacted of signing secrets, see `delivery.ts`), bounded again here because
 * it now travels to a different endpoint than the one it describes.
 */
export function buildEndpointFailingPayload(
  params: BuildEndpointFailingPayloadParams,
): string {
  return canonicalJson({
    specVersion: WEBHOOK_PAYLOAD_VERSION,
    id: params.deliveryId,
    type: WEBHOOK_ENDPOINT_FAILING_TYPE,
    environment: params.environment,
    data: {
      endpointId: params.endpoint.id,
      url: params.endpoint.url,
      failingSince: params.failingSince.toISOString(),
      failedDeliveryId: params.failedDelivery.id,
      failedEventType: params.failedDelivery.eventType,
      lastStatusCode: params.failedDelivery.lastStatusCode,
      lastError:
        params.failedDelivery.lastError === null
          ? null
          : truncate(params.failedDelivery.lastError),
    },
  });
}

// ---------------------------------------------------------------------------
// Enqueue
// ---------------------------------------------------------------------------

export interface NewWebhookDelivery {
  id: string;
  endpointId: string;
  invoiceId: string;
  eventId: string;
  /** The PUBLIC webhook type, as stored on the delivery row and sent in headers. */
  eventType: string;
  payload: string;
}

/**
 * The two writes enqueueing needs, narrowed to what a Drizzle transaction can
 * satisfy (see `createWebhookOutboxWriter` in `webhooks/store.ts`). Keeping it
 * this small is what lets the outbox be unit-tested without Postgres while the
 * production implementation stays transaction-bound.
 */
export interface WebhookOutboxWriter {
  listActiveEndpointIds(projectId: string): Promise<string[]>;
  insertDeliveries(deliveries: NewWebhookDelivery[]): Promise<void>;
}

export interface EnqueueInvoiceWebhooksParams {
  invoice: WebhookInvoiceSnapshot;
  event: InvoiceWebhookEvent;
}

export interface EnqueueInvoiceWebhooksOptions {
  /** Injectable id source; defaults to `crypto.randomUUID`. */
  newId?: () => string;
}

/**
 * Fan one invoice event out to one pending delivery per active endpoint.
 *
 * Ids are minted here rather than by the database default so the payload can
 * name its own delivery id. Nothing is written when the event is not published
 * or the project has no active endpoint, so the common case costs one indexed
 * SELECT inside the caller's transaction.
 */
export async function enqueueInvoiceWebhooks(
  writer: WebhookOutboxWriter,
  params: EnqueueInvoiceWebhooksParams,
  options: EnqueueInvoiceWebhooksOptions = {},
): Promise<NewWebhookDelivery[]> {
  const type = webhookTypeForEvent(params.event.eventType);
  if (!type) {
    return [];
  }
  const endpointIds = await writer.listActiveEndpointIds(
    params.invoice.projectId,
  );
  if (endpointIds.length === 0) {
    return [];
  }
  const newId = options.newId ?? (() => crypto.randomUUID());

  const deliveries = endpointIds.map((endpointId) => {
    const id = newId();
    return {
      id,
      endpointId,
      invoiceId: params.invoice.id,
      eventId: params.event.eventId,
      eventType: type,
      payload: buildWebhookPayload({
        deliveryId: id,
        type,
        invoice: params.invoice,
        event: params.event,
      }),
    };
  });

  await writer.insertDeliveries(deliveries);
  return deliveries;
}
