import { z } from "@hono/zod-openapi";

/**
 * API-facing request/response schemas for webhook configuration and delivery
 * evidence, mirroring `invoices/schemas.ts` so the HTTP surface stays
 * decoupled from the service and persistence layers.
 *
 * Note what has no schema here: there is no field anywhere that returns a signing
 * secret. `secret` appears only in the create and rotate RESPONSES, once.
 */

export const webhookDeliveryStatusSchema = z
  .enum(["pending", "delivered", "failed"])
  .openapi("WebhookDeliveryStatus");

export const createWebhookEndpointSchema = z
  .strictObject({
    url: z.url().openapi({
      description:
        "HTTPS destination for signed webhook deliveries. Plain http is accepted only for loopback addresses in local development.",
      example: "https://example.com/hooks/timbre",
    }),
    description: z.string().max(200).optional().openapi({
      description: "Optional operator note identifying this endpoint.",
      example: "Billing service, production",
    }),
  })
  .openapi("CreateWebhookEndpointRequest");

export const webhookEndpointResponseSchema = z
  .object({
    id: z.uuid(),
    url: z.string(),
    description: z.string().nullable(),
    active: z.boolean(),
    createdAt: z.string(),
    disabledAt: z.string().nullable(),
  })
  .openapi("WebhookEndpointResponse");

export const webhookEndpointsResponseSchema = z
  .object({ endpoints: z.array(webhookEndpointResponseSchema) })
  .openapi("WebhookEndpointsResponse");

/** The only two responses that ever carry a secret, and only at issue time. */
export const createdWebhookEndpointResponseSchema = z
  .object({
    endpoint: webhookEndpointResponseSchema,
    secret: z.string().openapi({
      description:
        "The signing secret, shown exactly once. Timbre stores it encrypted and cannot display it again; rotate to obtain a new one.",
      example: "whsec_Zm9vYmFyYmF6cXV1eA",
    }),
  })
  .openapi("CreatedWebhookEndpointResponse");

/**
 * Rotation's single knob is a query parameter rather than a body so the common
 * call — "rotate with the server's configured overlap" — is a POST with no body
 * at all, which no JSON body validator has to interpret.
 */
export const rotateWebhookSecretQuerySchema = z.object({
  overlapSeconds: z.coerce
    .number()
    .int()
    .min(0)
    .max(2_592_000)
    .optional()
    .openapi({
      param: { name: "overlapSeconds", in: "query", required: false },
      description:
        "How long the previous secret keeps signing alongside the new one. Defaults to the server's configured overlap; 0 is an immediate cutover.",
      example: 86_400,
    }),
});

export const rotatedWebhookSecretResponseSchema = z
  .object({
    endpoint: webhookEndpointResponseSchema,
    secret: z.string(),
    previousSecretsExpireAt: z.string().openapi({
      description:
        "Instant at which every previous secret stops signing. Until then both generations appear as separate v1 values in Timbre-Signature.",
    }),
  })
  .openapi("RotatedWebhookSecretResponse");

export const webhookDeliveryResponseSchema = z
  .object({
    id: z.uuid().openapi({
      description:
        "Delivery identifier, also sent as Timbre-Delivery-Id and inside the payload. Stable across retries — deduplicate on it.",
    }),
    endpointId: z.uuid(),
    invoiceId: z.uuid().nullable(),
    eventType: z.string(),
    status: webhookDeliveryStatusSchema,
    attempts: z.number().int(),
    nextAttemptAt: z.string(),
    lastStatusCode: z.number().int().nullable(),
    lastResponseSample: z.string().nullable().openapi({
      description:
        "Bounded, redacted sample of the consumer's most recent response body.",
    }),
    lastError: z.string().nullable(),
    lastDurationMs: z.number().int().nullable(),
    deliveredAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi("WebhookDeliveryResponse");

export const webhookDeliveriesResponseSchema = z
  .object({ deliveries: z.array(webhookDeliveryResponseSchema) })
  .openapi("WebhookDeliveriesResponse");

export const testWebhookDeliveryResponseSchema = z
  .object({
    deliveryId: z.uuid(),
    eventType: z.string(),
  })
  .openapi("TestWebhookDeliveryResponse");

export const listDeliveriesQuerySchema = z.object({
  invoiceId: z.uuid().optional().openapi({
    param: { name: "invoiceId", in: "query", required: false },
    description: "Only deliveries reporting this invoice.",
  }),
  status: webhookDeliveryStatusSchema.optional().openapi({
    param: { name: "status", in: "query", required: false },
    description: "Only deliveries in this state.",
  }),
  limit: z.coerce.number().int().min(1).max(200).default(50).openapi({
    param: { name: "limit", in: "query", required: false },
    description: "Maximum deliveries to return, newest first.",
  }),
});

export type WebhookEndpointResponse = z.infer<
  typeof webhookEndpointResponseSchema
>;
export type WebhookDeliveryResponse = z.infer<
  typeof webhookDeliveryResponseSchema
>;
