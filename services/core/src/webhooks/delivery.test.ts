import { describe, expect, test } from "bun:test";

import { UnsafeWebhookAddressError } from "./address-policy";
import {
  WEBHOOK_DELIVERY_ID_HEADER,
  WEBHOOK_EVENT_TYPE_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  buildWebhookSignatureHeader,
  computeWebhookBackoffMs,
  createWebhookDeliveryRunner,
  defaultWebhookFetch,
  signWebhookPayload,
  verifyWebhookSignature,
  webhookSigningString,
  type DueWebhookDelivery,
  type WebhookDeliveryPolicy,
  type WebhookDeliveryRepository,
  type WebhookFetch,
} from "./delivery";

/**
 * Webhook signing and at-least-once delivery.
 *
 * The two properties these tests exist to pin down:
 *
 * 1. A consumer can verify authenticity and reject a replay using only the
 *    documented header, the received body, and a shared secret — including
 *    during a secret rotation, when it may hold either generation.
 * 2. Delivery is at-least-once and BOUNDED, and it is structurally incapable of
 *    touching invoice fiscal state: the repository port below has no invoice
 *    write at all, so a consumer that 500s forever can only accumulate delivery
 *    attempts.
 */

const DELIVERY_ID = "dddddddd-0000-4000-8000-000000000001";
const PAYLOAD =
  '{"data":{"invoiceId":"11111111-1111-4111-8111-111111111111","status":"accepted"},"id":"dddddddd-0000-4000-8000-000000000001","type":"invoice.accepted"}';
const CURRENT_SECRET = "whsec_current_0123456789abcdef";
const PREVIOUS_SECRET = "whsec_previous_fedcba9876543210";
const NOW = new Date("2026-07-25T18:00:00.000Z");
const TIMESTAMP_SECONDS = Math.floor(NOW.getTime() / 1_000);

function policy(
  overrides: Partial<WebhookDeliveryPolicy> = {},
): WebhookDeliveryPolicy {
  return {
    maxAttempts: 3,
    backoffMs: 1_000,
    maxBackoffMs: 60_000,
    // Zero jitter keeps the scheduled instants exactly assertable; the jitter
    // arithmetic itself is covered by `computeWebhookBackoffMs` below.
    jitterRatio: 0,
    timeoutMs: 5_000,
    batchSize: 10,
    allowLoopbackHttp: false,
    ...overrides,
  };
}

function dueDelivery(
  overrides: Partial<DueWebhookDelivery> = {},
): DueWebhookDelivery {
  return {
    id: DELIVERY_ID,
    endpointId: "eeeeeeee-0000-4000-8000-000000000001",
    url: "https://consumer.example/hooks/timbre",
    eventType: "invoice.accepted",
    payload: PAYLOAD,
    attempts: 0,
    secrets: [CURRENT_SECRET],
    ...overrides,
  };
}

interface RecordedCall {
  kind: "delivered" | "retry" | "failed";
  id: string;
  record: Record<string, unknown>;
}

function repository(due: DueWebhookDelivery[]): WebhookDeliveryRepository & {
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  return {
    calls,
    async claimDue() {
      return due;
    },
    async markDelivered(id, record) {
      calls.push({ kind: "delivered", id, record: { ...record } });
    },
    async scheduleRetry(id, record) {
      calls.push({ kind: "retry", id, record: { ...record } });
    },
    async markFailed(id, record) {
      calls.push({ kind: "failed", id, record: { ...record } });
    },
  };
}

interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function fetcher(
  responder: (request: RecordedRequest) => Promise<{
    status: number;
    body?: string;
  }>,
): { fetch: WebhookFetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  return {
    requests,
    fetch: async (url, init) => {
      const request = { url, headers: init.headers, body: init.body };
      requests.push(request);
      const { status, body } = await responder(request);
      return { status, text: async () => body ?? "" };
    },
  };
}

