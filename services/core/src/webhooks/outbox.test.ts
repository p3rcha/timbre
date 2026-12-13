import { describe, expect, test } from "bun:test";

import {
  WEBHOOK_ENDPOINT_FAILING_TYPE,
  WEBHOOK_PAYLOAD_VERSION,
  WEBHOOK_TYPES,
  buildEndpointFailingPayload,
  buildWebhookPayload,
  enqueueInvoiceWebhooks,
  sanitizeWebhookDetail,
  webhookTypeForEvent,
  type InvoiceWebhookEvent,
  type NewWebhookDelivery,
  type WebhookInvoiceSnapshot,
  type WebhookOutboxWriter,
} from "./outbox";

/**
 * Unit tests for the outbox record BUILDER. The atomicity claim it exists to
 * support (one transaction holding both the `electronic_invoice_events` row and
 * its `webhook_deliveries` rows) is a property of Postgres, so it is proven in
 * `outbox.integration.test.ts` against a real database instead.
 */

const INVOICE: WebhookInvoiceSnapshot = {
  id: "11111111-1111-4111-8111-111111111111",
  projectId: "22222222-2222-4222-8222-222222222222",
  environment: "sandbox",
  documentType: "FE",
  clave: "50601072600310112345600100001010000000001112345678",
  numeroConsecutivo: "00100001010000000001",
  totalComprobante: "11300.00000",
  currency: "CRC",
};

const EVENT: InvoiceWebhookEvent = {
  eventId: "33333333-3333-4333-8333-333333333333",
  eventType: "accepted",
  fromStatus: "processing",
  toStatus: "accepted",
  occurredAt: new Date("2026-07-25T18:00:00.000Z"),
  detail: { state: "aceptado" },
};

function writer(endpointIds: string[]): WebhookOutboxWriter & {
  inserted: NewWebhookDelivery[][];
} {
  const inserted: NewWebhookDelivery[][] = [];
  return {
    inserted,
    async listActiveEndpointIds() {
      return endpointIds;
    },
    async insertDeliveries(deliveries) {
      inserted.push(deliveries);
    },
  };
}

/** Deterministic id source, so payload bytes are byte-comparable across runs. */
function sequentialIds(): () => string {
  let next = 0;
  return () => {
    next += 1;
    return `dddddddd-0000-4000-8000-00000000000${next}`;
  };
}

describe("webhookTypeForEvent", () => {
  test("maps every terminal fiscal verdict to a public webhook type", () => {
    expect(webhookTypeForEvent("accepted")).toBe("invoice.accepted");
    expect(webhookTypeForEvent("rejected")).toBe("invoice.rejected");
    expect(webhookTypeForEvent("permanent_error")).toBe(
      "invoice.permanent_error",
    );
  });

  test("maps the two selected non-terminal milestones", () => {
    expect(webhookTypeForEvent("finalized")).toBe("invoice.finalized");
    expect(webhookTypeForEvent("processing")).toBe("invoice.processing");
  });

  test("ignores internal bookkeeping events", () => {
    // These fire many times per invoice and describe Timbre's own mechanics,
    // not a fiscal fact a consumer can act on.
    for (const eventType of [
      "created",
      "queued",
      "generated",
      "signed",
      "submission_started",
      "poll_scheduled",
      "retry_scheduled",
      "retry_resumed",
      "artifact_downloaded",
    ]) {
      expect(webhookTypeForEvent(eventType)).toBeNull();
    }
  });
});

