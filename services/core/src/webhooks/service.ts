import type { KeyProvider } from "../lib/key-provider";
import { canonicalJson } from "../lib/canonical-json";
import { isUniqueViolation } from "../lib/postgres-errors";
import {
  assertPublicAddress,
  LOOPBACK_HOSTNAMES,
  UnsafeWebhookAddressError,
} from "./address-policy";
import { WEBHOOK_PAYLOAD_VERSION } from "./outbox";

/**
 * Webhook endpoint configuration, secret rotation and test delivery.
 *
 * Secret handling follows the same discipline as issuer onboarding: the
 * plaintext exists for exactly one response and is persisted only as an AES-GCM
 * envelope (`lib/crypto.ts`), so a leaked database dump yields no usable signing
 * key, and no read path can ever return it again.
 *
 * Rotation is an OVERLAP, not a cutover: the new generation is inserted while the
 * previous one keeps a bounded `expiresAt` in the future. Both sign every payload
 * until the window lapses (see `delivery.ts`), so a consumer can adopt the new
 * secret whenever it is ready.
 */

/** The type of an operator-triggered test delivery, which carries no invoice. */
export const WEBHOOK_TEST_TYPE = "webhook.test";

export interface WebhookEndpointRecord {
  id: string;
  projectId: string;
  url: string;
  description: string | null;
  active: boolean;
  createdAt: Date;
  disabledAt: Date | null;
}

export type WebhookDeliveryStatus = "pending" | "delivered" | "failed";

/** Delivery evidence, as exposed through the API. Never includes a secret. */
export interface WebhookDeliveryRecord {
  id: string;
  endpointId: string;
  invoiceId: string | null;
  eventType: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  nextAttemptAt: Date;
  lastStatusCode: number | null;
  lastResponseSample: string | null;
  lastError: string | null;
  lastDurationMs: number | null;
  deliveredAt: Date | null;
  createdAt: Date;
}

export interface NewWebhookEndpointSecret {
  endpointId: string;
  /** AES-GCM envelope bytes — never the plaintext. */
  secret: Uint8Array;
}

export interface WebhookTestDelivery {
  id: string;
  endpointId: string;
  eventType: string;
  payload: string;
}

export interface WebhookDeliveryFilter {
  invoiceId?: string | undefined;
  status?: WebhookDeliveryStatus | undefined;
  limit: number;
}

export interface WebhookAdminRepository {
  insertEndpoint(params: {
    projectId: string;
    url: string;
    description?: string | undefined;
  }): Promise<WebhookEndpointRecord>;
  listEndpoints(projectId: string): Promise<WebhookEndpointRecord[]>;
  findEndpoint(
    projectId: string,
    endpointId: string,
  ): Promise<WebhookEndpointRecord | null>;
  disableEndpoint(
    projectId: string,
    endpointId: string,
    disabledAt: Date,
  ): Promise<WebhookEndpointRecord | null>;
  insertSecret(secret: NewWebhookEndpointSecret): Promise<void>;
  /** Stamp every currently-unexpired secret with `expiresAt`; returns the count. */
  expireCurrentSecrets(endpointId: string, expiresAt: Date): Promise<number>;
  insertTestDelivery(delivery: WebhookTestDelivery): Promise<void>;
  listDeliveries(
    projectId: string,
    filter: WebhookDeliveryFilter,
  ): Promise<WebhookDeliveryRecord[]>;
  /** A delivery whose endpoint belongs to `projectId`, or null. */
  findDelivery(
    projectId: string,
    deliveryId: string,
  ): Promise<WebhookDeliveryRecord | null>;
  /**
   * Move a `failed` delivery back to `pending` with `attempts` reset, due at
   * `nextAttemptAt`. Conditional on the row still being `failed`, so two
   * concurrent requests requeue it once; returns null when nothing matched.
   */
  requeueFailedDelivery(
    projectId: string,
    deliveryId: string,
    nextAttemptAt: Date,
  ): Promise<WebhookDeliveryRecord | null>;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type WebhookServiceErrorCode =
  | "endpoint_not_found"
  | "endpoint_disabled"
  | "delivery_not_found"
  | "delivery_not_failed"
  | "duplicate_endpoint"
  | "invalid_endpoint_url";

export class WebhookServiceError extends Error {
  constructor(
    public readonly code: WebhookServiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WebhookServiceError";
  }
}

// ---------------------------------------------------------------------------
// URL policy
// ---------------------------------------------------------------------------

/**
 * A destination must be HTTPS, because the payload describes a customer's
 * fiscal documents and the signature only proves authenticity, not
 * confidentiality. Plain HTTP is permitted for loopback only, gated behind
 * `allowLoopbackHttp` (`config.webhookAllowLoopbackHttp`) so a developer can
 * point an endpoint at a local listener without every hosted tenant getting
 * the same affordance. Embedded credentials are refused outright: they would
 * be a second, unrotatable secret stored in a readable column.
 *
 * This checks the URL's SHAPE only -- protocol, credentials, syntax. It says
 * nothing about where the hostname actually resolves, which is
 * `assertPublicAddress`'s job (see `address-policy.ts`) and must be checked
 * separately at registration and again before every delivery.
 */
export function assertDeliveryUrl(
  value: string,
  options: { allowLoopbackHttp: boolean },
): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new WebhookServiceError(
      "invalid_endpoint_url",
      "The webhook URL is not a valid absolute URL",
    );
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new WebhookServiceError(
      "invalid_endpoint_url",
      "The webhook URL must not embed credentials",
    );
  }
  const isLoopback = LOOPBACK_HOSTNAMES.has(url.hostname);
  if (
    url.protocol === "https:" ||
    (url.protocol === "http:" && isLoopback && options.allowLoopbackHttp)
  ) {
    return url;
  }
  throw new WebhookServiceError(
    "invalid_endpoint_url",
    "The webhook URL must use https (http is allowed only for loopback addresses, and only when enabled for local development)",
  );
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** `whsec_` + 32 bytes of CSPRNG output, base64url. */
export function generateWebhookSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `whsec_${Buffer.from(bytes).toString("base64url")}`;
}