function headerFor(secrets: readonly string[], at: Date = NOW): string {
  return buildWebhookSignatureHeader(
    {
      deliveryId: DELIVERY_ID,
      timestampSeconds: Math.floor(at.getTime() / 1_000),
      payload: PAYLOAD,
    },
    secrets,
  );
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

describe("webhookSigningString", () => {
  test("binds the scheme, delivery id, timestamp and body together", () => {
    expect(
      webhookSigningString({
        deliveryId: DELIVERY_ID,
        timestampSeconds: TIMESTAMP_SECONDS,
        payload: PAYLOAD,
      }),
    ).toBe(`v1:${DELIVERY_ID}:${TIMESTAMP_SECONDS}:${PAYLOAD}`);
  });
});

describe("signWebhookPayload", () => {
  test("is a deterministic lowercase hex HMAC-SHA-256", () => {
    const input = {
      deliveryId: DELIVERY_ID,
      timestampSeconds: TIMESTAMP_SECONDS,
      payload: PAYLOAD,
    };
    const signature = signWebhookPayload(input, CURRENT_SECRET);

    expect(signature).toMatch(/^[0-9a-f]{64}$/);
    expect(signWebhookPayload(input, CURRENT_SECRET)).toBe(signature);
    expect(signWebhookPayload(input, PREVIOUS_SECRET)).not.toBe(signature);
  });

  test("changes when any bound field changes", () => {
    const base = {
      deliveryId: DELIVERY_ID,
      timestampSeconds: TIMESTAMP_SECONDS,
      payload: PAYLOAD,
    };
    const signature = signWebhookPayload(base, CURRENT_SECRET);

    expect(
      signWebhookPayload({ ...base, timestampSeconds: TIMESTAMP_SECONDS + 1 }, CURRENT_SECRET),
    ).not.toBe(signature);
    expect(
      signWebhookPayload({ ...base, deliveryId: "dddddddd-0000-4000-8000-000000000002" }, CURRENT_SECRET),
    ).not.toBe(signature);
    expect(
      signWebhookPayload({ ...base, payload: `${PAYLOAD} ` }, CURRENT_SECRET),
    ).not.toBe(signature);
  });
});

describe("buildWebhookSignatureHeader", () => {
  test("carries the timestamp once and one v1 signature per active secret", () => {
    const header = headerFor([CURRENT_SECRET, PREVIOUS_SECRET]);
    const parts = header.split(",");

    expect(parts[0]).toBe(`t=${TIMESTAMP_SECONDS}`);
    expect(parts).toHaveLength(3);
    expect(parts.slice(1)).toEqual([
      `v1=${signWebhookPayload({ deliveryId: DELIVERY_ID, timestampSeconds: TIMESTAMP_SECONDS, payload: PAYLOAD }, CURRENT_SECRET)}`,
      `v1=${signWebhookPayload({ deliveryId: DELIVERY_ID, timestampSeconds: TIMESTAMP_SECONDS, payload: PAYLOAD }, PREVIOUS_SECRET)}`,
    ]);
  });

  test("refuses to sign with no secret at all", () => {
    expect(() => headerFor([])).toThrow(/at least one secret/i);
  });
});

// ---------------------------------------------------------------------------
// Verification (the procedure a consumer implements)
// ---------------------------------------------------------------------------

describe("verifyWebhookSignature", () => {
  const verify = (overrides: Record<string, unknown> = {}) =>
    verifyWebhookSignature({
      header: headerFor([CURRENT_SECRET]),
      deliveryId: DELIVERY_ID,
      payload: PAYLOAD,
      secrets: [CURRENT_SECRET],
      toleranceSeconds: 300,
      now: NOW,
      ...overrides,
    });

  test("accepts a signature produced for the same bytes", () => {
    expect(verify()).toEqual({ valid: true });
  });

  test("accepts either generation while a rotation overlaps", () => {
    // Timbre signs with both secrets; a consumer that has rolled out only one
    // of them must still verify.
    const header = headerFor([PREVIOUS_SECRET, CURRENT_SECRET]);

    expect(verify({ header, secrets: [CURRENT_SECRET] })).toEqual({
      valid: true,
    });
    expect(verify({ header, secrets: [PREVIOUS_SECRET] })).toEqual({
      valid: true,
    });
  });

  test("rejects a body that was tampered with in flight", () => {
    expect(verify({ payload: `${PAYLOAD}\n` })).toEqual({
      valid: false,
      reason: "no_matching_signature",
    });
  });

  test("rejects a signature made with an unrelated secret", () => {
    expect(verify({ secrets: ["whsec_not_ours"] })).toEqual({
      valid: false,
      reason: "no_matching_signature",
    });
  });

  test("rejects a valid signature replayed against a different delivery id", () => {
    expect(verify({ deliveryId: "dddddddd-0000-4000-8000-00000000ffff" })).toEqual(
      { valid: false, reason: "no_matching_signature" },
    );
  });

  test("rejects a stale timestamp outside the tolerance window (replay)", () => {
    const stale = new Date(NOW.getTime() - 10 * 60_000);

    expect(verify({ header: headerFor([CURRENT_SECRET], stale) })).toEqual({
      valid: false,
      reason: "timestamp_outside_tolerance",
    });
  });

  test("rejects a timestamp too far in the future (clock-skew abuse)", () => {
    const ahead = new Date(NOW.getTime() + 10 * 60_000);

    expect(verify({ header: headerFor([CURRENT_SECRET], ahead) })).toEqual({
      valid: false,
      reason: "timestamp_outside_tolerance",
    });
  });

  test("accepts a timestamp inside the tolerance window", () => {
    const recent = new Date(NOW.getTime() - 4 * 60_000);

    expect(verify({ header: headerFor([CURRENT_SECRET], recent) })).toEqual({
      valid: true,
    });
  });

  test("rejects a malformed or scheme-less header rather than guessing", () => {
    expect(verify({ header: "" })).toEqual({
      valid: false,
      reason: "malformed_header",
    });
    expect(verify({ header: "garbage" })).toEqual({
      valid: false,
      reason: "malformed_header",
    });
    expect(verify({ header: `t=${TIMESTAMP_SECONDS}` })).toEqual({
      valid: false,
      reason: "malformed_header",
    });
    expect(verify({ header: `t=${TIMESTAMP_SECONDS},v9=abcdef` })).toEqual({
      valid: false,
      reason: "unsupported_scheme",
    });
    expect(verify({ header: `t=not-a-number,v1=abcdef` })).toEqual({
      valid: false,
      reason: "malformed_header",
    });
  });

  test("rejects when the verifier holds no secret", () => {
    expect(verify({ secrets: [] })).toEqual({
      valid: false,
      reason: "no_matching_signature",
    });
  });
});

// ---------------------------------------------------------------------------
// Backoff
// ---------------------------------------------------------------------------

describe("computeWebhookBackoffMs", () => {
  test("doubles per attempt and is capped", () => {
    const settings = { backoffMs: 1_000, maxBackoffMs: 5_000, jitterRatio: 0 };

    expect(computeWebhookBackoffMs(1, settings, () => 0)).toBe(1_000);
    expect(computeWebhookBackoffMs(2, settings, () => 0)).toBe(2_000);
    expect(computeWebhookBackoffMs(3, settings, () => 0)).toBe(4_000);
    expect(computeWebhookBackoffMs(4, settings, () => 0)).toBe(5_000);
    expect(computeWebhookBackoffMs(40, settings, () => 0)).toBe(5_000);
  });

  test("jitter only ever shortens the nominal delay", () => {
    const settings = { backoffMs: 1_000, maxBackoffMs: 60_000, jitterRatio: 0.5 };

    expect(computeWebhookBackoffMs(1, settings, () => 0)).toBe(500);
    expect(computeWebhookBackoffMs(1, settings, () => 1)).toBe(1_000);
  });
});

// ---------------------------------------------------------------------------
// The delivery runner
// ---------------------------------------------------------------------------

describe("createWebhookDeliveryRunner", () => {
  test("POSTs the exact payload bytes with the documented headers", async () => {
    const store = repository([dueDelivery({ secrets: [CURRENT_SECRET, PREVIOUS_SECRET] })]);
    const http = fetcher(async () => ({ status: 200, body: "ok" }));

    await createWebhookDeliveryRunner({
      repository: store,
      policy: policy(),
      checkAddress: async () => {},
      fetch: http.fetch,
      now: () => NOW,
      random: () => 0,
    })();

    expect(http.requests).toHaveLength(1);
    const request = http.requests[0]!;
    expect(request.url).toBe("https://consumer.example/hooks/timbre");
    // Byte-identical to the stored payload: the signature covers these bytes.
    expect(request.body).toBe(PAYLOAD);
    expect(request.headers["Content-Type"]).toBe("application/json");
    expect(request.headers[WEBHOOK_DELIVERY_ID_HEADER]).toBe(DELIVERY_ID);
    expect(request.headers[WEBHOOK_EVENT_TYPE_HEADER]).toBe("invoice.accepted");
    expect(
      verifyWebhookSignature({
        header: request.headers[WEBHOOK_SIGNATURE_HEADER] ?? "",
        deliveryId: DELIVERY_ID,
        payload: request.body,
        secrets: [PREVIOUS_SECRET],
        toleranceSeconds: 300,
        now: NOW,
      }),
    ).toEqual({ valid: true });
  });

  test("marks a 2xx response delivered, with evidence", async () => {
    const store = repository([dueDelivery()]);
    const http = fetcher(async () => ({ status: 204, body: "" }));

    const result = await createWebhookDeliveryRunner({
      repository: store,
      policy: policy(),
      checkAddress: async () => {},
      fetch: http.fetch,
      now: () => NOW,
      random: () => 0,
    })();

    expect(result).toEqual({ claimed: 1, delivered: 1, retried: 0, failed: 0 });
    expect(store.calls).toHaveLength(1);
    expect(store.calls[0]!.kind).toBe("delivered");
    expect(store.calls[0]!.record).toMatchObject({
      attempts: 1,
      statusCode: 204,
      error: null,
      deliveredAt: NOW,
    });
  });

  test("schedules a bounded retry for a 5xx response", async () => {
    const store = repository([dueDelivery({ attempts: 1 })]);
    const http = fetcher(async () => ({ status: 503, body: "upstream down" }));

    const result = await createWebhookDeliveryRunner({
      repository: store,
      policy: policy(),
      checkAddress: async () => {},
      fetch: http.fetch,
      now: () => NOW,
      random: () => 0,
    })();

    expect(result).toEqual({ claimed: 1, delivered: 0, retried: 1, failed: 0 });
    expect(store.calls[0]!.kind).toBe("retry");
    expect(store.calls[0]!.record).toMatchObject({
      attempts: 2,
      statusCode: 503,
      // attempt 2 -> 1000 * 2^1
      nextAttemptAt: new Date(NOW.getTime() + 2_000),
    });
    expect(store.calls[0]!.record.error).toContain("503");
  });

  test("retries a 4xx too — a consumer's own bug is transient from our side", async () => {
    const store = repository([dueDelivery()]);
    const http = fetcher(async () => ({ status: 404, body: "no route" }));

    await createWebhookDeliveryRunner({
      repository: store,
      policy: policy(),
      checkAddress: async () => {},
      fetch: http.fetch,
      now: () => NOW,
      random: () => 0,
    })();

    expect(store.calls[0]!.kind).toBe("retry");
  });

  test("gives up permanently once the attempt budget is spent", async () => {
    // attempts already at maxAttempts - 1, so this attempt is the last one.
    const store = repository([dueDelivery({ attempts: 2 })]);
    const http = fetcher(async () => ({ status: 500, body: "boom" }));

    const result = await createWebhookDeliveryRunner({
      repository: store,
      policy: policy({ maxAttempts: 3 }),
      checkAddress: async () => {},
      fetch: http.fetch,
      now: () => NOW,
      random: () => 0,
    })();

    expect(result).toEqual({ claimed: 1, delivered: 0, retried: 0, failed: 1 });
    expect(store.calls[0]!.kind).toBe("failed");
    expect(store.calls[0]!.record).toMatchObject({ attempts: 3, statusCode: 500 });
  });

  test("treats a transport failure or timeout as a retryable attempt", async () => {
    const store = repository([dueDelivery()]);
    const http = fetcher(async () => {
      throw new Error("The operation timed out");
    });

    const result = await createWebhookDeliveryRunner({
      repository: store,
      policy: policy(),
      checkAddress: async () => {},
      fetch: http.fetch,
      now: () => NOW,
      random: () => 0,
    })();

    expect(result).toEqual({ claimed: 1, delivered: 0, retried: 1, failed: 0 });
    expect(store.calls[0]!.record).toMatchObject({
      attempts: 1,
      statusCode: null,
    });
    expect(store.calls[0]!.record.error).toContain("timed out");
  });

  test("redacts every signing secret from the recorded response sample", async () => {
    const store = repository([
      dueDelivery({ secrets: [CURRENT_SECRET, PREVIOUS_SECRET] }),
    ]);
    // A consumer that echoes our headers back into its error body.
    const http = fetcher(async () => ({
      status: 500,
      body: `rejected: secret ${CURRENT_SECRET} and ${PREVIOUS_SECRET} are unknown`,
    }));

    await createWebhookDeliveryRunner({
      repository: store,
      policy: policy(),
      checkAddress: async () => {},
      fetch: http.fetch,
      now: () => NOW,
      random: () => 0,
    })();

    const sample = String(store.calls[0]!.record.responseSample);
    expect(sample).not.toContain(CURRENT_SECRET);
    expect(sample).not.toContain(PREVIOUS_SECRET);
    expect(sample).toContain("[REDACTED]");
  });

  test("bounds the size of a recorded response sample", async () => {
    const store = repository([dueDelivery()]);
    const http = fetcher(async () => ({ status: 500, body: "y".repeat(10_000) }));

    await createWebhookDeliveryRunner({
      repository: store,
      policy: policy(),
      checkAddress: async () => {},
      fetch: http.fetch,
      now: () => NOW,
      random: () => 0,
    })();

    expect(String(store.calls[0]!.record.responseSample).length).toBeLessThanOrEqual(
      520,
    );
  });

  test("keeps delivering the rest of the batch when one endpoint fails", async () => {
    const second = dueDelivery({
      id: "dddddddd-0000-4000-8000-000000000002",
      url: "https://other.example/hook",
    });
    const store = repository([dueDelivery(), second]);
    const http = fetcher(async (request) =>
      request.url.includes("other") ? { status: 200 } : { status: 500 },
    );

    const result = await createWebhookDeliveryRunner({
      repository: store,
      policy: policy(),
      checkAddress: async () => {},
      fetch: http.fetch,
      now: () => NOW,
      random: () => 0,
    })();

    expect(result).toEqual({ claimed: 2, delivered: 1, retried: 1, failed: 0 });
    expect(store.calls.map((call) => call.kind).sort()).toEqual([
      "delivered",
      "retry",
    ]);
  });

  test("a repository write failure for one delivery does not abort the batch", async () => {
    const store = repository([
      dueDelivery(),
      dueDelivery({ id: "dddddddd-0000-4000-8000-000000000002" }),
    ]);
    const failing: WebhookDeliveryRepository = {
      ...store,
      async markDelivered(id, record) {
        if (id === DELIVERY_ID) {
          throw new Error("connection reset");
        }
        await store.markDelivered(id, record);
      },
    };
    const http = fetcher(async () => ({ status: 200 }));

    const logged: string[] = [];
    const result = await createWebhookDeliveryRunner({
      repository: failing,
      policy: policy(),
      checkAddress: async () => {},
      fetch: http.fetch,
      now: () => NOW,
      random: () => 0,
      onError: (message) => logged.push(message),
    })();

    expect(logged).toHaveLength(1);

    // The lost bookkeeping leaves that row `pending` and past due, so the next
    // run re-delivers it: at-least-once, never fewer.
    expect(result).toEqual({ claimed: 2, delivered: 1, retried: 0, failed: 0 });
    expect(store.calls).toHaveLength(1);
  });

  test("claims no more than the configured batch size", async () => {
    const limits: number[] = [];
    const store: WebhookDeliveryRepository = {
      async claimDue(limit) {
        limits.push(limit);
        return [];
      },
      async markDelivered() {},
      async scheduleRetry() {},
      async markFailed() {},
    };

    const result = await createWebhookDeliveryRunner({
      repository: store,
      policy: policy({ batchSize: 4 }),
      checkAddress: async () => {},
      fetch: fetcher(async () => ({ status: 200 })).fetch,
      now: () => NOW,
    })();

    expect(limits).toEqual([4]);
    expect(result).toEqual({ claimed: 0, delivered: 0, retried: 0, failed: 0 });
  });

  test("skips a delivery whose endpoint has no usable secret", async () => {
    const store = repository([dueDelivery({ secrets: [] })]);
    const http = fetcher(async () => ({ status: 200 }));

    const result = await createWebhookDeliveryRunner({
      repository: store,
      policy: policy(),
      checkAddress: async () => {},
      fetch: http.fetch,
      now: () => NOW,
      random: () => 0,
    })();

    // Sending unsigned is not an option, so this is a retryable local failure.
    expect(http.requests).toHaveLength(0);
    expect(result).toEqual({ claimed: 1, delivered: 0, retried: 1, failed: 0 });
    expect(String(store.calls[0]!.record.error)).toMatch(/secret/i);
  });

  /**
   * The DNS-rebinding case: `checkAddress` re-runs immediately before EVERY
   * attempt, not just once when the endpoint was registered. A destination
   * that was safe when the endpoint was created can resolve to something
   * private by the time delivery actually happens, and the stored URL alone
   * cannot show that -- only re-resolving does. This never reaches `fetch`.
   */
  test("re-checks the destination address before every attempt, and never fetches when it's refused", async () => {
    const store = repository([dueDelivery()]);
    const http = fetcher(async () => ({ status: 200 }));
    let checkedUrl: string | undefined;

    const result = await createWebhookDeliveryRunner({
      repository: store,
      policy: policy(),
      checkAddress: async (url) => {
        checkedUrl = url.toString();
        throw new UnsafeWebhookAddressError("resolves to a private address");
      },
      fetch: http.fetch,
      now: () => NOW,
      random: () => 0,
    })();

    expect(checkedUrl).toBe("https://consumer.example/hooks/timbre");
    expect(http.requests).toHaveLength(0);
    expect(result).toEqual({ claimed: 1, delivered: 0, retried: 1, failed: 0 });
    expect(String(store.calls[0]!.record.error)).toMatch(/private address/i);
  });
});

describe("defaultWebhookFetch", () => {
  test("does not follow a redirect: the 3xx is the answer, and the target is never reached", async () => {
    let targetHits = 0;
    const target = Bun.serve({
      port: 0,
      fetch() {
        targetHits += 1;
        return new Response("ok");
      },
    });
    const redirecting = Bun.serve({
      port: 0,
      fetch() {
        return new Response(null, {
          status: 302,
          headers: { Location: `http://localhost:${target.port}/internal` },
        });
      },
    });

    try {
      const response = await defaultWebhookFetch(
        `http://localhost:${redirecting.port}/hook`,
        { method: "POST", headers: {}, body: "{}" },
      );

      expect(response.status).toBe(302);
      expect(targetHits).toBe(0);
    } finally {
      redirecting.stop(true);
      target.stop(true);
    }
  });
});