describe("buildWebhookPayload", () => {
  test("produces canonical bytes with recursively sorted keys", () => {
    const payload = buildWebhookPayload({
      deliveryId: "dddddddd-0000-4000-8000-000000000001",
      type: "invoice.accepted",
      invoice: INVOICE,
      event: EVENT,
    });

    // Canonical form: no whitespace, keys sorted at every level. Byte-exact,
    // because this string is precisely what the HMAC covers.
    expect(payload).toBe(
      '{"data":{"clave":"50601072600310112345600100001010000000001112345678",' +
        '"currency":"CRC","detail":{"state":"aceptado"},' +
        '"documentType":"FE","environment":"sandbox",' +
        '"eventId":"33333333-3333-4333-8333-333333333333",' +
        '"eventType":"accepted",' +
        '"invoiceId":"11111111-1111-4111-8111-111111111111",' +
        '"numeroConsecutivo":"00100001010000000001",' +
        '"occurredAt":"2026-07-25T18:00:00.000Z",' +
        '"previousStatus":"processing","status":"accepted",' +
        '"totalComprobante":"11300.00000"},' +
        '"environment":"sandbox",' +
        '"id":"dddddddd-0000-4000-8000-000000000001",' +
        `"specVersion":${WEBHOOK_PAYLOAD_VERSION},` +
        '"type":"invoice.accepted"}',
    );
  });

  test("is byte-stable when the same event is rebuilt", () => {
    const first = buildWebhookPayload({
      deliveryId: "dddddddd-0000-4000-8000-000000000001",
      type: "invoice.accepted",
      invoice: INVOICE,
      event: EVENT,
    });
    const second = buildWebhookPayload({
      deliveryId: "dddddddd-0000-4000-8000-000000000001",
      type: "invoice.accepted",
      invoice: { ...INVOICE },
      event: { ...EVENT, detail: { state: "aceptado" } },
    });

    expect(second).toBe(first);
  });

  test("carries null rather than omitting unset fiscal fields", () => {
    const payload = JSON.parse(
      buildWebhookPayload({
        deliveryId: "dddddddd-0000-4000-8000-000000000001",
        type: "invoice.finalized",
        invoice: {
          ...INVOICE,
          clave: null,
          numeroConsecutivo: null,
          totalComprobante: null,
          currency: null,
        },
        event: { ...EVENT, eventType: "finalized", detail: undefined },
      }),
    );

    expect(payload.data.clave).toBeNull();
    expect(payload.data.currency).toBeNull();
    expect(payload.data.detail).toBeNull();
  });

  test("never includes receiver identification or any other payload snapshot", () => {
    const payload = buildWebhookPayload({
      deliveryId: "dddddddd-0000-4000-8000-000000000001",
      type: "invoice.accepted",
      invoice: INVOICE,
      event: {
        ...EVENT,
        // A hostile/verbose detail must not become a data-exfiltration channel.
        detail: { receptor: { numero: "3101999999" }, state: "aceptado" },
      },
    });

    expect(payload).not.toContain("3101999999");
    expect(payload).not.toContain("receptor");
  });
});

describe("sanitizeWebhookDetail", () => {
  test("keeps only the known-safe detail keys the state machine writes", () => {
    expect(
      sanitizeWebhookDetail({
        stage: "submit",
        reason: "retry budget exhausted",
        state: "procesando",
        attempts: 3,
        pollAttempts: 7,
        delayMs: 1_000,
        artifact: "signed_xml",
        reused: false,
        clave: "5060107260031011234560010000101000000000111234567",
        secretPin: "1234",
      }),
    ).toEqual({
      stage: "submit",
      reason: "retry budget exhausted",
      state: "procesando",
      attempts: 3,
      pollAttempts: 7,
      delayMs: 1_000,
      artifact: "signed_xml",
      reused: false,
      clave: "5060107260031011234560010000101000000000111234567",
    });
  });

  test("truncates a long string value", () => {
    const sanitized = sanitizeWebhookDetail({ reason: "x".repeat(1_000) }) as {
      reason: string;
    };

    expect(sanitized.reason.length).toBeLessThanOrEqual(520);
    expect(sanitized.reason.endsWith("...[truncated]")).toBe(true);
  });

  test("returns null for a non-object, empty, or absent detail", () => {
    expect(sanitizeWebhookDetail(undefined)).toBeNull();
    expect(sanitizeWebhookDetail(null)).toBeNull();
    expect(sanitizeWebhookDetail("a string")).toBeNull();
    expect(sanitizeWebhookDetail({ unknownKey: 1 })).toBeNull();
  });
});

