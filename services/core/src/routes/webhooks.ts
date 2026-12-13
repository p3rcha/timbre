import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import type { AuthEnvironment } from "../middleware/auth";
import {
  createWebhookEndpointSchema,
  createdWebhookEndpointResponseSchema,
  listDeliveriesQuerySchema,
  rotateWebhookSecretQuerySchema,
  rotatedWebhookSecretResponseSchema,
  testWebhookDeliveryResponseSchema,
  webhookDeliveriesResponseSchema,
  webhookDeliveryResponseSchema,
  webhookEndpointResponseSchema,
  webhookEndpointsResponseSchema,
  type WebhookDeliveryResponse,
  type WebhookEndpointResponse,
} from "../webhooks/schemas";
import {
  WebhookServiceError,
  type CreateWebhookEndpointCommand,
  type CreatedWebhookEndpoint,
  type RotatedWebhookSecret,
  type WebhookDeliveryFilter,
  type WebhookDeliveryRecord,
  type WebhookEndpointRecord,
  type WebhookServiceErrorCode,
  type WebhookTestDelivery,
} from "../webhooks/service";
import { apiErrorSchema, validationApiErrorSchema } from "../types";

/**
 * Webhook administration: register endpoints, rotate signing secrets,
 * send a test delivery, read delivery evidence, and resend a failed delivery. Handlers here only translate
 * HTTP; every rule lives in `webhooks/service.ts`.
 */

export interface WebhookRouteDependencies {
  createEndpoint(
    projectId: string,
    command: CreateWebhookEndpointCommand,
  ): Promise<CreatedWebhookEndpoint>;
  listEndpoints(projectId: string): Promise<WebhookEndpointRecord[]>;
  rotateSecret(
    projectId: string,
    endpointId: string,
    options: { overlapSeconds?: number | undefined },
  ): Promise<RotatedWebhookSecret>;
  disableEndpoint(
    projectId: string,
    endpointId: string,
  ): Promise<WebhookEndpointRecord>;
  sendTestDelivery(
    projectId: string,
    endpointId: string,
  ): Promise<WebhookTestDelivery>;
  listDeliveries(
    projectId: string,
    filter: WebhookDeliveryFilter,
  ): Promise<WebhookDeliveryRecord[]>;
  redeliver(
    projectId: string,
    deliveryId: string,
  ): Promise<WebhookDeliveryRecord>;
}

const ERROR_STATUS: Record<WebhookServiceErrorCode, 404 | 409 | 422> = {
  endpoint_not_found: 404,
  endpoint_disabled: 409,
  delivery_not_found: 404,
  delivery_not_failed: 409,
  duplicate_endpoint: 409,
  invalid_endpoint_url: 422,
};

function jsonError<Status extends ContentfulStatusCode>(
  context: Context,
  error: string,
  message: string,
  status: Status,
  issues?: unknown[],
) {
  return context.json(
    issues !== undefined ? { error, message, issues } : { error, message },
    status,
  );
}

function handleServiceError(context: Context, error: unknown) {
  if (!(error instanceof WebhookServiceError)) {
    throw error;
  }
  return jsonError(
    context,
    error.code,
    error.message,
    ERROR_STATUS[error.code],
  ) as never;
}

function endpointResponse(
  endpoint: WebhookEndpointRecord,
): WebhookEndpointResponse {
  return {
    id: endpoint.id,
    url: endpoint.url,
    description: endpoint.description,
    active: endpoint.active,
    createdAt: endpoint.createdAt.toISOString(),
    disabledAt: endpoint.disabledAt ? endpoint.disabledAt.toISOString() : null,
  };
}

function deliveryResponse(
  delivery: WebhookDeliveryRecord,
): WebhookDeliveryResponse {
  return {
    id: delivery.id,
    endpointId: delivery.endpointId,
    invoiceId: delivery.invoiceId,
    eventType: delivery.eventType,
    status: delivery.status,
    attempts: delivery.attempts,
    nextAttemptAt: delivery.nextAttemptAt.toISOString(),
    lastStatusCode: delivery.lastStatusCode,
    lastResponseSample: delivery.lastResponseSample,
    lastError: delivery.lastError,
    lastDurationMs: delivery.lastDurationMs,
    deliveredAt: delivery.deliveredAt
      ? delivery.deliveredAt.toISOString()
      : null,
    createdAt: delivery.createdAt.toISOString(),
  };
}

