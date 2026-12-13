import { createHmac, timingSafeEqual } from "node:crypto";

import { redactSecrets } from "../hacienda/errors";
import { assertPublicAddress, UnsafeWebhookAddressError } from "./address-policy";

/**
 * Signing and at-least-once delivery of outbox records.
 *
 * ## What a consumer implements
 *
 * Every request carries three headers:
 *
 * ```
 * Timbre-Delivery-Id: <uuid>            stable across retries; deduplicate on it
 * Timbre-Event-Type:  invoice.accepted
 * Timbre-Signature:   t=<unix-seconds>,v1=<hex>[,v1=<hex>]
 * ```
 *
 * Verification (implemented for real in {@link verifyWebhookSignature}, which
 * consumers are welcome to port):
 *
 * 1. Parse `t` and every `v1` value from `Timbre-Signature`.
 * 2. Reject when `|now - t|` exceeds your tolerance — this, plus the delivery
 *    id, is the replay defence.
 * 3. Recompute `HMAC-SHA256(secret, "v1:{deliveryId}:{t}:{rawBody}")` over the
 *    RAW body bytes, and accept when it equals any supplied `v1` value under a
 *    constant-time comparison.
 *
 * The signed string binds the delivery id, so a captured request cannot be
 * replayed as a different delivery, and it binds the timestamp, so a captured
 * request expires.
 *
 * ## Rotation overlap
 *
 * Timbre signs with EVERY currently-valid secret (see
 * `webhook_endpoint_secrets`), emitting one `v1=` value per secret. During the
 * overlap window a consumer verifies successfully whether it has rolled out the
 * new secret, the old one, or both — so rotation needs no coordinated deploy.
 *
 * ## What delivery may not do
 *
 * {@link WebhookDeliveryRepository} deliberately exposes no invoice write. A
 * consumer that is unreachable, slow, or returning 500 forever can only
 * accumulate delivery attempts and end at `failed`; it cannot move an `accepted`
 * invoice off `accepted`. That is a structural guarantee here, not a convention.
 */

export const WEBHOOK_SIGNATURE_HEADER = "Timbre-Signature";
export const WEBHOOK_DELIVERY_ID_HEADER = "Timbre-Delivery-Id";
export const WEBHOOK_EVENT_TYPE_HEADER = "Timbre-Event-Type";
/** The only signature scheme this version understands. */
export const WEBHOOK_SIGNATURE_SCHEME = "v1";

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

export interface WebhookSignatureInput {
  deliveryId: string;
  timestampSeconds: number;
  /** The exact body bytes, as a UTF-8 string (see `outbox.ts`'s canonical JSON). */
  payload: string;
}

/** The signed string: scheme, delivery id, timestamp and body, colon-separated. */
export function webhookSigningString(input: WebhookSignatureInput): string {
  return `${WEBHOOK_SIGNATURE_SCHEME}:${input.deliveryId}:${input.timestampSeconds}:${input.payload}`;
}

/** Lowercase hex HMAC-SHA-256 of {@link webhookSigningString} under one secret. */
export function signWebhookPayload(
  input: WebhookSignatureInput,
  secret: string,
): string {
  return createHmac("sha256", secret)
    .update(webhookSigningString(input), "utf8")
    .digest("hex");
}

/**
 * `t=<unix>,v1=<hex>,…` — one `v1` per secret, in the order given (current
 * generation first, so a consumer that checks in order matches on its first try).
 */