describe("enqueueInvoiceWebhooks", () => {
  test("creates one delivery per active endpoint, each with its own id", async () => {
    const target = writer(["endpoint-a", "endpoint-b"]);

    const deliveries = await enqueueInvoiceWebhooks(
      target,
      { invoice: INVOICE, event: EVENT },
      { newId: sequentialIds() },
    );

    expect(deliveries).toHaveLength(2);
    expect(deliveries.map((delivery) => delivery.endpointId)).toEqual([
      "endpoint-a",
      "endpoint-b",
    ]);
    expect(new Set(deliveries.map((delivery) => delivery.id)).size).toBe(2);
    for (const delivery of deliveries) {
      expect(delivery.invoiceId).toBe(INVOICE.id);
      expect(delivery.eventId).toBe(EVENT.eventId);
      expect(delivery.eventType).toBe("invoice.accepted");
      // Each payload names its own delivery id, so a consumer can deduplicate
      // on the body alone.
      expect(JSON.parse(delivery.payload).id).toBe(delivery.id);
    }
    expect(target.inserted).toEqual([deliveries]);
  });

  test("writes nothing for an event type that is not published", async () => {
    const target = writer(["endpoint-a"]);

    const deliveries = await enqueueInvoiceWebhooks(target, {
      invoice: INVOICE,
      event: { ...EVENT, eventType: "poll_scheduled" },
    });

    expect(deliveries).toEqual([]);
    expect(target.inserted).toEqual([]);
  });

  test("writes nothing when the project has no active endpoint", async () => {
    const target = writer([]);

    const deliveries = await enqueueInvoiceWebhooks(target, {
      invoice: INVOICE,
      event: EVENT,
    });

    expect(deliveries).toEqual([]);
    expect(target.inserted).toEqual([]);
  });

  test("looks endpoints up by the invoice's own project", async () => {
    const seen: string[] = [];
    const target: WebhookOutboxWriter = {
      async listActiveEndpointIds(projectId) {
        seen.push(projectId);
        return [];
      },
      async insertDeliveries() {},
    };

    await enqueueInvoiceWebhooks(target, { invoice: INVOICE, event: EVENT });

    expect(seen).toEqual([INVOICE.projectId]);
  });
});

describe("buildEndpointFailingPayload", () => {
  const params = {
    deliveryId: "dddddddd-0000-4000-8000-0000000000f1",
    environment: "production" as const,
    endpoint: {
      id: "eeeeeeee-0000-4000-8000-000000000001",
      url: "https://erp.example.cr/hooks",
    },
    failingSince: new Date("2026-10-02T12:00:00.000Z"),
    failedDelivery: {
      id: "dddddddd-0000-4000-8000-000000000001",
      eventType: "invoice.accepted",
      lastStatusCode: 503,
      lastError: "endpoint responded with HTTP 503",
    },
  };

  test("is a versioned envelope naming the endpoint and the delivery that gave up", () => {
    const payload = JSON.parse(buildEndpointFailingPayload(params));

    expect(payload).toEqual({
      specVersion: 1,
      id: params.deliveryId,
      type: "webhook_endpoint.failing",
      environment: "production",
      data: {
        endpointId: params.endpoint.id,
        url: params.endpoint.url,
        failingSince: "2026-10-02T12:00:00.000Z",
        failedDeliveryId: params.failedDelivery.id,
        failedEventType: "invoice.accepted",
        lastStatusCode: 503,
        lastError: "endpoint responded with HTTP 503",
      },
    });
  });

  test("bounds the error text it forwards", () => {
    const payload = JSON.parse(
      buildEndpointFailingPayload({
        ...params,
        failedDelivery: { ...params.failedDelivery, lastError: "x".repeat(2_000) },
      }),
    );

    expect(payload.data.lastError.length).toBeLessThan(600);
  });

  test("is a published type", () => {
    expect(WEBHOOK_TYPES).toContain(WEBHOOK_ENDPOINT_FAILING_TYPE);
  });
});
