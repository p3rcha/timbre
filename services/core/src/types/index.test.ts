import { describe, expect, test } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import {
  apiErrorSchema,
  healthResponseSchema,
  idempotencyKeySchema,
  validationApiErrorSchema,
} from "./index";
import type { ApiErrorBody } from "./index";

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <Value>() =>
    Value extends Right ? 1 : 2
    ? (<Value>() => Value extends Right ? 1 : 2) extends <Value>() =>
        Value extends Left ? 1 : 2
      ? true
      : false
    : false;

const apiErrorBodyMatchesSchema: Equal<
  ApiErrorBody,
  ReturnType<typeof validationApiErrorSchema.parse>
> = true;

describe("shared API schemas", () => {
  test("requires a UUID idempotency key", () => {
    expect(idempotencyKeySchema.safeParse("not-a-uuid").success).toBeFalse();
  });

  test("accepts a healthy response", () => {
    const result = healthResponseSchema.parse({ status: "ok" });

    expect(result.status).toBe("ok");
  });

  test("accepts an API error response", () => {
    const result = apiErrorSchema.parse({
      error: "invoice_not_found",
      message: "Invoice does not exist",
    });

    expect(result.error).toBe("invoice_not_found");
  });

  test("generates the reusable OpenAPI 3.1 components", () => {
    const app = new OpenAPIHono();
    app.openAPIRegistry.registerPath({
      method: "post",
      path: "/invoices",
      responses: {
        400: {
          description: "Validation error",
          content: {
            "application/json": { schema: validationApiErrorSchema },
          },
        },
        404: {
          description: "API error",
          content: { "application/json": { schema: apiErrorSchema } },
        },
        503: {
          description: "Health response",
          content: { "application/json": { schema: healthResponseSchema } },
        },
      },
    });

    const document = app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Shared schema test", version: "1.0.0" },
    });
    const schemas = document.components?.schemas;

    expect(document.openapi).toBe("3.1.0");
    expect(schemas).toHaveProperty("ApiError");
    expect(schemas).toHaveProperty("ValidationApiError");
    expect(schemas).toHaveProperty("HealthResponse");
    expect(schemas?.ApiError).toMatchObject({
      properties: { error: { type: "string" }, message: { type: "string" } },
      required: ["error", "message"],
    });
    expect(schemas?.ValidationApiError).toMatchObject({
      allOf: [
        { $ref: "#/components/schemas/ApiError" },
        { properties: { issues: { type: "array" } } },
      ],
    });
    expect(schemas?.ValidationApiError).not.toHaveProperty(
      "allOf.1.required",
    );
    expect(apiErrorBodyMatchesSchema).toBeTrue();
  });
});
