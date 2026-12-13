import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { AuthEnvironment } from "../middleware/auth";
import { identificacionSchema } from "../fiscal/v4.4/invoice-schema";
import {
  receiverValidationPolicySchema,
  receiverValidationResultSchema,
  type ReceiverValidationPolicy,
  type ReceiverValidationResult,
} from "../fiscal/v4.4/receiver";
import { apiErrorSchema, validationApiErrorSchema } from "../types";

/**
 * `identificacion` and `policy` come from `fiscal/v4.4/`, which models the XSD
 * and imports plain `zod` -- it deliberately knows nothing about HTTP. Those
 * schemas are therefore annotated with zod's own `.meta()`, never with
 * `.openapi()`.
 *
 * `.openapi()` is monkey-patched onto `z.ZodType.prototype` by
 * `@hono/zod-openapi`, and zod v4 copies prototype extensions onto each schema
 * at *construction* time. A schema built before that patch runs never gains the
 * method, so `.openapi()` on an imported schema only works when some unrelated
 * module happened to pull in `@hono/zod-openapi` first. `.meta()` is a real zod
 * method, present on every schema, and `@asteasolutions/zod-to-openapi` reads
 * it -- `.meta({ id })` names a component exactly as `.openapi(name)` does.
 *
 * `.openapi()` stays safe on schemas built in this module, because ESM
 * guarantees the `@hono/zod-openapi` import above is fully evaluated first.
 */
const validateReceiverRequestSchema = z
  .strictObject({
    identificacion: identificacionSchema.meta({
      description: "The Receptor identification to validate.",
      example: { tipo: "02", numero: "3101123456" },
    }),
    policy: receiverValidationPolicySchema.optional().meta({
      description:
        "Overrides the server's default receiver-validation policy for this request.",
      example: "required",
    }),
  })
  .openapi("ValidateReceiverRequest");

const validateReceiverRoute = createRoute({
  method: "post",
  path: "/validate",
  tags: ["Receivers"],
  summary: "Validate a Receptor identification against Hacienda's cached taxpayer registry",
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: validateReceiverRequestSchema } },
    },
  },
  responses: {
    200: {
      description: "The receiver validation result.",
      content: { "application/json": { schema: receiverValidationResultSchema } },
    },
    400: {
      description: "The request payload is invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

export interface ReceiverRouteDependencies {
  /** The policy applied when the caller does not supply one explicitly. */
  defaultPolicy: ReceiverValidationPolicy;
  validateReceiver(
    identificacion: unknown,
    policy: ReceiverValidationPolicy,
  ): Promise<ReceiverValidationResult>;
}

export function createReceiverRoutes(
  dependencies: ReceiverRouteDependencies,
): OpenAPIHono<AuthEnvironment> {
  const routes = new OpenAPIHono<AuthEnvironment>();

  routes.openapi(
    validateReceiverRoute,
    async (context) => {
      const body = context.req.valid("json");
      const policy = body.policy ?? dependencies.defaultPolicy;

      const result = await dependencies.validateReceiver(
        body.identificacion,
        policy,
      );

      return context.json(result, 200);
    },
    (result, context) => {
      if (result.success) {
        return;
      }

      return context.json(
        {
          error: "invalid_payload",
          message: "Request payload is invalid",
          issues: result.error.issues,
        },
        400,
      );
    },
  );

  return routes;
}