const endpointIdParamSchema = z.object({
  id: z.uuid().openapi({
    param: { name: "id", in: "path" },
    description: "UUID of the webhook endpoint.",
    example: "eeeeeeee-0000-4000-8000-000000000001",
  }),
});

const createEndpointRoute = createRoute({
  method: "post",
  path: "/endpoints",
  tags: ["Webhooks"],
  summary: "Register a webhook endpoint",
  description:
    "Creates an endpoint and issues its first signing secret. The secret is " +
    "returned exactly once and cannot be read again.",
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createWebhookEndpointSchema } },
    },
  },
  responses: {
    201: {
      description: "The endpoint was created; the response carries its secret.",
      content: {
        "application/json": { schema: createdWebhookEndpointResponseSchema },
      },
    },
    400: {
      description: "The request payload is invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    409: {
      description: "This project already has an endpoint with that URL.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    422: {
      description: "The URL is not an acceptable delivery destination.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const listEndpointsRoute = createRoute({
  method: "get",
  path: "/endpoints",
  tags: ["Webhooks"],
  summary: "List this project's webhook endpoints",
  security: [{ BearerAuth: [] }],
  responses: {
    200: {
      description: "The project's endpoints. Never includes secrets.",
      content: {
        "application/json": { schema: webhookEndpointsResponseSchema },
      },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const rotateSecretRoute = createRoute({
  method: "post",
  path: "/endpoints/{id}/secrets",
  tags: ["Webhooks"],
  summary: "Rotate an endpoint's signing secret",
  description:
    "Issues a new secret while the previous one keeps signing for the overlap " +
    "window, so a consumer can adopt the new secret without a coordinated deploy. " +
    "During the overlap Timbre-Signature carries one v1 value per active secret.",
  security: [{ BearerAuth: [] }],
  request: {
    params: endpointIdParamSchema,
    query: rotateWebhookSecretQuerySchema,
  },
  responses: {
    200: {
      description: "The new secret, shown exactly once.",
      content: {
        "application/json": { schema: rotatedWebhookSecretResponseSchema },
      },
    },
    400: {
      description: "The path or query parameter is invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "The endpoint does not exist for this project.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const disableEndpointRoute = createRoute({
  method: "delete",
  path: "/endpoints/{id}",
  tags: ["Webhooks"],
  summary: "Disable a webhook endpoint",
  description:
    "Deactivates the endpoint. New events stop fanning out to it; already-created " +
    "deliveries are kept as evidence and are not attempted while it is disabled.",
  security: [{ BearerAuth: [] }],
  request: { params: endpointIdParamSchema },
  responses: {
    200: {
      description: "The endpoint is now disabled.",
      content: {
        "application/json": { schema: webhookEndpointResponseSchema },
      },
    },
    400: {
      description: "The path parameter is invalid.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "The endpoint does not exist for this project.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const testDeliveryRoute = createRoute({
  method: "post",
  path: "/endpoints/{id}/test",
  tags: ["Webhooks"],
  summary: "Enqueue a test delivery",
  description:
    "Enqueues a `webhook.test` payload through the ordinary outbox, so it is " +
    "signed and retried exactly like a real notification.",
  security: [{ BearerAuth: [] }],
  request: { params: endpointIdParamSchema },
  responses: {
    202: {
      description: "The test delivery was enqueued.",
      content: {
        "application/json": { schema: testWebhookDeliveryResponseSchema },
      },
    },
    400: {
      description: "The path parameter is invalid.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "The endpoint does not exist for this project.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    409: {
      description: "The endpoint is disabled.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const listDeliveriesRoute = createRoute({
  method: "get",
  path: "/deliveries",
  tags: ["Webhooks"],
  summary: "List webhook delivery evidence",
  security: [{ BearerAuth: [] }],
  request: { query: listDeliveriesQuerySchema },
  responses: {
    200: {
      description: "Matching deliveries, newest first.",
      content: {
        "application/json": { schema: webhookDeliveriesResponseSchema },
      },
    },
    400: {
      description: "A query parameter is invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const deliveryIdParamSchema = z.object({
  id: z.uuid().openapi({
    param: { name: "id", in: "path" },
    description: "UUID of the webhook delivery.",
    example: "dddddddd-0000-4000-8000-000000000001",
  }),
});

const redeliverRoute = createRoute({
  method: "post",
  path: "/deliveries/{id}/redeliver",
  tags: ["Webhooks"],
  summary: "Send a failed delivery again",
  description:
    "Puts a delivery that exhausted its retries back in the outbox, due now " +
    "and with a full retry budget. It keeps its id and payload, so a consumer " +
    "that deduplicates on the payload `id` sees the event it missed, not a new one.",
  security: [{ BearerAuth: [] }],
  request: { params: deliveryIdParamSchema },
  responses: {
    202: {
      description: "The delivery is pending again.",
      content: {
        "application/json": { schema: webhookDeliveryResponseSchema },
      },
    },
    400: {
      description: "The path parameter is invalid.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "The delivery does not exist for this project.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    409: {
      description:
        "The delivery has not failed, or its endpoint is disabled.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

function invalidRequestHook(
  result:
    | { success: true }
    | { success: false; target: string; error: { issues: unknown[] } },
  context: Context,
) {
  if (result.success) {
    return;
  }
  if (result.target === "param") {
    return jsonError(
      context,
      "invalid_path_parameter",
      "Path parameter is invalid",
      400,
    );
  }
  if (result.target === "query") {
    return jsonError(
      context,
      "invalid_query_parameter",
      "Query parameter is invalid",
      400,
      result.error.issues,
    );
  }
  return jsonError(
    context,
    "invalid_payload",
    "Request payload is invalid",
    400,
    result.error.issues,
  );
}

export function createWebhookRoutes(
  dependencies: WebhookRouteDependencies,
): OpenAPIHono<AuthEnvironment> {
  const routes = new OpenAPIHono<AuthEnvironment>();

  routes.openapi(
    createEndpointRoute,
    async (context) => {
      const body = context.req.valid("json");
      const project = context.get("project");
      try {
        const created = await dependencies.createEndpoint(project.id, {
          url: body.url,
          description: body.description,
        });
        return context.json(
          {
            endpoint: endpointResponse(created.endpoint),
            secret: created.secret,
          },
          201,
        );
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  routes.openapi(listEndpointsRoute, async (context) => {
    const project = context.get("project");
    const endpoints = await dependencies.listEndpoints(project.id);
    return context.json({ endpoints: endpoints.map(endpointResponse) }, 200);
  });

  routes.openapi(
    rotateSecretRoute,
    async (context) => {
      const { id } = context.req.valid("param");
      const { overlapSeconds } = context.req.valid("query");
      const project = context.get("project");
      try {
        const rotated = await dependencies.rotateSecret(project.id, id, {
          overlapSeconds,
        });
        return context.json(
          {
            endpoint: endpointResponse(rotated.endpoint),
            secret: rotated.secret,
            previousSecretsExpireAt:
              rotated.previousSecretsExpireAt.toISOString(),
          },
          200,
        );
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  routes.openapi(
    disableEndpointRoute,
    async (context) => {
      const { id } = context.req.valid("param");
      const project = context.get("project");
      try {
        const disabled = await dependencies.disableEndpoint(project.id, id);
        return context.json(endpointResponse(disabled), 200);
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  routes.openapi(
    testDeliveryRoute,
    async (context) => {
      const { id } = context.req.valid("param");
      const project = context.get("project");
      try {
        const delivery = await dependencies.sendTestDelivery(project.id, id);
        return context.json(
          { deliveryId: delivery.id, eventType: delivery.eventType },
          202,
        );
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  routes.openapi(
    listDeliveriesRoute,
    async (context) => {
      const query = context.req.valid("query");
      const project = context.get("project");
      const deliveries = await dependencies.listDeliveries(project.id, {
        invoiceId: query.invoiceId,
        status: query.status,
        limit: query.limit,
      });
      return context.json(
        { deliveries: deliveries.map(deliveryResponse) },
        200,
      );
    },
    invalidRequestHook,
  );

  routes.openapi(
    redeliverRoute,
    async (context) => {
      const { id } = context.req.valid("param");
      const project = context.get("project");
      try {
        const requeued = await dependencies.redeliver(project.id, id);
        return context.json(deliveryResponse(requeued), 202);
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  return routes;
}
