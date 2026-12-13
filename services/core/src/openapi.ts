import { OpenAPIHono } from "@hono/zod-openapi";
import { Scalar } from "@scalar/hono-api-reference";
import type { AuthEnvironment } from "./middleware/auth";

export function registerApiDocumentation(
  app: OpenAPIHono<AuthEnvironment>,
): void {
  app.openAPIRegistry.registerComponent("securitySchemes", "BearerAuth", {
    type: "http",
    scheme: "bearer",
    bearerFormat: "API key",
  });

  app.doc31("/openapi.json", {
    openapi: "3.1.0",
    info: {
      title: "Timbre Core API",
      version: "0.1.0",
      description:
        "Timbre fiscal engine: derives, numbers, signs and submits Costa Rican Factura Electrónica v4.4.",
      license: { name: "AGPL-3.0-only", url: "https://www.gnu.org/licenses/agpl-3.0.html" },
    },
  });

  app.get(
    "/docs",
    Scalar({
      pageTitle: "Timbre Core API Reference",
      url: "/openapi.json",
      cdn: "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.62.9",
    }),
  );
}
