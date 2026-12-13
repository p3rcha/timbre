import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import type { AuthEnvironment } from "../middleware/auth";
import { createUsageRoutes, type UsageRouteDependencies } from "./usage";

const PROJECT_ID = "project-1";

function appFor(dependencies: UsageRouteDependencies) {
  const app = new Hono<AuthEnvironment>();
  app.use("*", async (context, next) => {
    context.set("project", {
      id: PROJECT_ID,
      name: "Project",
      rateLimit: 10,
      environment: "production",
    });
    await next();
  });
  app.route("/usage", createUsageRoutes(dependencies));
  return app;
}

describe("the usage route", () => {
  test("serves the count, the ceiling and the period it covers", async () => {
    const app = appFor({
      readUsage: async () => ({
        environment: "production",
        documentsThisMonth: 47,
        monthlyDocumentLimit: 500,
        periodStart: "2026-08-01T00:00:00-06:00",
      }),
    });

    const response = await app.request("/usage");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      environment: "production",
      documentsThisMonth: 47,
      monthlyDocumentLimit: 500,
      periodStart: "2026-08-01T00:00:00-06:00",
    });
  });

  test("answers about the caller's own project, never one it names", async () => {
    /*
     * The route takes no project parameter at all, and this is what pins
     * that. A usage figure is a tenant fact; the moment it can be asked for
     * by id, somebody will ask for somebody else's.
     */
    const asked: string[] = [];
    const app = appFor({
      readUsage: async (projectId) => {
        asked.push(projectId);
        return {
          environment: "sandbox",
          documentsThisMonth: 3,
          monthlyDocumentLimit: null,
          periodStart: "2026-08-01T00:00:00-06:00",
        };
      },
    });

    await app.request("/usage?projectId=someone-else");

    expect(asked).toEqual([PROJECT_ID]);
  });

  test("a null ceiling is served as null, not as a number", async () => {
    /*
     * Sandbox, and every account a deployment has not given a ceiling. A
     * route that substituted 0 or Infinity here would make the panel say
     * something the engine never claimed -- either that the customer may file
     * nothing, or that a bound exists where none does.
     */
    const app = appFor({
      readUsage: async () => ({
        environment: "sandbox",
        documentsThisMonth: 1_200,
        monthlyDocumentLimit: null,
        periodStart: "2026-08-01T00:00:00-06:00",
      }),
    });

    const body = (await (await app.request("/usage")).json()) as {
      monthlyDocumentLimit: number | null;
    };

    expect(body.monthlyDocumentLimit).toBeNull();
  });
});