export interface WebhookServiceDependencies {
  repository: WebhookAdminRepository;
  /** Seals webhook signing secrets at rest (see `lib/key-provider.ts`). */
  keyProvider: KeyProvider;
  /** Default rotation overlap, from `config.webhookSecretOverlapSeconds`. */
  secretOverlapSeconds: number;
  /** From `config.webhookAllowLoopbackHttp` -- see `assertDeliveryUrl`. */
  allowLoopbackHttp: boolean;
  now?: () => Date;
  generateSecret?: () => string;
  newId?: () => string;
  /**
   * Injectable for tests, which register endpoints at fictitious hosts (the
   * `.example` TLD, reserved and unresolvable by design) a real DNS lookup
   * would refuse. Defaults to `assertPublicAddress`, the real check every
   * production registration goes through.
   */
  checkAddress?: (
    url: URL,
    options: { allowLoopbackHttp: boolean },
  ) => Promise<void>;
}

export interface CreateWebhookEndpointCommand {
  url: string;
  description?: string | undefined;
}

export interface CreatedWebhookEndpoint {
  endpoint: WebhookEndpointRecord;
  /** Shown exactly once. Timbre cannot display it again. */
  secret: string;
}

export interface RotatedWebhookSecret {
  endpoint: WebhookEndpointRecord;
  secret: string;
  /** When every previous generation stops signing. */
  previousSecretsExpireAt: Date;
}

