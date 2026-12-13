import { Hono } from "hono";
import { z } from "zod";

import { ControlPlaneError, type ControlPlaneService } from "../control/service";

/**
 * The control plane: provisioning accounts, projects and API keys.
 *
 * Mounted at `/core/v1/control` and **only when
 * `TIMBRE_CONTROL_PLANE_TOKEN` is configured** — see `server.ts`. A self-hosted
 * single taxpayer has nothing to provision, so the surface does not exist for
 * it to be probed.
 *
 * ## Not in the OpenAPI document, on purpose
 *
 * The published document describes the API a customer is given. This is the
 * surface the deployment's own control plane uses, authenticated with a
 * different credential, and advertising it alongside the customer routes would
 * invite exactly the confusion the split exists to prevent. It is documented in
 * `docs/architecture/tenancy.md` instead.
 */

const environmentSchema = z.enum(["sandbox", "production"]);

const createAccountSchema = z.strictObject({
  name: z.string().min(1).max(160),
  /**
   * How many taxpayers this account may onboard. Defaults to 1, which is what a
   * self-hosted deployment wants and what every account had before this
   * existed. The engine enforces the number and never learns why it is that
   * number -- the plan behind it is the caller's business.
   */
  maxIssuers: z.number().int().min(1).max(100_000).optional(),
});

const setAllowanceSchema = z.strictObject({
  maxIssuers: z.number().int().min(1).max(100_000),
});

/*
 * `null` is accepted and means "no ceiling" -- it is not a missing value, it
 * is the state every account is in until a deployment decides otherwise, and
 * the only way to put an account back into it.
 */
const setDocumentAllowanceSchema = z.strictObject({
  monthlyDocumentLimit: z.number().int().min(0).max(100_000_000).nullable(),
});

/*
 * Optional capabilities, switched by the plan behind the account. Required
 * rather than optional: there is one feature today, and a body that names
 * none is a caller bug, not a no-op.
 */
const setFeaturesSchema = z.strictObject({
  representationEnabled: z.boolean(),
});

const createProjectSchema = z.strictObject({
  name: z.string().min(1).max(160),
  environment: environmentSchema,
  webhookUrl: z.string().min(1).max(2048),
  rateLimit: z.number().int().min(1).max(10_000_000),
});

const STATUS: Record<string, 400 | 404> = {
  invalid_input: 400,
  account_not_found: 404,
  project_not_found: 404,
  api_key_not_found: 404,
};

export interface ControlRouteDependencies {
  service: ControlPlaneService;
}