export function buildWebhookSignatureHeader(
  input: WebhookSignatureInput,
  secrets: readonly string[],
): string {
  if (secrets.length === 0) {
    throw new Error(
      "Signing a webhook requires at least one secret; refusing to send unsigned",
    );
  }
  const signatures = secrets.map(
    (secret) =>
      `${WEBHOOK_SIGNATURE_SCHEME}=${signWebhookPayload(input, secret)}`,
  );
  return [`t=${input.timestampSeconds}`, ...signatures].join(",");
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

export type WebhookVerificationFailure =
  | "malformed_header"
  | "unsupported_scheme"
  | "timestamp_outside_tolerance"
  | "no_matching_signature";

export type WebhookVerificationResult =
  | { valid: true }
  | { valid: false; reason: WebhookVerificationFailure };

export interface VerifyWebhookSignatureParams {
  /** Raw `Timbre-Signature` header value. */
  header: string;
  deliveryId: string;
  /** Raw received body, byte-for-byte. */
  payload: string;
  /** Every secret the verifier currently accepts (both generations mid-rotation). */
  secrets: readonly string[];
  toleranceSeconds: number;
  now: Date;
}

/** Constant-time hex comparison; a length mismatch fails without leaking where. */
function signaturesEqual(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

/**
 * The documented verification procedure, as executable code: `delivery.test.ts`
 * exercises it as a consumer would, and the delivery runner uses the same
 * primitives to produce what it accepts.
 */
export function verifyWebhookSignature(
  params: VerifyWebhookSignatureParams,
): WebhookVerificationResult {
  const parts = params.header
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const timestampPart = parts.find((part) => part.startsWith("t="));
  const signatureParts = parts.filter((part) => part.includes("="))
    .filter((part) => !part.startsWith("t="));

  if (!timestampPart || signatureParts.length === 0) {
    return { valid: false, reason: "malformed_header" };
  }
  if (
    !signatureParts.every((part) =>
      part.startsWith(`${WEBHOOK_SIGNATURE_SCHEME}=`),
    )
  ) {
    // An unknown scheme is refused rather than downgraded to whatever we do
    // understand.
    return { valid: false, reason: "unsupported_scheme" };
  }

  const timestampSeconds = Number(timestampPart.slice(2));
  if (!Number.isInteger(timestampSeconds)) {
    return { valid: false, reason: "malformed_header" };
  }
  const skewSeconds = Math.abs(
    Math.floor(params.now.getTime() / 1_000) - timestampSeconds,
  );
  if (skewSeconds > params.toleranceSeconds) {
    return { valid: false, reason: "timestamp_outside_tolerance" };
  }

  const presented = signatureParts.map((part) =>
    part.slice(WEBHOOK_SIGNATURE_SCHEME.length + 1),
  );
  for (const secret of params.secrets) {
    const expected = signWebhookPayload(
      {
        deliveryId: params.deliveryId,
        timestampSeconds,
        payload: params.payload,
      },
      secret,
    );
    // Every candidate is compared, and every comparison is constant-time, so
    // neither the number of secrets nor which one matched is timing-visible.
    if (presented.some((candidate) => signaturesEqual(candidate, expected))) {
      return { valid: true };
    }
  }
  return { valid: false, reason: "no_matching_signature" };
}

// ---------------------------------------------------------------------------
// Persistence boundary
// ---------------------------------------------------------------------------

/** One claimed, due delivery, with its endpoint's secrets already decrypted. */
export interface DueWebhookDelivery {
  id: string;
  endpointId: string;
  url: string;
  /** The public webhook type, sent as `Timbre-Event-Type`. */
  eventType: string;
  /** Canonical payload bytes, sent and signed verbatim on every attempt. */
  payload: string;
  /** Attempts already spent, so this attempt is `attempts + 1`. */
  attempts: number;
  /** Current generation first; every entry signs this request. */
  secrets: string[];
}

/** Evidence recorded for one attempt. Response bodies arrive already redacted. */
export interface WebhookAttemptRecord {
  attempts: number;
  statusCode: number | null;
  responseSample: string | null;
  error: string | null;
  durationMs: number;
}

/**
 * Every write delivery is allowed to make. Note what is missing: there is no
 * invoice, event, or artifact write anywhere in this interface.
 */
export interface WebhookDeliveryRepository {
  /**
   * Atomically claim up to `limit` deliveries that are `pending` and due,
   * skipping rows another worker holds (see `store.ts`'s `FOR UPDATE SKIP
   * LOCKED`), and return them with their endpoint URL and secrets.
   */
  claimDue(limit: number, now: Date): Promise<DueWebhookDelivery[]>;
  markDelivered(
    id: string,
    record: WebhookAttemptRecord & { deliveredAt: Date },
  ): Promise<void>;
  scheduleRetry(
    id: string,
    record: WebhookAttemptRecord & { nextAttemptAt: Date },
  ): Promise<void>;
  /**
   * Also stamps the endpoint's `failing_since` when it was null, and in that
   * case owes `webhook_endpoint.failing` to the project's other endpoints, in
   * the same transaction (see `store.ts`).
   */
  markFailed(
    id: string,
    record: WebhookAttemptRecord & { failedAt: Date },
  ): Promise<void>;
}

// ---------------------------------------------------------------------------
// Policy, transport, runner
// ---------------------------------------------------------------------------

export interface WebhookDeliveryPolicy {
  /** Total attempts per delivery before it is marked `failed`. */
  maxAttempts: number;
  backoffMs: number;
  maxBackoffMs: number;
  /** Fraction of each delay that is randomized, in [0, 1]. */
  jitterRatio: number;
  timeoutMs: number;
  /** Deliveries claimed per run. */
  batchSize: number;
  /**
   * From `config.webhookAllowLoopbackHttp`. Re-checked here, not just at
   * registration -- see `assertPublicAddress`'s docblock on DNS rebinding.
   */
  allowLoopbackHttp: boolean;
}

export interface WebhookHttpResponse {
  status: number;
  text(): Promise<string>;
}

export interface WebhookRequestInit {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal | undefined;
}

/** Injected transport, mirroring the Hacienda clients' DI convention. */
export type WebhookFetch = (
  url: string,
  init: WebhookRequestInit,
) => Promise<WebhookHttpResponse>;

/**
 * The real transport. Redirects are NOT followed: a 3xx comes back as the
 * response and counts as a failed attempt like any other non-2xx.
 *
 * Following them would undo `assertPublicAddress`, which vets the URL the
 * customer registered and nothing else: an endpoint answering `302 Location:
 * http://169.254.169.254/...` would have the worker deliver a signed request
 * to an address the check exists to refuse. A consumer that moved simply
 * registers its new URL.
 */
export const defaultWebhookFetch: WebhookFetch = (url, init) =>
  fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    redirect: "manual",
    ...(init.signal ? { signal: init.signal } : {}),
  });

