import { OpenAPIHono } from "@hono/zod-openapi";
import { Scalar } from "@scalar/hono-api-reference";
import { join } from "node:path";
import type { AuthEnvironment } from "./middleware/auth";

/**
 * Where the interactive reference loads its script from.
 *
 * It is served by the engine itself, from a bundle vendored under
 * `resources/scalar/`, rather than from a CDN: a self-hosted deployment is
 * often on a network with no route to the internet, and a reference page that
 * renders blank there is a page nobody reads. The file is pinned by SHA-256
 * like the other vendored resources, and the bytes are read on first request so
 * a deployment that never opens `/docs` never pays for it.
 */
const SCALAR_SCRIPT_PATH = "/docs/scalar.js";
const SCALAR_BUNDLE = join(import.meta.dir, "../resources/scalar/standalone.js");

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

  app.get(SCALAR_SCRIPT_PATH, () => {
    const bundle = Bun.file(SCALAR_BUNDLE);
    return new Response(bundle, {
      headers: {
        "Content-Type": "text/javascript; charset=utf-8",
        // The bundle is pinned to one version, so it can be cached for a long time.
        "Cache-Control": "public, max-age=604800",
      },
    });
  });

  app.get(
    "/docs",
    Scalar({
      pageTitle: "Timbre Core API Reference",
      url: "/openapi.json",
      cdn: SCALAR_SCRIPT_PATH,
      // The viewer must not reach third parties: no hosted fonts, no
      // telemetry, no hosted MCP/agent registry. A self-hosted engine can
      // run with no internet at all, and a fiscal API should not announce
      // itself to anyone.
      withDefaultFonts: false,
      telemetry: false,
      showDeveloperTools: "never",
      mcp: { disabled: true },
      agent: { disabled: true },
    }),
  );
}
