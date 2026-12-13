import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { AuthEnvironment } from "../middleware/auth";
import { apiErrorSchema } from "../types";

/**
 * What the calling project's account has filed this month, and what it may.
 *
 * ## Why this exists at all
 *
 * The ceiling is enforced here, in the engine, because a vendor's integration
 * files documents against this service directly — a control plane counting
 * its own synced mirror would be counting something that lags the thing it
 * gates. But the customer is shown their usage by that control plane, and a
 * panel that computed the figure for itself would eventually show 47/50 over
 * an engine that had already refused the 48th.
 *
 * So the number a customer READS and the number they are HELD TO come from
 * the same call: `readDocumentAllowance`. This route is that call, published.
 *
 * ## Sandbox answers a count and no ceiling
 *
 * True, and deliberately not a special case or an error. Sandbox is unbounded
 * by design, and a caller that had to know which environments were metered
 * before it could ask would be a caller that breaks the day one of them
 * changes.
 */

const usageResponseSchema = z
  .object({
    environment: z.enum(["sandbox", "production"]).openapi({
      description:
        "The environment this usage belongs to, taken from the calling project — never from the request.",
      example: "production",
    }),
    documentsThisMonth: z.number().int().openapi({
      description:
        "Documents FINALIZED by this account in the current Costa Rican calendar month. Counts a document Hacienda later rejected: it consumed a consecutive, a signature and a place in the queue. Does not count drafts, which are not filed documents.",
      example: 47,
    }),
    monthlyDocumentLimit: z
      .number()
      .int()
      .nullable()
      .openapi({
        description:
          "How many documents this account may finalize this month, or null for no ceiling. Null is the state every account is in until a deployment sets a number, and sandbox is always null. When the count reaches the ceiling, finalizing answers 429 'document_limit_reached' until the month turns or the ceiling moves.",
        example: 500,
      }),
    /**
     * Served rather than left to the caller, for the same reason the engine
     * decides certificate expiry: the month boundary is Costa Rican, and a
     * panel computing it from a browser clock would name the wrong month for
     * six hours of every first-of-the-month.
     */
    periodStart: z.string().datetime({ offset: true }).openapi({
      description:
        "When the current counting period began: midnight on the first of the month in Costa Rica (UTC-6, no DST). Served rather than derived by the caller, so a panel and the engine cannot disagree about which month a document belongs to.",
      example: "2026-08-01T00:00:00-06:00",
    }),
  })
  .openapi("UsageResponse");

export interface UsageRouteDependencies {
  /**
   * The SAME read the invoice service enforces against, which is the whole
   * point of this route. It resolves the environment from the project rather
   * than accepting one, so a caller cannot ask about an environment that is
   * not theirs.
   */
  readUsage: (projectId: string) => Promise<{
    environment: "sandbox" | "production";
    documentsThisMonth: number;
    monthlyDocumentLimit: number | null;
    periodStart: string;
  }>;
}

export function createUsageRoutes(dependencies: UsageRouteDependencies) {
  const routes = new OpenAPIHono<AuthEnvironment>();

  routes.openapi(
    createRoute({
      method: "get",
      path: "/",
      tags: ["Usage"],
      summary: "Documents filed this month against this account's allowance",
      description:
        "The same figures the engine enforces against, so a caller displaying them can never disagree with a refusal. The environment is the calling project's own and is not a parameter — a project is pinned to one environment for life, and accepting one from the caller would be a tenant identifier somebody would try changing.",
      security: [{ BearerAuth: [] }],
      responses: {
        200: {
          description: "This month's usage and the ceiling it is measured against.",
          content: { "application/json": { schema: usageResponseSchema } },
        },
        401: {
          description: "Bearer authentication failed.",
          content: { "application/json": { schema: apiErrorSchema } },
        },
      },
    }),
    async (context) => {
      const project = context.get("project");
      const usage = await dependencies.readUsage(project.id);

      return context.json(usage, 200);
    },
  );

  return routes;
}