/**
 * Exponential backoff with bounded jitter.
 *
 * Deliberately a local copy of the shape `invoices/processor.ts` uses rather
 * than an import: pulling the fiscal state machine into the webhook worker's
 * module graph to share nine lines of arithmetic would couple two components
 * that must stay independent. The jitter window is `[delay * (1 - ratio),
 * delay]`, so jitter only ever shortens the nominal delay and the cap stays
 * honest.
 */
export function computeWebhookBackoffMs(
  attempt: number,
  settings: Pick<
    WebhookDeliveryPolicy,
    "backoffMs" | "maxBackoffMs" | "jitterRatio"
  >,
  random: () => number,
): number {
  const exponent = Math.max(0, attempt - 1);
  const nominal = Math.min(
    settings.backoffMs * 2 ** exponent,
    settings.maxBackoffMs,
  );
  return Math.round(
    nominal * (1 - settings.jitterRatio) +
      nominal * settings.jitterRatio * random(),
  );
}

/** Upper bound on the stored sample of a consumer's response body. */
const MAX_RESPONSE_SAMPLE_LENGTH = 500;

/**
 * Bound and redact a consumer's response body before it is persisted. The
 * signing secrets are stripped because a consumer is free to echo our headers
 * into its own error body, and this sample is readable through the API.
 */
export function sampleResponseBody(
  body: string,
  secrets: readonly string[],
): string {
  const redacted = redactSecrets(body.trim(), secrets);
  return redacted.length <= MAX_RESPONSE_SAMPLE_LENGTH
    ? redacted
    : `${redacted.slice(0, MAX_RESPONSE_SAMPLE_LENGTH)}...[truncated]`;
}

export interface WebhookDeliveryDependencies {
  repository: WebhookDeliveryRepository;
  policy: WebhookDeliveryPolicy;
  fetch?: WebhookFetch;
  now?: () => Date;
  random?: () => number;
  /** Injectable for tests; defaults to `console.error`. */
  onError?: (message: string, context: Record<string, unknown>) => void;
  /**
   * Injectable for tests, which exercise fictitious hosts a real DNS lookup
   * would refuse to resolve at all. Defaults to `assertPublicAddress`, the
   * real check every production delivery goes through.
   */
  checkAddress?: (
    url: URL,
    options: { allowLoopbackHttp: boolean },
  ) => Promise<void>;
}

export interface WebhookDeliveryRunResult {
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
}

/** The outcome of one attempt, before it is turned into a persisted decision. */
type AttemptOutcome =
  | { ok: true; statusCode: number; responseSample: string | null; durationMs: number }
  | {
      ok: false;
      statusCode: number | null;
      responseSample: string | null;
      error: string;
      durationMs: number;
    };

/**
 * One pass over the outbox: claim a batch, attempt each delivery, record the
 * outcome. Runs on a plain interval (see `worker.ts`) rather than on BullMQ
 * because `webhook_deliveries` already IS the queue — `claimDue`'s `FOR UPDATE
 * SKIP LOCKED` is the concurrency control, which keeps the durable outbox and
 * the work list the same transactional object.
 */