export function createWebhookService(
  dependencies: WebhookServiceDependencies,
) {
  const { repository, keyProvider, secretOverlapSeconds, allowLoopbackHttp } =
    dependencies;
  const checkAddress = dependencies.checkAddress ?? assertPublicAddress;
  const now = dependencies.now ?? (() => new Date());
  const generateSecret = dependencies.generateSecret ?? generateWebhookSecret;
  const newId = dependencies.newId ?? (() => crypto.randomUUID());

  /** Encrypt and persist a freshly generated secret, returning the plaintext once. */
  async function issueSecret(endpointId: string): Promise<string> {
    const secret = generateSecret();
    const plaintext = new TextEncoder().encode(secret);
    try {
      await repository.insertSecret({
        endpointId,
        secret: await keyProvider.seal(plaintext),
      });
    } finally {
      // The encoded copy is scrubbed; the string itself is unscrubbable, which
      // is why it is returned straight to the caller and never stored.
      plaintext.fill(0);
    }
    return secret;
  }

  async function requireEndpoint(
    projectId: string,
    endpointId: string,
  ): Promise<WebhookEndpointRecord> {
    const endpoint = await repository.findEndpoint(projectId, endpointId);
    if (!endpoint) {
      // Deliberately indistinguishable from "belongs to another project".
      throw new WebhookServiceError(
        "endpoint_not_found",
        "Webhook endpoint does not exist for this project",
      );
    }
    return endpoint;
  }

  async function createEndpoint(
    projectId: string,
    command: CreateWebhookEndpointCommand,
  ): Promise<CreatedWebhookEndpoint> {
    const url = assertDeliveryUrl(command.url, { allowLoopbackHttp });

    // The shape check above says nothing about where the hostname actually
    // resolves. Checked again immediately before every delivery attempt (see
    // `delivery.ts`) -- registration-time alone would leave a window for DNS
    // rebinding, where the hostname resolves to something safe now and to a
    // private address by the time the worker connects.
    try {
      await checkAddress(url, { allowLoopbackHttp });
    } catch (error) {
      if (error instanceof UnsafeWebhookAddressError) {
        throw new WebhookServiceError("invalid_endpoint_url", error.message);
      }
      throw error;
    }

    let endpoint: WebhookEndpointRecord;
    try {
      endpoint = await repository.insertEndpoint({
        projectId,
        url: url.toString(),
        description: command.description,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new WebhookServiceError(
          "duplicate_endpoint",
          "This project already has a webhook endpoint with that URL",
        );
      }
      throw error;
    }

    return { endpoint, secret: await issueSecret(endpoint.id) };
  }

  async function listEndpoints(
    projectId: string,
  ): Promise<WebhookEndpointRecord[]> {
    return repository.listEndpoints(projectId);
  }

  async function rotateSecret(
    projectId: string,
    endpointId: string,
    options: { overlapSeconds?: number | undefined } = {},
  ): Promise<RotatedWebhookSecret> {
    const endpoint = await requireEndpoint(projectId, endpointId);
    const overlapSeconds = options.overlapSeconds ?? secretOverlapSeconds;
    const previousSecretsExpireAt = new Date(
      now().getTime() + Math.max(0, overlapSeconds) * 1_000,
    );

    // Expire first, then insert — the fail-closed order. A rotation may be a
    // response to a leaked secret, so the predecessor's remaining lifetime must
    // be bounded even if the following insert fails. (The opposite order would
    // leave the old secret signing indefinitely whenever the expiry failed.) A
    // failed insert leaves the endpoint with a secret for the whole overlap
    // window, and rotating again issues a new current one.
    await repository.expireCurrentSecrets(endpointId, previousSecretsExpireAt);
    const secret = await issueSecret(endpointId);

    return { endpoint, secret, previousSecretsExpireAt };
  }

  async function disableEndpoint(
    projectId: string,
    endpointId: string,
  ): Promise<WebhookEndpointRecord> {
    await requireEndpoint(projectId, endpointId);
    const disabled = await repository.disableEndpoint(
      projectId,
      endpointId,
      now(),
    );
    if (!disabled) {
      throw new WebhookServiceError(
        "endpoint_not_found",
        "Webhook endpoint does not exist for this project",
      );
    }
    return disabled;
  }

  /**
   * Enqueue a test payload for this endpoint. It goes through the ordinary
   * outbox and the ordinary delivery worker — same signing, same retries — so a
   * successful test proves the real path, not a parallel one.
   */
  async function sendTestDelivery(
    projectId: string,
    endpointId: string,
  ): Promise<WebhookTestDelivery> {
    const endpoint = await requireEndpoint(projectId, endpointId);
    if (!endpoint.active) {
      throw new WebhookServiceError(
        "endpoint_disabled",
        "The webhook endpoint is disabled",
      );
    }
    const id = newId();
    const delivery: WebhookTestDelivery = {
      id,
      endpointId,
      eventType: WEBHOOK_TEST_TYPE,
      payload: canonicalJson({
        specVersion: WEBHOOK_PAYLOAD_VERSION,
        id,
        type: WEBHOOK_TEST_TYPE,
        data: {
          endpointId,
          projectId,
          createdAt: now().toISOString(),
        },
      }),
    };
    await repository.insertTestDelivery(delivery);
    return delivery;
  }

  async function listDeliveries(
    projectId: string,
    filter: WebhookDeliveryFilter,
  ): Promise<WebhookDeliveryRecord[]> {
    return repository.listDeliveries(projectId, filter);
  }

  /**
   * Send a delivery that exhausted its retries again. The same row goes back
   * to `pending` -- same id, same payload -- so a consumer that deduplicates on
   * the payload's `id` treats it as the event it missed, not a new one, and
   * the worker gives it a full retry budget from now.
   *
   * Only `failed` rows: a `pending` one is already on its way, and resending a
   * `delivered` one is a different feature (the consumer acknowledged it).
   */
  async function redeliver(
    projectId: string,
    deliveryId: string,
  ): Promise<WebhookDeliveryRecord> {
    const delivery = await repository.findDelivery(projectId, deliveryId);
    if (!delivery) {
      throw new WebhookServiceError(
        "delivery_not_found",
        "Webhook delivery does not exist for this project",
      );
    }
    const endpoint = await requireEndpoint(projectId, delivery.endpointId);
    if (!endpoint.active) {
      // The worker never claims a disabled endpoint's rows, so requeueing
      // would only park it as `pending` forever.
      throw new WebhookServiceError(
        "endpoint_disabled",
        "The webhook endpoint is disabled",
      );
    }
    const requeued =
      delivery.status === "failed"
        ? await repository.requeueFailedDelivery(projectId, deliveryId, now())
        : null;
    if (!requeued) {
      throw new WebhookServiceError(
        "delivery_not_failed",
        "Only a failed webhook delivery can be sent again",
      );
    }
    return requeued;
  }

  return {
    createEndpoint,
    listEndpoints,
    rotateSecret,
    disableEndpoint,
    sendTestDelivery,
    listDeliveries,
    redeliver,
  };
}

export type WebhookService = ReturnType<typeof createWebhookService>;
