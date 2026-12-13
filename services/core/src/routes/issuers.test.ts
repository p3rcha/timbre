import { describe, expect, test } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import { Hono } from "hono";
import type { AuthEnvironment } from "../middleware/auth";
import { IssuerServiceError } from "../issuers/service";
import { createIssuerRoutes, type IssuerRouteDependencies } from "./issuers";

const accountId = "account-1";
const projectId = "project-1";
const branchId = "0e9ea6bc-d381-4f2e-bfbd-0f9caa98536c";

const certificateMetadata = {
  subject: "CN=Empresa de Prueba S.A., 2.5.4.5=3101123456, C=CR",
  issuer: "CN=Empresa de Prueba S.A., 2.5.4.5=3101123456, C=CR",
  serialNumber: "01",
  fingerprint: "a".repeat(64),
  notBefore: "2020-01-01T00:00:00.000Z",
  notAfter: "2030-01-01T00:00:00.000Z",
  expired: false,
};

const issuerProfile = {
  id: "issuer-1",
  identification: "3101123456",
  tradeName: "Empresa de Prueba S.A.",
  taxRegime: "normal" as const,
  taxRegimeUpdatedAt: "2026-01-01T00:00:00Z",
  active: true,
  certificate: certificateMetadata,
};

const issuerSummary = {
  id: "issuer-1",
  identification: "3101123456",
  tradeName: "Empresa de Prueba S.A.",
  taxRegime: "normal" as const,
  active: true,
  hasTerminal: true,
  hasCredentials: true,
  credentialStatus: "accepted" as const,
  certificate: null,
};

/**
 * A deliberately odd allowance: neither the column default (1) nor the number
 * a hosted deployment provisions with (25). A response carrying it could only
 * have taken it from the account the dependency reported, so this fixture
 * fails a handler that ever hardcodes or recomputes the ceiling.
 */
const seededMaxIssuers = 7;

const activity = { id: "activity-1", code: "620100", name: "Software", isDefault: true };
const environmentCredential = {
  id: "cred-1",
  environment: "sandbox" as const,
  haciendaUsername: "user@stag.comprobanteselectronicos.go.cr",
  // The write now answers with its own preflight verdict; every fake that
  // stands in for the service has to carry one, because the route maps it
  // straight through.
  verification: { outcome: "accepted" as const, detail: null },
};
const branch = { id: branchId, code: "001", name: "Main", active: true };
const terminal = { id: "terminal-1", code: "01", name: "POS 1", active: true };
const environmentCredentialState = {
  configured: true,
  haciendaUsername: "cpj-3-101-123456@stag.comprobanteselectronicos.go.cr",
  verification: null,
};
const unconfiguredBranding = {
  logoContentType: null,
  logoSha256: null,
  accentColor: null,
  contactPhone: null,
  contactEmail: null,
  contactWebsite: null,
  headerStyle: null,
  logoPosition: null,
  footerNote: null,
  paymentInstructions: null,
  showLineCodes: false,
  qrEnabled: false,
  updatedAt: null,
};
/**
 * A structurally complete 1x1 PNG: signature, a 13-byte IHDR with its length
 * and type, and IEND.
 *
 * The bare 8-byte signature used to stand in for a logo here, and
 * `validateLogo` grew a structural chunk walk that correctly refuses it -- so
 * this test asserted a 200 while the route answered 422. A fixture that only
 * looks like the thing it stands for is a test that stops covering the route
 * the moment the route gets stricter. Mirrors `branding.test.ts`'s
 * `buildMinimalPng`, which is the checker's own definition of "well formed".
 */
const MINIMAL_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  // IHDR: length 13, type, 1x1, bit depth 8, colour type 6, then a CRC this
  // codebase's checker does not validate.
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  // IEND: length 0, type, CRC.
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0x00, 0x00, 0x00, 0x00,
]);

function dependencies(
  overrides: Partial<IssuerRouteDependencies> = {},
): IssuerRouteDependencies {
  return {
    resolveAccountId: async () => accountId,
    onboardIssuerProfile: async () => issuerProfile,
    listIssuers: async () => ({
      issuers: [issuerSummary],
      maxIssuers: seededMaxIssuers,
    }),
    getIssuerProfile: async () => issuerProfile,
    setIssuerActive: async (_accountId, _issuerId, active) => ({
      ...issuerProfile,
      active,
    }),
    uploadCertificate: async () => issuerProfile,
    updateTaxRegime: async () => issuerProfile,
    addActivity: async () => activity,
    listActivities: async () => [activity],
    setEnvironmentCredential: async () => environmentCredential,
    createBranch: async () => branch,
    createTerminal: async () => terminal,
    listBranches: async () => [branch],
    listTerminals: async () => [terminal],
    getEnvironmentCredentialState: async () => environmentCredentialState,
    getBranding: async () => unconfiguredBranding,
    putBranding: async () => unconfiguredBranding,
    ...overrides,
  };
}

/**
 * The issuer a multi-taxpayer caller names. A real UUID, because
 * `issuerQuerySchema` validates the shape and a placeholder string would be
 * rejected at the schema level before any handler ran.
 */
const namedIssuerId = "9f6a1d2c-3b4e-4c5d-8e7f-0a1b2c3d4e5f";
const namedIssuerBranch = {
  id: "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f",
  code: "002",
  name: "Sucursal del segundo emisor",
  active: true,
};

/**
 * Stubs that behave the way `requireIssuer` does for an account holding two
 * issuers: refuse with `issuer_id_required` when none is named, answer for the
 * named one otherwise. This is what turns "the handler returned 200" into
 * "the handler actually delivered the id the caller sent".
 */
function twoIssuerAccount(): Partial<IssuerRouteDependencies> {
  const refuse = () => {
    throw new IssuerServiceError(
      "issuer_id_required",
      "This account holds several issuers; name one with issuerId",
    );
  };
  return {
    listIssuers: async () => ({
      issuers: [
        issuerSummary,
        {
          id: namedIssuerId,
          identification: "3101222222",
          tradeName: "Segundo emisor",
          taxRegime: "normal" as const,
          active: true,
          hasTerminal: true,
          hasCredentials: true,
          credentialStatus: "accepted" as const,
          certificate: null,
        },
      ],
      maxIssuers: seededMaxIssuers,
    }),
    listActivities: async (_accountId, issuerId) =>
      issuerId === namedIssuerId ? [activity] : refuse(),
    listBranches: async (_accountId, issuerId) =>
      issuerId === namedIssuerId ? [namedIssuerBranch] : refuse(),
    listTerminals: async (_accountId, _branchId, issuerId) =>
      issuerId === namedIssuerId ? [terminal] : refuse(),
    getEnvironmentCredentialState: async (_accountId, _environment, issuerId) =>
      issuerId === namedIssuerId ? environmentCredentialState : refuse(),
    setEnvironmentCredential: async (_accountId, _input, issuerId) =>
      issuerId === namedIssuerId ? environmentCredential : refuse(),
    createTerminal: async (_accountId, _branchId, _input, issuerId) =>
      issuerId === namedIssuerId ? terminal : refuse(),
  };
}

