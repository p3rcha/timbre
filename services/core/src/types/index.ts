import { z } from "@hono/zod-openapi";

export const idempotencyKeySchema = z.uuid();

export const healthResponseSchema = z
  .object({ status: z.literal("ok") })
  .openapi("HealthResponse");

export const apiErrorSchema = z
  .object({ error: z.string(), message: z.string() })
  .openapi("ApiError");

export const validationApiErrorSchema = apiErrorSchema
  .extend({ issues: z.array(z.unknown()).optional() })
  .openapi("ValidationApiError");

export type ApiErrorBody = z.infer<typeof validationApiErrorSchema>;