export function createWebhookDeliveryRunner(
  dependencies: WebhookDeliveryDependencies,
): () => Promise<WebhookDeliveryRunResult> {
  const { repository, policy } = dependencies;
  const doFetch = dependencies.fetch ?? defaultWebhookFetch;
  const now = dependencies.now ?? (() => new Date());
  const random = dependencies.random ?? Math.random;
  const checkAddress = dependencies.checkAddress ?? assertPublicAddress;
  const onError =
    dependencies.onError ??
    ((message, context) => {
      console.error(message, context);
    });

  async function attempt(
    delivery: DueWebhookDelivery,
  ): Promise<AttemptOutcome> {
    const startedAt = now().getTime();
    const elapsed = () => Math.max(0, now().getTime() - startedAt);

    if (delivery.secrets.length === 0) {
      // Sending unsigned is never an option. Treated as a retryable local
      // failure so an endpoint whose secret row is missing surfaces as a failed
      // delivery rather than as an unsigned request.
      return {
        ok: false,
        statusCode: null,
        responseSample: null,
        error:
          "no usable signing secret is configured for this endpoint; refusing to send unsigned",
        durationMs: elapsed(),
      };
    }

    // Re-resolved and re-checked immediately before every attempt, not just
    // once at registration -- see `assertPublicAddress`'s docblock. A
    // hostname that resolved to a public address when the endpoint was
    // created can resolve to a private one by the time delivery actually
    // happens (DNS rebinding), and the stored URL alone cannot show that.
    try {
      await checkAddress(new URL(delivery.url), {
        allowLoopbackHttp: policy.allowLoopbackHttp,
      });
    } catch (error) {
      const message =
        error instanceof UnsafeWebhookAddressError
          ? error.message
          : "could not verify the webhook destination is safe to reach";
      return {
        ok: false,
        statusCode: null,
        responseSample: null,
        error: message,
        durationMs: elapsed(),
      };
    }

    const timestampSeconds = Math.floor(startedAt / 1_000);
    const signature = buildWebhookSignatureHeader(
      {
        deliveryId: delivery.id,
        timestampSeconds,
        payload: delivery.payload,
      },
      delivery.secrets,
    );

    try {
      const response = await doFetch(delivery.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [WEBHOOK_DELIVERY_ID_HEADER]: delivery.id,
          [WEBHOOK_EVENT_TYPE_HEADER]: delivery.eventType,
          [WEBHOOK_SIGNATURE_HEADER]: signature,
        },
        body: delivery.payload,
        signal: AbortSignal.timeout(policy.timeoutMs),
      });
      const body = await response.text().catch(() => "");
      const responseSample =
        body.length > 0 ? sampleResponseBody(body, delivery.secrets) : null;

      if (response.status >= 200 && response.status < 300) {
        return {
          ok: true,
          statusCode: response.status,
          responseSample,
          durationMs: elapsed(),
        };
      }
      return {
        ok: false,
        statusCode: response.status,
        responseSample,
        error: `endpoint responded with HTTP ${response.status}`,
        durationMs: elapsed(),
      };
    } catch (error) {
      // A transport fault or the timeout above. The secrets are redacted from
      // the message because a transport error may quote the request.
      const message =
        error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      return {
        ok: false,
        statusCode: null,
        responseSample: null,
        error: sampleResponseBody(message, delivery.secrets),
        durationMs: elapsed(),
      };
    }
  }

  return async function runWebhookDeliveries(): Promise<WebhookDeliveryRunResult> {
    const claimedAt = now();
    const due = await repository.claimDue(policy.batchSize, claimedAt);
    const result: WebhookDeliveryRunResult = {
      claimed: due.length,
      delivered: 0,
      retried: 0,
      failed: 0,
    };

    for (const delivery of due) {
      const attempts = delivery.attempts + 1;
      const outcome = await attempt(delivery);
      const record: WebhookAttemptRecord = {
        attempts,
        statusCode: outcome.statusCode,
        responseSample: outcome.responseSample,
        error: outcome.ok ? null : outcome.error,
        durationMs: outcome.durationMs,
      };

      try {
        if (outcome.ok) {
          await repository.markDelivered(delivery.id, {
            ...record,
            deliveredAt: now(),
          });
          result.delivered += 1;
          continue;
        }
        if (attempts >= policy.maxAttempts) {
          await repository.markFailed(delivery.id, {
            ...record,
            failedAt: now(),
          });
          result.failed += 1;
          continue;
        }
        await repository.scheduleRetry(delivery.id, {
          ...record,
          nextAttemptAt: new Date(
            now().getTime() + computeWebhookBackoffMs(attempts, policy, random),
          ),
        });
        result.retried += 1;
      } catch (error) {
        // Losing the bookkeeping write leaves the row `pending` and past due, so
        // the next run re-attempts it: at-least-once, never fewer. One bad row
        // must not abort the rest of the batch.
        onError("Unable to record a webhook delivery attempt", {
          deliveryId: delivery.id,
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
      }
    }

    return result;
  };
}