function appFor(
  routeDependencies: IssuerRouteDependencies,
  environment: "sandbox" | "production" = "production",
) {
  const app = new Hono<AuthEnvironment>();
  app.use("*", async (context, next) => {
    context.set("project", { id: projectId, name: "Project", rateLimit: 10, environment });
    await next();
  });
  app.route("/issuers", createIssuerRoutes(routeDependencies));
  app.onError((error, context) => {
    return context.json({ error: "service_unavailable", message: String(error) }, 503);
  });
  return app;
}

function jsonRequest(path: string, method: string, body?: unknown) {
  // Hono's `app.route(prefix, subApp)` maps the sub-app's "/" to the bare
  // prefix (no trailing slash).
  const suffix = path === "/" ? "" : path;
  const init: RequestInit = {
    method,
    headers: { "Content-Type": "application/json" },
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  return new Request(`http://localhost/issuers${suffix}`, init);
}

const validOnboardBody = {
  identification: "3101123456",
  tradeName: "Empresa de Prueba S.A.",
  certificateBase64: Buffer.from("fake-pkcs12-bytes").toString("base64"),
  certificatePassword: "correct-horse-battery-staple",
};

describe("issuer routes", () => {
  test("publishes the issuer OpenAPI contract", () => {
    const routes = createIssuerRoutes(dependencies());
    expect(routes).toBeInstanceOf(OpenAPIHono);
    if (!(routes instanceof OpenAPIHono)) {
      throw new Error("Expected issuer routes to use OpenAPIHono");
    }

    const document = routes.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Issuer routes", version: "1.0.0" },
    });

    expect(document.paths?.["/"]?.post).toMatchObject({
      tags: ["Issuers"],
      security: [{ BearerAuth: [] }],
      responses: { "201": {}, "400": {}, "401": {}, "409": {} },
    });
    expect(document.paths?.["/"]?.get).toMatchObject({
      tags: ["Issuers"],
      security: [{ BearerAuth: [] }],
      responses: { "200": {}, "401": {}, "404": {} },
    });
    // A sibling of GET /, not a replacement -- see `listIssuersRoute`'s
    // docstring. No 404 in its responses: an account with no issuers gets an
    // empty array, not an error.
    expect(document.paths?.["/list"]?.get).toMatchObject({
      tags: ["Issuers"],
      security: [{ BearerAuth: [] }],
      responses: { "200": {}, "401": {} },
    });
    expect(document.paths?.["/certificate"]?.put).toMatchObject({
      tags: ["Issuers"],
      responses: { "200": {}, "400": {}, "401": {}, "404": {} },
    });
    expect(document.paths?.["/tax-regime"]?.put).toMatchObject({
      tags: ["Issuers"],
      responses: { "200": {}, "400": {}, "401": {}, "404": {} },
    });
    expect(document.paths?.["/activities"]?.post).toMatchObject({
      tags: ["Issuers"],
      responses: { "201": {}, "400": {}, "401": {}, "404": {}, "409": {} },
    });
    expect(document.paths?.["/activities"]?.get).toMatchObject({
      tags: ["Issuers"],
      responses: { "200": {}, "401": {}, "404": {} },
    });
    expect(
      document.paths?.["/environments/{environment}/credentials"]?.put,
    ).toMatchObject({
      tags: ["Issuers"],
      responses: { "200": {}, "400": {}, "401": {}, "404": {} },
    });
    expect(document.paths?.["/branches"]?.post).toMatchObject({
      tags: ["Issuers"],
      responses: { "201": {}, "400": {}, "401": {}, "404": {}, "409": {} },
    });
    expect(
      document.paths?.["/branches/{branchId}/terminals"]?.post,
    ).toMatchObject({
      tags: ["Issuers"],
      responses: { "201": {}, "400": {}, "401": {}, "404": {}, "409": {} },
    });
    // A route that is not in the document does not ship. 409 is here because
    // reactivating can be refused by the allowance, exactly as onboarding is.
    expect(document.paths?.["/{issuerId}/active"]?.put).toMatchObject({
      tags: ["Issuers"],
      security: [{ BearerAuth: [] }],
      responses: { "200": {}, "400": {}, "401": {}, "404": {}, "409": {} },
    });
  });

  test("the deactivation route takes issuerId in the path, and requires it", () => {
    // Every other issuer route takes an OPTIONAL issuerId query parameter and
    // lets the service resolve a single-issuer account's one profile. This one
    // must not: it decides whether a taxpayer can file, so a published shape
    // that allowed omitting the subject would let a caller silence a company
    // it never named.
    const routes = createIssuerRoutes(dependencies());
    if (!(routes instanceof OpenAPIHono)) {
      throw new Error("Expected issuer routes to use OpenAPIHono");
    }
    const document = routes.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Issuer routes", version: "1.0.0" },
    });

    const parameters = document.paths?.["/{issuerId}/active"]?.put?.parameters;
    expect(parameters).toEqual([
      expect.objectContaining({ name: "issuerId", in: "path", required: true }),
    ]);
  });

  test("the listing reports each taxpayer's active flag", () => {
    // Additive on a published response, and the reason a deactivated taxpayer
    // can stay in the collection instead of vanishing from it.
    const routes = createIssuerRoutes(dependencies());
    if (!(routes instanceof OpenAPIHono)) {
      throw new Error("Expected issuer routes to use OpenAPIHono");
    }
    const document = routes.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Issuer routes", version: "1.0.0" },
    });

    const summary = (
      document.components?.schemas as
        | Record<string, { properties?: Record<string, unknown>; required?: string[] }>
        | undefined
    )?.["IssuerSummaryResponse"];
    expect(summary?.properties?.active).toBeDefined();
    expect(summary?.required).toContain("active");
  });

  test("onboards an issuer profile and decodes the certificate from base64", async () => {
    let receivedCertificate: Uint8Array | undefined;
    const response = await appFor(
      dependencies({
        onboardIssuerProfile: async (accountArg, input) => {
          expect(accountArg).toBe(accountId);
          receivedCertificate = input.certificate;
          return issuerProfile;
        },
      }),
    ).request(jsonRequest("/", "POST", validOnboardBody));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(issuerProfile);
    expect(Buffer.from(receivedCertificate ?? new Uint8Array()).toString()).toBe(
      "fake-pkcs12-bytes",
    );
  });

  test("rejects an invalid onboarding payload", async () => {
    const response = await appFor(dependencies()).request(
      jsonRequest("/", "POST", { ...validOnboardBody, unexpected: true }),
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("invalid_payload");
  });

  test("maps issuer_already_onboarded to 409", async () => {
    const response = await appFor(
      dependencies({
        onboardIssuerProfile: async () => {
          throw new IssuerServiceError(
            "issuer_already_onboarded",
            "This account already has an issuer profile",
          );
        },
      }),
    ).request(jsonRequest("/", "POST", validOnboardBody));

    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("issuer_already_onboarded");
  });

  test("maps certificate validation failures to 400", async () => {
    const response = await appFor(
      dependencies({
        onboardIssuerProfile: async () => {
          throw new IssuerServiceError(
            "certificate_expired",
            "Certificate validity period has expired",
          );
        },
      }),
    ).request(jsonRequest("/", "POST", validOnboardBody));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("certificate_expired");
  });

  test("retrieves the calling account's issuer profile", async () => {
    const response = await appFor(dependencies()).request(
      new Request("http://localhost/issuers"),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(issuerProfile);
  });

  test("returns 404 when no issuer profile exists yet", async () => {
    const response = await appFor(
      dependencies({ getIssuerProfile: async () => null }),
    ).request(new Request("http://localhost/issuers"));

    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe("issuer_not_found");
  });

  test("lists every issuer the account holds", async () => {
    const secondSummary = {
      id: "issuer-2",
      identification: "3101222222",
      tradeName: "Panadería Florense",
      taxRegime: "normal" as const,
      active: true,
      hasTerminal: false,
      hasCredentials: false,
      credentialStatus: "absent" as const,
      certificate: null,
    };
    const response = await appFor(
      dependencies({
        listIssuers: async () => ({
          issuers: [issuerSummary, secondSummary],
          maxIssuers: seededMaxIssuers,
        }),
      }),
    ).request(new Request("http://localhost/issuers/list"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      issuers: [issuerSummary, secondSummary],
      maxIssuers: seededMaxIssuers,
    });
  });

  test("reports the account's stored allowance alongside the issuers", async () => {
    // Without this number a caller can list the taxpayers an account holds
    // but never say how many more it may onboard -- so it either hides the
    // ceiling or offers a create action that can only answer 409
    // `issuer_limit_reached`. Asserted against a seeded 7 rather than the
    // column default so a handler that hardcoded a constant would fail here.
    const response = await appFor(
      dependencies({
        listIssuers: async () => ({ issuers: [], maxIssuers: seededMaxIssuers }),
      }),
    ).request(new Request("http://localhost/issuers/list"));

    expect(response.status).toBe(200);
    expect((await response.json()).maxIssuers).toBe(seededMaxIssuers);
  });

  test("answers an empty list, not a 404, when the account holds none", async () => {
    // A brand-new account having no taxpayers is its normal first state, not
    // an error. `GET /` answers 404 there because it promises ONE profile;
    // this route promises a collection and an empty one is a real answer.
    const response = await appFor(
      dependencies({
        listIssuers: async () => ({ issuers: [], maxIssuers: seededMaxIssuers }),
      }),
    ).request(new Request("http://localhost/issuers/list"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      issuers: [],
      maxIssuers: seededMaxIssuers,
    });
  });

  test("never returns another account's issuers", async () => {
    const response = await appFor(
      dependencies({
        resolveAccountId: async () => "other-account",
        listIssuers: async (accountArg) => ({
          issuers: accountArg === accountId ? [issuerSummary] : [],
          maxIssuers: seededMaxIssuers,
        }),
      }),
    ).request(new Request("http://localhost/issuers/list"));

    expect(response.status).toBe(200);
    expect((await response.json()).issuers).toEqual([]);
  });

  test("reports whether each issuer has a terminal, which is what lets it issue", async () => {
    const withTerminal = { ...issuerSummary, id: "issuer-1", hasTerminal: true };
    const withoutTerminal = {
      id: "issuer-2",
      identification: "3101222222",
      tradeName: "Sin terminal",
      taxRegime: "normal" as const,
      active: true,
      hasTerminal: false,
      hasCredentials: false,
      credentialStatus: "absent" as const,
      certificate: null,
    };
    const response = await appFor(
      dependencies({
        listIssuers: async () => ({
          issuers: [withTerminal, withoutTerminal],
          maxIssuers: seededMaxIssuers,
        }),
      }),
    ).request(new Request("http://localhost/issuers/list"));

    expect(response.status).toBe(200);
    const body = await response.json();
    const byId = Object.fromEntries(
      body.issuers.map((i: { id: string; hasTerminal: boolean }) => [i.id, i.hasTerminal]),
    );
    expect(byId["issuer-1"]).toBe(true);
    expect(Object.values(byId).filter(Boolean)).toHaveLength(1);
    // Never a `canIssue` verdict -- see `listIssuersRoute`'s docstring.
    expect(body.issuers[0]).not.toHaveProperty("canIssue");
  });

  describe("reports credentials for the environment asked about", () => {
    test("forwards the environment query to the service", async () => {
      const seen: string[] = [];

      const app = appFor(
        dependencies({
          listIssuers: async (_accountId: string, environment: string) => {
            seen.push(environment);
            return {
              issuers: [
                {
                  ...issuerSummary,
                  hasCredentials: true,
                  credentialStatus: "accepted" as const,
                  certificate: null,
                },
              ],
              maxIssuers: seededMaxIssuers,
            };
          },
        }),
      );

      const response = await app.request(
        new Request("http://localhost/issuers/list?environment=production"),
      );

      expect(response.status).toBe(200);
      expect(seen).toEqual(["production"]);
    });

    test("defaults to sandbox when the caller names no environment", async () => {
      // The parameter had to stay optional -- this route is published, and a
      // required one would 400 every integrator already calling it. Absent
      // therefore has to mean something, and sandbox is what a caller written
      // before the parameter existed was implicitly asking about.
      const seen: string[] = [];

      const app = appFor(
        dependencies({
          listIssuers: async (_accountId: string, environment: string) => {
            seen.push(environment);
            return {
              issuers: [
                {
                  ...issuerSummary,
                  hasCredentials: false,
                  credentialStatus: "absent" as const,
                  certificate: null,
                },
              ],
              maxIssuers: seededMaxIssuers,
            };
          },
        }),
      );

      await app.request(new Request("http://localhost/issuers/list"));

      expect(seen).toEqual(["sandbox"]);
    });

    test("reports hasCredentials beside hasTerminal", async () => {
      // The pair is the point: a terminal is shared across environments and
      // provisions the numbering, credentials are per environment and are
      // what let the document be filed. `hasTerminal: true` with
      // `hasCredentials: false` is exactly the state a caller must be able to
      // see, because it is the one that looks ready and is not.
      const app = appFor(
        dependencies({
          listIssuers: async () => ({
            issuers: [
              {
                ...issuerSummary,
                hasTerminal: true,
                hasCredentials: false,
                credentialStatus: "absent" as const,
                certificate: null,
              },
            ],
            maxIssuers: seededMaxIssuers,
          }),
        }),
      );

      const response = await app.request(
        new Request("http://localhost/issuers/list?environment=production"),
      );

      const body = (await response.json()) as {
        issuers: { hasTerminal: boolean; hasCredentials: boolean }[];
      };
      expect(body.issuers[0]).toMatchObject({
        hasTerminal: true,
        hasCredentials: false,
      });
    });

    test("reports what Hacienda last said, not merely that a credential is stored", async () => {
      // The state this field exists for: a credential IS stored, so
      // `hasCredentials` is true, and the fiscal worker has recorded that
      // Hacienda refuses it. A readiness check reading only `hasCredentials`
      // would put a green check over a credential the engine itself knows is
      // refused.
      const app = appFor(
        dependencies({
          listIssuers: async () => ({
            issuers: [
              {
                ...issuerSummary,
                hasTerminal: true,
                hasCredentials: true,
                credentialStatus: "rejected" as const,
                certificate: null,
              },
            ],
            maxIssuers: seededMaxIssuers,
          }),
        }),
      );

      const response = await app.request(
        new Request("http://localhost/issuers/list?environment=production"),
      );

      const body = (await response.json()) as {
        issuers: { hasCredentials: boolean; credentialStatus: string }[];
      };
      expect(body.issuers[0]).toMatchObject({
        hasCredentials: true,
        credentialStatus: "rejected",
        certificate: null,
      });
    });

    test("refuses an environment that is neither sandbox nor production", async () => {
      // Optional is not the same as unvalidated: a typo must be a 400, never
      // a silent fall back to sandbox that reports the wrong environment's
      // answer as though it were the one asked for.
      const response = await appFor(dependencies()).request(
        new Request("http://localhost/issuers/list?environment=staging"),
      );

      expect(response.status).toBe(400);
    });
  });

  test("rotates the certificate", async () => {
    const response = await appFor(dependencies()).request(
      jsonRequest("/certificate", "PUT", {
        certificateBase64: Buffer.from("rotated-bytes").toString("base64"),
        certificatePassword: "new-password",
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(issuerProfile);
  });

  test("replaces the tax regime", async () => {
    let received: { taxRegime: string } | undefined;
    const response = await appFor(
      dependencies({
        updateTaxRegime: async (_accountId, input) => {
          received = input;
          return { ...issuerProfile, taxRegime: input.taxRegime };
        },
      }),
    ).request(jsonRequest("/tax-regime", "PUT", { taxRegime: "simplificado" }));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.taxRegime).toBe("simplificado");
    expect(body.taxRegimeUpdatedAt).toBe("2026-01-01T00:00:00Z");
    expect(received).toEqual({ taxRegime: "simplificado" });
  });

  test("rejects a regime replacement with an unknown value as 400", async () => {
    const response = await appFor(dependencies()).request(
      jsonRequest("/tax-regime", "PUT", { taxRegime: "monarquia" }),
    );
    expect(response.status).toBe(400);
  });

  test("adds an activity and reports duplicates as 409", async () => {
    const okResponse = await appFor(dependencies()).request(
      jsonRequest("/activities", "POST", {
        code: "620100",
        name: "Software",
        isDefault: true,
      }),
    );
    expect(okResponse.status).toBe(201);
    expect(await okResponse.json()).toEqual(activity);

    const conflict = await appFor(
      dependencies({
        addActivity: async () => {
          throw new IssuerServiceError(
            "duplicate_activity_code",
            "Activity code 620100 is already registered for this issuer",
          );
        },
      }),
    ).request(
      jsonRequest("/activities", "POST", {
        code: "620100",
        name: "Software",
        isDefault: true,
      }),
    );
    expect(conflict.status).toBe(409);
  });

  test("lists activities", async () => {
    const response = await appFor(dependencies()).request(
      new Request("http://localhost/issuers/activities"),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([activity]);
  });

  test("sets environment credentials scoped by path parameter", async () => {
    let receivedInput: unknown;
    const response = await appFor(
      dependencies({
        setEnvironmentCredential: async (accountArg, input) => {
          receivedInput = input;
          return environmentCredential;
        },
      }),
      "sandbox",
    ).request(
      jsonRequest("/environments/sandbox/credentials", "PUT", {
        haciendaUsername: "user@stag.comprobanteselectronicos.go.cr",
        haciendaPassword: "sandbox-secret",
      }),
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual(environmentCredential);
    // The save reports what the preflight found, so a caller never has to
    // file a document to learn whether the credentials work.
    expect(body.verification.outcome).toBe("accepted");
    expect(body).not.toHaveProperty("haciendaPassword");
    expect(receivedInput).toMatchObject({ environment: "sandbox" });
  });

  test("rejects an invalid environment path parameter", async () => {
    const response = await appFor(dependencies()).request(
      jsonRequest("/environments/not-a-real-environment/credentials", "PUT", {
        haciendaUsername: "user",
        haciendaPassword: "pw",
      }),
    );

    expect(response.status).toBe(400);
  });

  test("creates a branch and reports duplicates as 409", async () => {
    const okResponse = await appFor(dependencies()).request(
      jsonRequest("/branches", "POST", { code: "001", name: "Main" }),
    );
    expect(okResponse.status).toBe(201);
    expect(await okResponse.json()).toEqual(branch);

    const conflict = await appFor(
      dependencies({
        createBranch: async () => {
          throw new IssuerServiceError(
            "duplicate_branch_code",
            "Branch code 001 is already registered for this issuer",
          );
        },
      }),
    ).request(jsonRequest("/branches", "POST", { code: "001", name: "Main" }));
    expect(conflict.status).toBe(409);
  });

  test("creates a terminal under a branch and reports duplicates as 409", async () => {
    let receivedBranchId: string | undefined;
    const response = await appFor(
      dependencies({
        createTerminal: async (accountArg, branchIdArg) => {
          receivedBranchId = branchIdArg;
          return terminal;
        },
      }),
    ).request(
      jsonRequest(`/branches/${branchId}/terminals`, "POST", {
        code: "01",
        name: "POS 1",
      }),
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(terminal);
    expect(receivedBranchId).toBe(branchId);

    const notFound = await appFor(
      dependencies({
        createTerminal: async () => {
          throw new IssuerServiceError(
            "branch_not_found",
            "Branch does not exist for this issuer",
          );
        },
      }),
    ).request(
      jsonRequest(`/branches/${branchId}/terminals`, "POST", {
        code: "01",
        name: "POS 1",
      }),
    );
    expect(notFound.status).toBe(404);
  });

  test("rejects a non-UUID branch id at the schema level", async () => {
    const response = await appFor(dependencies()).request(
      jsonRequest("/branches/not-a-uuid/terminals", "POST", {
        code: "01",
        name: "POS 1",
      }),
    );
    expect(response.status).toBe(400);
  });

  test("surfaces an unresolvable account as a 503 (data-integrity problem)", async () => {
    const response = await appFor(
      dependencies({ resolveAccountId: async () => null }),
    ).request(new Request("http://localhost/issuers"));

    expect(response.status).toBe(503);
  });

  test("lists the issuer's branches", async () => {
    const response = await appFor(dependencies()).request(
      new Request("http://localhost/issuers/branches"),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ branches: [branch] });
  });

  test("lists a branch's terminals", async () => {
    let receivedBranchId: string | undefined;
    const response = await appFor(
      dependencies({
        listTerminals: async (accountArg, branchIdArg) => {
          receivedBranchId = branchIdArg;
          return [terminal];
        },
      }),
    ).request(new Request(`http://localhost/issuers/branches/${branchId}/terminals`));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ terminals: [terminal] });
    expect(receivedBranchId).toBe(branchId);
  });

  test("reports whether credentials exist, and never the password", async () => {
    // The dependency's own return type has no password field to leak -- see
    // `environmentCredentialStateSchema`. This is the belt-and-suspenders
    // check for the property that matters: a future refactor that widens the
    // response shape would show up here even before it shows up in the type.
    const haciendaPassword = "una-clave-que-no-debe-salir";
    const response = await appFor(dependencies(), "sandbox").request(
      new Request("http://localhost/issuers/environments/sandbox/credentials"),
    );

    const body = await response.text();
    expect(response.status).toBe(200);
    expect(JSON.parse(body)).toEqual(environmentCredentialState);
    expect(body).not.toContain(haciendaPassword);
  });

  test("reports an unconfigured environment without inventing a username", async () => {
    const response = await appFor(
      dependencies({
        getEnvironmentCredentialState: async () => ({
          configured: false,
          haciendaUsername: null,
          verification: null,
        }),
      }),
    ).request(new Request("http://localhost/issuers/environments/production/credentials"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      configured: false,
      haciendaUsername: null,
      verification: null,
    });
  });

  test("a branch of another account is not visible", async () => {
    // Scoping is the property every read on this surface must hold: the
    // dependency only returns rows for the account whose id it receives, so a
    // route that scoped by issuer id alone (ignoring which account resolved)
    // would fail this the moment a different account's request came in.
    const response = await appFor(
      dependencies({
        resolveAccountId: async () => "other-account",
        listBranches: async (accountArg) =>
          accountArg === accountId ? [branch] : [],
      }),
    ).request(new Request("http://localhost/issuers/branches"));

    expect(response.status).toBe(200);
    expect((await response.json()).branches).toEqual([]);
  });

  test("refuses a PUT /branding logo that isn't PNG or JPEG, whatever it's named", async () => {
    const svgBase64 = Buffer.from("<svg xmlns='...'></svg>").toString("base64");
    const response = await appFor(dependencies()).request(
      jsonRequest("/branding", "PUT", { logoBase64: svgBase64 }),
    );

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: "logo_unsupported_format",
      message: "A logo must be a PNG or a JPEG",
    });
  });

  test("stores a valid PNG logo, then serves its metadata without the bytes", async () => {
    // A stateful mock stands in for the real store here: the point of this
    // test is the route's own contract (bytes go in on PUT, never come back
    // out on GET), not persistence -- that lives in `db/issuers-store.ts`,
    // exercised separately.
    let stored: Awaited<ReturnType<IssuerRouteDependencies["getBranding"]>> =
      unconfiguredBranding;
    const putDependencies = dependencies({
      putBranding: async (_accountId, input) => {
        stored = {
          logoContentType: input.logoContentType ?? null,
          logoSha256: input.logoSha256 ?? null,
          accentColor: input.accentColor ?? null,
          contactPhone: input.contactPhone ?? null,
          contactEmail: input.contactEmail ?? null,
          contactWebsite: input.contactWebsite ?? null,
          headerStyle: input.headerStyle ?? null,
          logoPosition: input.logoPosition ?? null,
          footerNote: input.footerNote ?? null,
          paymentInstructions: input.paymentInstructions ?? null,
          showLineCodes: input.showLineCodes ?? false,
          qrEnabled: input.qrEnabled ?? false,
          updatedAt: "2026-01-01T00:00:00.000Z",
        };
        return stored;
      },
      getBranding: async () => stored,
    });

    const logoBase64 = Buffer.from(MINIMAL_PNG).toString("base64");
    const putResponse = await appFor(putDependencies).request(
      jsonRequest("/branding", "PUT", { logoBase64 }),
    );
    expect(putResponse.status).toBe(200);
    const putBody = await putResponse.json();
    expect(putBody.logoContentType).toBe("image/png");
    expect(putBody).not.toHaveProperty("logo");

    const getResponse = await appFor(putDependencies).request(
      new Request("http://localhost/issuers/branding"),
    );
    expect(getResponse.status).toBe(200);
    const getBody = await getResponse.json();
    expect(getBody.logoContentType).toBe("image/png");
    expect(getBody).not.toHaveProperty("logo");
  });

  /**
   * Branding used to be write-only: absent meant keep, and there was no
   * spelling for "remove". An issuer who uploaded the wrong logo or typo'd a
   * phone number needed hand-written SQL to undo it. The three states have to
   * stay distinguishable all the way down to the store, so this asserts on the
   * INPUT the route builds, not merely on the response it echoes.
   */
  test("an explicit null clears a branding field; an absent one keeps it", async () => {
    const inputs: unknown[] = [];
    const capturing = dependencies({
      putBranding: async (_accountId, input) => {
        inputs.push(input);
        return unconfiguredBranding;
      },
    });

    const cleared = await appFor(capturing).request(
      jsonRequest("/branding", "PUT", {
        logoBase64: null,
        accentColor: null,
        contactPhone: null,
      }),
    );
    expect(cleared.status).toBe(200);
    // The three logo columns move together -- bytes with no content type
    // would render as a broken image.
    expect(inputs[0]).toEqual({
      logo: null,
      logoContentType: null,
      logoSha256: null,
      accentColor: null,
      contactPhone: null,
    });

    const partial = await appFor(capturing).request(
      jsonRequest("/branding", "PUT", { accentColor: "#1B4D3E" }),
    );
    expect(partial.status).toBe(200);
    // Nothing else is named, so nothing else is touched.
    expect(inputs[1]).toEqual({ accentColor: "#1B4D3E" });
  });

  test("passes the layout options through, naming only what was sent", async () => {
    const inputs: unknown[] = [];
    const capturing = dependencies({
      putBranding: async (_accountId, input) => {
        inputs.push(input);
        return unconfiguredBranding;
      },
    });

    const response = await appFor(capturing).request(
      jsonRequest("/branding", "PUT", {
        headerStyle: "minimal",
        logoPosition: "center",
        paymentInstructions: "IBAN CR05015202001026284066",
        footerNote: null,
        qrEnabled: true,
      }),
    );

    expect(response.status).toBe(200);
    expect(inputs[0]).toEqual({
      headerStyle: "minimal",
      logoPosition: "center",
      paymentInstructions: "IBAN CR05015202001026284066",
      footerNote: null,
      qrEnabled: true,
    });
  });

  test("refuses a layout value outside the published set", async () => {
    for (const body of [
      { headerStyle: "gradient" },
      { logoPosition: "right" },
      // A toggle is on or off; null has no meaning for it.
      { qrEnabled: null },
      { showLineCodes: "yes" },
      { footerNote: "x".repeat(501) },
    ]) {
      const response = await appFor(dependencies()).request(
        jsonRequest("/branding", "PUT", body),
      );
      expect(response.status).toBe(400);
    }
  });

  test("reports unconfigured branding without inventing an updatedAt", async () => {
    const response = await appFor(dependencies()).request(
      new Request("http://localhost/issuers/branding"),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(unconfiguredBranding);
  });

  /**
   * The four reads below took no `issuerId` at all, so the service always saw
   * `undefined` for them. On an account holding one issuer that is harmless;
   * on an account holding several, `requireIssuer` refuses with
   * `issuer_id_required` and there was no parameter that could satisfy it --
   * a control plane could not read a named taxpayer's activities, branches,
   * terminals or credential state at all. Each test captures the argument the
   * dependency receives, because a 200 alone would still pass if the handler
   * dropped the id on the floor.
   */
  test("GET /activities forwards issuerId to the service", async () => {
    let received: string | undefined | "unset" = "unset";
    const response = await appFor(
      dependencies({
        listActivities: async (_accountId, issuerIdArg) => {
          received = issuerIdArg;
          return [activity];
        },
      }),
    ).request(
      new Request(`http://localhost/issuers/activities?issuerId=${namedIssuerId}`),
    );

    expect(response.status).toBe(200);
    expect(received).toBe(namedIssuerId);
  });

  test("GET /branches forwards issuerId to the service", async () => {
    let received: string | undefined | "unset" = "unset";
    const response = await appFor(
      dependencies({
        listBranches: async (_accountId, issuerIdArg) => {
          received = issuerIdArg;
          return [branch];
        },
      }),
    ).request(
      new Request(`http://localhost/issuers/branches?issuerId=${namedIssuerId}`),
    );

    expect(response.status).toBe(200);
    expect(received).toBe(namedIssuerId);
  });

  test("GET /branches/{branchId}/terminals forwards issuerId to the service", async () => {
    let receivedBranchId: string | undefined;
    let received: string | undefined | "unset" = "unset";
    const response = await appFor(
      dependencies({
        listTerminals: async (_accountId, branchIdArg, issuerIdArg) => {
          receivedBranchId = branchIdArg;
          received = issuerIdArg;
          return [terminal];
        },
      }),
    ).request(
      new Request(
        `http://localhost/issuers/branches/${branchId}/terminals?issuerId=${namedIssuerId}`,
      ),
    );

    expect(response.status).toBe(200);
    // The branch id keeps arriving from the path; the issuer id is additional,
    // not a replacement -- the branch is looked up under the resolved issuer.
    expect(receivedBranchId).toBe(branchId);
    expect(received).toBe(namedIssuerId);
  });

  test("GET /environments/{environment}/credentials forwards issuerId to the service", async () => {
    let receivedEnvironment: string | undefined;
    let received: string | undefined | "unset" = "unset";
    const response = await appFor(
      dependencies({
        getEnvironmentCredentialState: async (
          _accountId,
          environmentArg,
          issuerIdArg,
        ) => {
          receivedEnvironment = environmentArg;
          received = issuerIdArg;
          return environmentCredentialState;
        },
      }),
      "sandbox",
    ).request(
      new Request(
        `http://localhost/issuers/environments/sandbox/credentials?issuerId=${namedIssuerId}`,
      ),
    );

    expect(response.status).toBe(200);
    expect(receivedEnvironment).toBe("sandbox");
    expect(received).toBe(namedIssuerId);
  });

  /**
   * The contract the parameter has to stay optional for: an account holding
   * exactly one issuer names none, and every one of the four reads keeps
   * working, passing `undefined` through exactly as before. Making `issuerId`
   * required would break every existing integrator.
   */
  test("the four reads still work with no issuerId, passing undefined through", async () => {
    let activitiesIssuerId: string | undefined | "unset" = "unset";
    let branchesIssuerId: string | undefined | "unset" = "unset";
    let terminalsIssuerId: string | undefined | "unset" = "unset";
    let credentialsIssuerId: string | undefined | "unset" = "unset";
    const app = appFor(
      dependencies({
        listActivities: async (_accountId, issuerIdArg) => {
          activitiesIssuerId = issuerIdArg;
          return [activity];
        },
        listBranches: async (_accountId, issuerIdArg) => {
          branchesIssuerId = issuerIdArg;
          return [branch];
        },
        listTerminals: async (_accountId, _branchId, issuerIdArg) => {
          terminalsIssuerId = issuerIdArg;
          return [terminal];
        },
        getEnvironmentCredentialState: async (_accountId, _environment, issuerIdArg) => {
          credentialsIssuerId = issuerIdArg;
          return environmentCredentialState;
        },
      }),
      "sandbox",
    );

    for (const path of [
      "/issuers/activities",
      "/issuers/branches",
      `/issuers/branches/${branchId}/terminals`,
      "/issuers/environments/sandbox/credentials",
    ]) {
      const response = await app.request(new Request(`http://localhost${path}`));
      expect(response.status).toBe(200);
    }

    expect(activitiesIssuerId).toBeUndefined();
    expect(branchesIssuerId).toBeUndefined();
    expect(terminalsIssuerId).toBeUndefined();
    expect(credentialsIssuerId).toBeUndefined();
  });

  /**
   * The assertion that would have caught the gap in the first place: with two
   * issuers on the account the read is refused until one is named, and naming
   * one has to actually reach the service for the refusal to lift. Before the
   * forward existed, the second half of this test answered 400 no matter what
   * the caller sent.
   */
  test("a two-issuer account can read a named issuer's branches", async () => {
    const app = appFor(dependencies(twoIssuerAccount()));

    const unnamed = await app.request(new Request("http://localhost/issuers/branches"));
    expect(unnamed.status).toBe(400);
    expect((await unnamed.json()).error).toBe("issuer_id_required");

    const named = await app.request(
      new Request(`http://localhost/issuers/branches?issuerId=${namedIssuerId}`),
    );
    expect(named.status).toBe(200);
    expect((await named.json()).branches).toEqual([namedIssuerBranch]);
  });

  /**
   * These two routes declared `issuerQuerySchema` all along, so the published
   * OpenAPI document advertised an `issuerId` query parameter -- but neither
   * handler read it, and neither dependency signature took it. An integrator
   * following the document got no error and no effect: the value was accepted
   * by the schema and then dropped. Asserting a 200/201 would not have caught
   * that, because the route answered 200/201 while ignoring the parameter, so
   * each test below captures the argument the service actually received.
   */
  test("PUT /environments/{environment}/credentials forwards issuerId to the service", async () => {
    let receivedEnvironment: string | undefined;
    let received: string | undefined | "unset" = "unset";
    const response = await appFor(
      dependencies({
        setEnvironmentCredential: async (_accountId, input, issuerIdArg) => {
          receivedEnvironment = input.environment;
          received = issuerIdArg;
          return environmentCredential;
        },
      }),
      "sandbox",
    ).request(
      jsonRequest(
        `/environments/sandbox/credentials?issuerId=${namedIssuerId}`,
        "PUT",
        {
          haciendaUsername: "user@stag.comprobanteselectronicos.go.cr",
          haciendaPassword: "sandbox-secret",
        },
      ),
    );

    expect(response.status).toBe(200);
    // The environment still arrives from the path; the issuer id is additional.
    expect(receivedEnvironment).toBe("sandbox");
    expect(received).toBe(namedIssuerId);
  });

  test("POST /branches/{branchId}/terminals forwards issuerId to the service", async () => {
    let receivedBranchId: string | undefined;
    let received: string | undefined | "unset" = "unset";
    const response = await appFor(
      dependencies({
        createTerminal: async (_accountId, branchIdArg, _input, issuerIdArg) => {
          receivedBranchId = branchIdArg;
          received = issuerIdArg;
          return terminal;
        },
      }),
    ).request(
      jsonRequest(`/branches/${branchId}/terminals?issuerId=${namedIssuerId}`, "POST", {
        code: "01",
        name: "POS 1",
      }),
    );

    expect(response.status).toBe(201);
    expect(receivedBranchId).toBe(branchId);
    expect(received).toBe(namedIssuerId);
  });

  /**
   * The optional contract, unchanged: an account holding exactly one issuer
   * names none and both writes keep working, passing `undefined` through
   * exactly as before.
   */
  test("both writes still work with no issuerId, passing undefined through", async () => {
    let credentialsIssuerId: string | undefined | "unset" = "unset";
    let terminalIssuerId: string | undefined | "unset" = "unset";
    const app = appFor(
      dependencies({
        setEnvironmentCredential: async (_accountId, _input, issuerIdArg) => {
          credentialsIssuerId = issuerIdArg;
          return environmentCredential;
        },
        createTerminal: async (_accountId, _branchId, _input, issuerIdArg) => {
          terminalIssuerId = issuerIdArg;
          return terminal;
        },
      }),
      "sandbox",
    );

    const credentials = await app.request(
      jsonRequest("/environments/sandbox/credentials", "PUT", {
        haciendaUsername: "user@stag.comprobanteselectronicos.go.cr",
        haciendaPassword: "sandbox-secret",
      }),
    );
    expect(credentials.status).toBe(200);

    const created = await app.request(
      jsonRequest(`/branches/${branchId}/terminals`, "POST", {
        code: "01",
        name: "POS 1",
      }),
    );
    expect(created.status).toBe(201);

    expect(credentialsIssuerId).toBeUndefined();
    expect(terminalIssuerId).toBeUndefined();
  });

  /**
   * The test that would have caught the original defect. A handler that
   * declares the parameter and drops it fails here: with two issuers on the
   * account the service refuses until one is named, so the write can only
   * succeed if the id the caller sent actually reached it. Onboarding a second
   * taxpayer is exactly these two calls, which is why this is the pair that
   * blocks the panel.
   */
  test("a two-issuer account can onboard a named issuer: credentials, then a terminal", async () => {
    const app = appFor(dependencies(twoIssuerAccount()), "sandbox");

    const unnamedCredentials = await app.request(
      jsonRequest("/environments/sandbox/credentials", "PUT", {
        haciendaUsername: "user@stag.comprobanteselectronicos.go.cr",
        haciendaPassword: "sandbox-secret",
      }),
    );
    expect(unnamedCredentials.status).toBe(400);
    expect((await unnamedCredentials.json()).error).toBe("issuer_id_required");

    const namedCredentials = await app.request(
      jsonRequest(
        `/environments/sandbox/credentials?issuerId=${namedIssuerId}`,
        "PUT",
        {
          haciendaUsername: "user@stag.comprobanteselectronicos.go.cr",
          haciendaPassword: "sandbox-secret",
        },
      ),
    );
    expect(namedCredentials.status).toBe(200);
    expect(await namedCredentials.json()).toEqual(environmentCredential);

    const unnamedTerminal = await app.request(
      jsonRequest(`/branches/${branchId}/terminals`, "POST", {
        code: "01",
        name: "POS 1",
      }),
    );
    expect(unnamedTerminal.status).toBe(400);
    expect((await unnamedTerminal.json()).error).toBe("issuer_id_required");

    const namedTerminal = await app.request(
      jsonRequest(`/branches/${branchId}/terminals?issuerId=${namedIssuerId}`, "POST", {
        code: "01",
        name: "POS 1",
      }),
    );
    expect(namedTerminal.status).toBe(201);
    expect(await namedTerminal.json()).toEqual(terminal);
  });

  test("rejects an invalid accent colour as 422", async () => {
    const response = await appFor(dependencies()).request(
      jsonRequest("/branding", "PUT", { accentColor: "red" }),
    );

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("invalid_accent_color");
  });

  test("deactivation forwards the named taxpayer and the requested state", async () => {
    // Both halves matter: a handler that dropped the path parameter would act
    // on whatever the service resolved by default, and one that ignored the
    // body would flip the wrong way.
    const seen: { issuerId: string; active: boolean }[] = [];
    const app = appFor(
      dependencies({
        setIssuerActive: async (accountArg, issuerId, active) => {
          expect(accountArg).toBe(accountId);
          seen.push({ issuerId, active });
          return { ...issuerProfile, active };
        },
      }),
    );

    const deactivated = await app.request(
      jsonRequest(`/${namedIssuerId}/active`, "PUT", { active: false }),
    );
    expect(deactivated.status).toBe(200);
    expect((await deactivated.json()).active).toBe(false);

    const reactivated = await app.request(
      jsonRequest(`/${namedIssuerId}/active`, "PUT", { active: true }),
    );
    expect(reactivated.status).toBe(200);
    expect((await reactivated.json()).active).toBe(true);

    expect(seen).toEqual([
      { issuerId: namedIssuerId, active: false },
      { issuerId: namedIssuerId, active: true },
    ]);
  });

  test("a reactivation the allowance refuses answers 409 issuer_limit_reached", async () => {
    // Not a 500 and not a silent success: a vendor at their cap has to be told
    // to deactivate another taxpayer first.
    const response = await appFor(
      dependencies({
        setIssuerActive: async () => {
          throw new IssuerServiceError(
            "issuer_limit_reached",
            "This account is at its limit of 1 active issuer profile(s)",
          );
        },
      }),
    ).request(jsonRequest(`/${namedIssuerId}/active`, "PUT", { active: true }));

    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("issuer_limit_reached");
  });

  test("an issuer the account does not hold answers 404, not 503", async () => {
    const response = await appFor(
      dependencies({
        setIssuerActive: async () => {
          throw new IssuerServiceError(
            "issuer_not_found",
            "No such issuer profile exists for this account",
          );
        },
      }),
    ).request(jsonRequest(`/${namedIssuerId}/active`, "PUT", { active: false }));

    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe("issuer_not_found");
  });

  test("a malformed issuer id never reaches the service", async () => {
    // The subject is validated as a UUID at the boundary: "the account's
    // issuer" is not a spelling this route accepts.
    let called = false;
    const response = await appFor(
      dependencies({
        setIssuerActive: async () => {
          called = true;
          return issuerProfile;
        },
      }),
    ).request(jsonRequest("/not-a-uuid/active", "PUT", { active: false }));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid_path_parameter");
    expect(called).toBe(false);
  });

  test("a body without active is refused rather than defaulted", async () => {
    // Defaulting would pick a state the caller never asked for, on the one
    // field that decides whether a company can invoice.
    let called = false;
    const response = await appFor(
      dependencies({
        setIssuerActive: async () => {
          called = true;
          return issuerProfile;
        },
      }),
    ).request(jsonRequest(`/${namedIssuerId}/active`, "PUT", {}));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("invalid_payload");
    expect(called).toBe(false);
  });

  test("the listing serves the active flag straight through", async () => {
    // A deactivated taxpayer stays in the collection; the panel decides how to
    // show it. A handler that dropped the field would make it indistinguishable
    // from an active one.
    const response = await appFor(
      dependencies({
        listIssuers: async () => ({
          issuers: [
            issuerSummary,
            { ...issuerSummary, id: "issuer-2", active: false },
          ],
          maxIssuers: seededMaxIssuers,
        }),
      }),
    ).request(jsonRequest("/list", "GET"));

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      issuers: { id: string; active: boolean }[];
    };
    expect(body.issuers).toEqual([
      expect.objectContaining({ id: "issuer-1", active: true }),
      expect.objectContaining({ id: "issuer-2", active: false }),
    ]);
  });
});