export function createControlRoutes(dependencies: ControlRouteDependencies) {
  const routes = new Hono();
  const { service } = dependencies;

  /** Turns a service refusal into its HTTP shape; anything else is a 500. */
  async function guard<T>(
    handler: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; status: 400 | 404; body: unknown }> {
    try {
      return { ok: true, value: await handler() };
    } catch (error) {
      if (error instanceof ControlPlaneError) {
        return {
          ok: false,
          status: STATUS[error.code] ?? 400,
          body: { error: error.code, message: error.message },
        };
      }
      throw error;
    }
  }

  routes.post("/accounts", async (context) => {
    const parsed = createAccountSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) {
      return context.json(
        { error: "invalid_payload", message: "Request payload is invalid" },
        400,
      );
    }

    // `exactOptionalPropertyTypes` is on: passing `maxIssuers: undefined` is
    // not the same as omitting it, so the optional field is only included when
    // the caller actually sent one.
    const result = await guard(() =>
      service.createAccount({
        name: parsed.data.name,
        ...(parsed.data.maxIssuers === undefined
          ? {}
          : { maxIssuers: parsed.data.maxIssuers }),
      }),
    );
    if (!result.ok) return context.json(result.body, result.status);
    return context.json(result.value, 201);
  });

  /**
   * Moves an account's allowance -- a plan change. A downgrade removes nothing:
   * deleting a taxpayer's issuer profile to fit a billing change would destroy
   * a signing certificate over an invoice.
   */
  /**
   * Sets or clears how many real documents the account may file per month.
   *
   * Its own route rather than a field on `/allowance`, because the two
   * numbers are different kinds of thing: one is structural and must be at
   * least 1, the other is a usage ceiling that is legitimately absent.
   */
  routes.post("/accounts/:accountId/document-allowance", async (context) => {
    const parsed = setDocumentAllowanceSchema.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { error: "invalid_payload", message: "Request payload is invalid" },
        400,
      );
    }

    const result = await guard(() =>
      service.setAccountDocumentAllowance({
        id: context.req.param("accountId"),
        monthlyDocumentLimit: parsed.data.monthlyDocumentLimit,
      }),
    );
    if (!result.ok) return context.json(result.body, result.status);
    return context.json(result.value, 200);
  });

  /**
   * Switches an account's optional capabilities. Its own route, like
   * `/document-allowance`, because a boolean capability and a numeric
   * allowance change for different reasons and neither should have to resend
   * the other.
   */
  routes.post("/accounts/:accountId/features", async (context) => {
    const parsed = setFeaturesSchema.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!parsed.success) {
      return context.json(
        { error: "invalid_payload", message: "Request payload is invalid" },
        400,
      );
    }

    const result = await guard(() =>
      service.setAccountFeatures({
        id: context.req.param("accountId"),
        representationEnabled: parsed.data.representationEnabled,
      }),
    );
    if (!result.ok) return context.json(result.body, result.status);
    return context.json(result.value, 200);
  });

  routes.post("/accounts/:accountId/allowance", async (context) => {
    const parsed = setAllowanceSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) {
      return context.json(
        { error: "invalid_payload", message: "Request payload is invalid" },
        400,
      );
    }

    const result = await guard(() =>
      service.setAccountAllowance({
        id: context.req.param("accountId"),
        maxIssuers: parsed.data.maxIssuers,
      }),
    );
    if (!result.ok) return context.json(result.body, result.status);
    return context.json(result.value, 200);
  });

  routes.get("/accounts", async (context) => {
    return context.json({ accounts: await service.listAccounts() }, 200);
  });

  routes.post("/accounts/:accountId/projects", async (context) => {
    const parsed = createProjectSchema.safeParse(await context.req.json().catch(() => null));
    if (!parsed.success) {
      return context.json(
        { error: "invalid_payload", message: "Request payload is invalid" },
        400,
      );
    }

    const result = await guard(() =>
      service.createProject({
        accountId: context.req.param("accountId"),
        ...parsed.data,
      }),
    );
    if (!result.ok) return context.json(result.body, result.status);
    return context.json(result.value, 201);
  });

  routes.get("/accounts/:accountId/projects", async (context) => {
    const result = await guard(() => service.listProjects(context.req.param("accountId")));
    if (!result.ok) return context.json(result.body, result.status);
    return context.json({ projects: result.value }, 200);
  });

  /**
   * Mints a key. The response carries the secret, and it is the ONLY time it
   * exists outside the caller: the store keeps a SHA-256 and no read path can
   * return it again. The caller has to hand it to its customer now or mint
   * another one.
   */
  routes.post("/projects/:projectId/api-keys", async (context) => {
    const result = await guard(() =>
      service.createApiKey({ projectId: context.req.param("projectId") }),
    );
    if (!result.ok) return context.json(result.body, result.status);
    return context.json(
      {
        ...result.value,
        warning:
          "This secret is shown once and cannot be retrieved again. Store it now.",
      },
      201,
    );
  });

  /** Never carries a secret or hash: id, timestamps and revocation only. */
  routes.get("/projects/:projectId/api-keys", async (context) => {
    const result = await guard(() =>
      service.listApiKeys({ projectId: context.req.param("projectId") }),
    );
    if (!result.ok) return context.json(result.body, result.status);
    return context.json({ apiKeys: result.value }, 200);
  });

  routes.post("/api-keys/:apiKeyId/revoke", async (context) => {
    const result = await guard(() =>
      service.revokeApiKey({ id: context.req.param("apiKeyId") }),
    );
    if (!result.ok) return context.json(result.body, result.status);
    return context.json(result.value, 200);
  });

  return routes;
}
