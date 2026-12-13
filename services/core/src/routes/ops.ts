import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { AuthEnvironment } from "../middleware/auth";
import { renderPrometheusMetrics } from "../ops/metrics";
import { apiErrorSchema } from "../types";

/**
 * Operational visibility: one project-scoped read that
 * answers "is anything stuck?" without SQL. The API's only authentication is
 * a project key, so this is per-project; a cross-account operator console
 * wants real operator auth first and is deliberately out of scope here.
 */

const opsQuerySchema = z.object({
  /** Override the configured stuck threshold for this read. Clamped to sane bounds. */
  stuckThresholdMs: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(86_400_000)
    .optional(),
});

const opsInvoicesSummarySchema = z
  .object({
    byStatus: z.record(z.string(), z.number().int()),
    nonTerminalCount: z.number().int(),
    oldestNonTerminalAgeMs: z.number().nullable(),
    stuckCount: z.number().int(),
    stuckOldestAgeMs: z.number().nullable(),
    /** Oldest first; capped so a pathological backlog cannot flood the response. */
    stuckIds: z.array(z.uuid()),
  })
  .openapi("OpsInvoicesSummary");

const opsDeliveriesSummarySchema = z
  .object({
    pending: z.number().int(),
    failed: z.number().int(),
    oldestPendingAgeMs: z.number().nullable(),
  })
  .openapi("OpsDeliveriesSummary");

const opsRepresentationsSummarySchema = z
  .object({
    pending: z.number().int(),
    failed: z.number().int(),
    /** Seconds, not ms -- unlike the other summary blocks. Null (never 0) when nothing is pending. */
    oldestPendingAgeSeconds: z.number().nullable(),
  })
  .openapi("OpsRepresentationsSummary");

const opsSummaryResponseSchema = z
  .object({
    invoices: opsInvoicesSummarySchema,
    webhookDeliveries: opsDeliveriesSummarySchema,
    representations: opsRepresentationsSummarySchema,
    generatedAt: z.string().datetime({ offset: true }),
  })
  .openapi("OpsSummaryResponse");

export interface OpsRouteDependencies {
  opsSummary: (input: {
    projectId: string;
    stuckThresholdMs: number;
    stuckSampleLimit: number;
  }) => Promise<{
    invoices: {
      byStatus: Record<string, number>;
      nonTerminalCount: number;
      oldestNonTerminalAgeMs: number | null;
      stuckCount: number;
      stuckOldestAgeMs: number | null;
      stuckIds: string[];
    };
    webhookDeliveries: {
      pending: number;
      failed: number;
      oldestPendingAgeMs: number | null;
    };
    representations: {
      pending: number;
      failed: number;
      oldestPendingAgeSeconds: number | null;
    };
  }>;
  stuckThresholdMs: number;
  stuckSampleLimit: number;
}


export function createOpsRoutes(dependencies: OpsRouteDependencies) {
  const routes = new OpenAPIHono<AuthEnvironment>();

  routes.openapi(
    createRoute({
      method: "get",
      path: "/summary",
      tags: ["Ops"],
      summary:
        "Operational summary: invoice status counts, stuck documents, webhook delivery backlog, PDF render backlog",
      description:
        "A document is STUCK when it has sat in any non-terminal status longer than the stuck threshold (configurable per read via ?stuckThresholdMs=). Hacienda's own SLA for reaching a verdict is three hours, so the default flags well before that. Webhook delivery counts span every endpoint of the calling project. Representation counts span every PDF render owed to the calling project's accepted invoices -- a render failure never moves fiscal state, so this is how an unfinished render becomes visible instead of silent.",
      security: [{ BearerAuth: [] }],
      request: { query: opsQuerySchema },
      responses: {
        200: {
          description: "The current operational picture.",
          content: { "application/json": { schema: opsSummaryResponseSchema } },
        },
        400: {
          description: "Invalid query parameter.",
          content: { "application/json": { schema: apiErrorSchema } },
        },
        401: {
          description: "Bearer authentication failed.",
          content: { "application/json": { schema: apiErrorSchema } },
        },
      },
    }),
    async (context) => {
      const query = context.req.valid("query");
      const project = context.get("project");

      const summary = await dependencies.opsSummary({
        projectId: project.id,
        stuckThresholdMs:
          query.stuckThresholdMs ?? dependencies.stuckThresholdMs,
        stuckSampleLimit: dependencies.stuckSampleLimit,
      });

      return context.json(
        { ...summary, generatedAt: new Date().toISOString() },
        200,
      );
    },
  );

  /**
   * Prometheus exposition for the calling project.
   *
   * Registered with `routes.get` rather than `routes.openapi` on purpose: the
   * response is `text/plain` in a format OpenAPI cannot usefully describe, and
   * a schema that pretended otherwise would be a worse lie than an omission.
   * The description lives in `ops/metrics.ts`.
   *
   * Scoped to one project, like `/summary` and for the same reason: a project
   * key is the only authentication the API has. A scraper runs one target per
   * project. The cross-account view item 7 also left out still needs real
   * operator auth, and is deliberately absent rather than approximated.
   */
  routes.get("/metrics", async (context) => {
    const project = context.get("project");

    const summary = await dependencies.opsSummary({
      projectId: project.id,
      stuckThresholdMs: dependencies.stuckThresholdMs,
      stuckSampleLimit: dependencies.stuckSampleLimit,
    });

    return context.text(renderPrometheusMetrics(summary, { projectId: project.id }), 200, {
      // The version the exposition format calls for; a scraper that sees no
      // version header falls back to guessing.
      "content-type": "text/plain; version=0.0.4; charset=utf-8",
      // Never cached: a stale scrape is a lie with a timestamp on it.
      "cache-control": "no-store",
    });
  });

  return routes;
}