/**
 * A sandbox project key must never read or write production issuer
 * configuration, and a sandbox or production key may only touch the
 * environment it was issued for -- see `requireEnvironment` in `issuers.ts`.
 * Before this fix, none of these calls consulted the authenticated project's
 * own environment at all: a sandbox key reached production credentials, and
 * either key reached the shared, account-scoped certificate and active flag.
 */
describe("issuer routes environment boundary", () => {
  test("a sandbox key is refused reading production credentials", async () => {
    const response = await appFor(dependencies(), "sandbox").request(
      new Request("http://localhost/issuers/environments/production/credentials"),
    );

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("environment_mismatch");
  });

  test("a sandbox key is refused writing production credentials", async () => {
    let called = false;
    const response = await appFor(
      dependencies({
        setEnvironmentCredential: async () => {
          called = true;
          return environmentCredential;
        },
      }),
      "sandbox",
    ).request(
      jsonRequest("/environments/production/credentials", "PUT", {
        haciendaUsername: "user@comprobanteselectronicos.go.cr",
        haciendaPassword: "production-secret",
      }),
    );

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("environment_mismatch");
    expect(called).toBe(false);
  });

  test("a production key is refused reading or writing sandbox credentials", async () => {
    const read = await appFor(dependencies(), "production").request(
      new Request("http://localhost/issuers/environments/sandbox/credentials"),
    );
    expect(read.status).toBe(422);

    const write = await appFor(dependencies(), "production").request(
      jsonRequest("/environments/sandbox/credentials", "PUT", {
        haciendaUsername: "user@stag.comprobanteselectronicos.go.cr",
        haciendaPassword: "sandbox-secret",
      }),
    );
    expect(write.status).toBe(422);
  });

  test("a sandbox key cannot rotate the signing certificate", async () => {
    let called = false;
    const response = await appFor(
      dependencies({ uploadCertificate: async () => (called = true, issuerProfile) }),
      "sandbox",
    ).request(
      jsonRequest("/certificate", "PUT", {
        certificateBase64: Buffer.from("cert").toString("base64"),
        certificatePassword: "secret",
      }),
    );

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("environment_mismatch");
    expect(called).toBe(false);
  });

  test("a sandbox key cannot change the tax regime", async () => {
    const response = await appFor(dependencies(), "sandbox").request(
      jsonRequest("/tax-regime", "PUT", { taxRegime: "simplificado" }),
    );

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("environment_mismatch");
  });

  test("a sandbox key cannot deactivate or reactivate a taxpayer", async () => {
    let called = false;
    const response = await appFor(
      dependencies({ setIssuerActive: async () => (called = true, issuerProfile) }),
      "sandbox",
    ).request(jsonRequest(`/${namedIssuerId}/active`, "PUT", { active: false }));

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("environment_mismatch");
    expect(called).toBe(false);
  });

  test("a production key still reaches every production-affecting route", async () => {
    const certificateResponse = await appFor(
      dependencies({ uploadCertificate: async () => issuerProfile }),
      "production",
    ).request(
      jsonRequest("/certificate", "PUT", {
        certificateBase64: Buffer.from("cert").toString("base64"),
        certificatePassword: "secret",
      }),
    );
    expect(certificateResponse.status).toBe(200);

    const regimeResponse = await appFor(
      dependencies({ updateTaxRegime: async () => issuerProfile }),
      "production",
    ).request(jsonRequest("/tax-regime", "PUT", { taxRegime: "simplificado" }));
    expect(regimeResponse.status).toBe(200);

    const activeResponse = await appFor(
      dependencies({ setIssuerActive: async () => issuerProfile }),
      "production",
    ).request(jsonRequest(`/${namedIssuerId}/active`, "PUT", { active: false }));
    expect(activeResponse.status).toBe(200);
  });
});
