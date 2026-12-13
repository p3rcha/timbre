import { createHash } from "node:crypto";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AuthEnvironment } from "../middleware/auth";
import {
  BrandingError,
  validateAccentColor,
  validateLogo,
} from "../representation/branding";
import {
  activityResponseSchema,
  branchResponseSchema,
  branchesResponseSchema,
  createActivitySchema,
  createBranchSchema,
  createTerminalSchema,
  environmentCredentialResponseSchema,
  environmentCredentialStateSchema,
  issuerProfileResponseSchema,
  issuerSummaryResponseSchema,
  issuersResponseSchema,
  onboardIssuerProfileSchema,
  setEnvironmentCredentialSchema,
  setIssuerActiveSchema,
  terminalResponseSchema,
  terminalsResponseSchema,
  uploadCertificateSchema,
  updateTaxRegimeRequestSchema,
  type ActivityResponse,
  type BranchResponse,
  type Environment,
  type EnvironmentCredentialResponse,
  type EnvironmentCredentialState,
  type IssuerProfileResponse,
  type IssuerSummaryResponse,
  type TerminalResponse,
} from "../issuers/schemas";
import {
  IssuerServiceError,
  type BrandingState,
  type IssuerListing,
  type IssuerServiceErrorCode,
  type IssuerSummary,
  type StoredActivity,
  type StoredBranch,
  type StoredEnvironmentCredentialWithVerification,
  type StoredIssuerProfile,
  type StoredTerminal,
} from "../issuers/service";
import { apiErrorSchema, validationApiErrorSchema } from "../types";

const environmentParamSchema = z.enum(["sandbox", "production"]).openapi({
  param: { name: "environment", in: "path" },
  description: "Hacienda submission environment.",
  example: "sandbox",
});

/** Result shapes the routes accept from injected operations (public, no secrets). */
type IssuerProfileLike = Pick<
  StoredIssuerProfile,
  "id" | "identification" | "tradeName" | "taxRegime" | "active"
> & {
  /** When the regime was last set, ISO 8601. */
  taxRegimeUpdatedAt: string;
  /** Present whenever the stored container parsed. */
  certificate?: IssuerProfileResponse["certificate"];
  certificateUnreadable?: boolean;
};
type ActivityLike = StoredActivity;
/**
 * The write's result carries this save's own preflight verdict alongside the
 * stored row. `unreachable` can appear here and nowhere else: it describes
 * the attempt, not the credentials, so nothing about it is persisted.
 */
type EnvironmentCredentialLike = StoredEnvironmentCredentialWithVerification;
type BranchLike = StoredBranch;
type TerminalLike = StoredTerminal;
type IssuerSummaryLike = IssuerSummary;
type IssuerListingLike = IssuerListing;
/** Never carries logo bytes -- see `BrandingState`'s docstring. */
type BrandingLike = BrandingState;

export interface IssuerRouteDependencies {
  /** Resolve the account that owns a project, for scoping issuer operations. */
  resolveAccountId(projectId: string): Promise<string | null>;
  onboardIssuerProfile(
    accountId: string,
    input: {
      identification: string;
      tradeName: string;
      taxRegime?: IssuerProfileResponse["taxRegime"];
      certificate: Uint8Array;
      certificatePassword: string;
    },
  ): Promise<IssuerProfileLike>;
  /**
   * Every issuer the account holds, with the allowance bounding them -- see
   * `IssuerService.listIssuers`'s docstring for why a control plane needs
   * this before it can name one to the `issuerId`-taking operations below,
   * and `IssuerListing`'s for why the allowance is reported on every read.
   */
  listIssuers(
    accountId: string,
    environment: Environment,
  ): Promise<IssuerListingLike>;
  getIssuerProfile(
    accountId: string,
    issuerId?: string,
  ): Promise<IssuerProfileLike | null>;
  /**
   * Deactivate a taxpayer or bring one back. `issuerId` is REQUIRED here and
   * optional everywhere else: this decides whether a taxpayer can file at
   * all, so it must never act on a guessed one -- see
   * `IssuerService.setIssuerActive`.
   */
  setIssuerActive(
    accountId: string,
    issuerId: string,
    active: boolean,
  ): Promise<IssuerProfileLike>;
  uploadCertificate(
    accountId: string,
    input: { certificate: Uint8Array; certificatePassword: string },
  
    issuerId?: string,
  ): Promise<IssuerProfileLike>;
  updateTaxRegime(
    accountId: string,
    input: { taxRegime: IssuerProfileResponse["taxRegime"] },
  
    issuerId?: string,
  ): Promise<IssuerProfileLike>;
  addActivity(
    accountId: string,
    input: { code: string; name: string; isDefault: boolean },
  
    issuerId?: string,
  ): Promise<ActivityLike>;
  listActivities(accountId: string, issuerId?: string): Promise<ActivityLike[]>;
  setEnvironmentCredential(
    accountId: string,
    input: {
      environment: "sandbox" | "production";
      haciendaUsername: string;
      haciendaPassword: string;
    },
    issuerId?: string,
  ): Promise<EnvironmentCredentialLike>;
  createBranch(
    accountId: string,
    input: { code: string; name: string },
  
    issuerId?: string,
  ): Promise<BranchLike>;
  createTerminal(
    accountId: string,
    branchId: string,
    input: { code: string; name: string },
    issuerId?: string,
  ): Promise<TerminalLike>;
  listBranches(accountId: string, issuerId?: string): Promise<BranchLike[]>;
  listTerminals(
    accountId: string,
    branchId: string,
    issuerId?: string,
  ): Promise<TerminalLike[]>;
  getEnvironmentCredentialState(
    accountId: string,
    environment: "sandbox" | "production",
    issuerId?: string,
  ): Promise<EnvironmentCredentialState>;
  /** Never returns logo bytes -- see `BrandingLike`. */
  getBranding(accountId: string, issuerId?: string): Promise<BrandingLike>;
  /**
   * Absent keeps the stored value, a value replaces it, and an explicit
   * `null` clears it -- see `putBrandingSchema` for why the third state has to
   * exist.
   */
  putBranding(
    accountId: string,
    input: {
      logo?: Uint8Array | null;
      logoContentType?: "image/png" | "image/jpeg" | null;
      logoSha256?: string | null;
      accentColor?: string | null;
      contactPhone?: string | null;
      contactEmail?: string | null;
      contactWebsite?: string | null;
      headerStyle?: "band" | "minimal" | null;
      logoPosition?: "left" | "center" | null;
      footerNote?: string | null;
      paymentInstructions?: string | null;
      showLineCodes?: boolean;
      qrEnabled?: boolean;
    },
    issuerId?: string,
  ): Promise<BrandingLike>;
}

function issuerProfileResponse(profile: IssuerProfileLike): IssuerProfileResponse {
  return {
    id: profile.id,
    identification: profile.identification,
    tradeName: profile.tradeName,
    taxRegime: profile.taxRegime,
    taxRegimeUpdatedAt: profile.taxRegimeUpdatedAt,
    active: profile.active,
    ...(profile.certificate !== undefined ? { certificate: profile.certificate } : {}),
    ...(profile.certificateUnreadable !== undefined
      ? { certificateUnreadable: profile.certificateUnreadable }
      : {}),
  };
}

function issuerSummaryResponse(summary: IssuerSummaryLike): IssuerSummaryResponse {
  return {
    id: summary.id,
    identification: summary.identification,
    tradeName: summary.tradeName,
    taxRegime: summary.taxRegime,
    active: summary.active,
    hasTerminal: summary.hasTerminal,
    hasCredentials: summary.hasCredentials,
    credentialStatus: summary.credentialStatus,
    certificate: summary.certificate,
  };
}

function activityResponse(activity: ActivityLike): ActivityResponse {
  return {
    id: activity.id,
    code: activity.code,
    name: activity.name,
    isDefault: activity.isDefault,
  };
}

function environmentCredentialResponse(
  credential: EnvironmentCredentialLike,
): EnvironmentCredentialResponse {
  return {
    id: credential.id,
    environment: credential.environment,
    haciendaUsername: credential.haciendaUsername,
    verification: {
      outcome: credential.verification.outcome,
      detail: credential.verification.detail,
    },
  };
}

function branchResponse(branch: BranchLike): BranchResponse {
  return { id: branch.id, code: branch.code, name: branch.name, active: branch.active };
}

function terminalResponse(terminal: TerminalLike): TerminalResponse {
  return {
    id: terminal.id,
    code: terminal.code,
    name: terminal.name,
    active: terminal.active,
  };
}

/**
 * Everything a panel needs to tell whether a logo exists (`logoSha256`,
 * `logoContentType`) without ever including its bytes -- `BrandingLike` has
 * no field to leak them from in the first place.
 */
function brandingResponse(branding: BrandingLike): BrandingResponse {
  return {
    logoContentType: branding.logoContentType,
    logoSha256: branding.logoSha256,
    accentColor: branding.accentColor,
    contactPhone: branding.contactPhone,
    contactEmail: branding.contactEmail,
    contactWebsite: branding.contactWebsite,
    headerStyle: branding.headerStyle,
    logoPosition: branding.logoPosition,
    footerNote: branding.footerNote,
    paymentInstructions: branding.paymentInstructions,
    showLineCodes: branding.showLineCodes,
    qrEnabled: branding.qrEnabled,
    updatedAt: branding.updatedAt,
  };
}

/**
 * Which issuer an account-scoped request acts on.
 *
 * Optional, and omitting it is the normal case: an account holding one issuer
 * needs no qualifier, which is what keeps a self-hosted deployment's calls
 * exactly as they were. An account holding several must name one -- the service
 * refuses to guess, because these routes upload signing certificates and
 * register numbering terminals.
 */
const issuerQuerySchema = z.object({
  issuerId: z.uuid().optional().openapi({
    param: { name: "issuerId", in: "query" },
    description:
      "Which issuer to act on. Omit when the account holds exactly one; required when it holds several.",
  }),
});

/**
 * The environment the credential fields are reported for on `GET /list`.
 *
 * Optional, and only optional: this route is published in the customer-facing
 * document, so a required parameter would 400 every integrator already
 * calling it. Absent means sandbox, which is the environment a caller written
 * before this parameter existed was implicitly asking about.
 */
const listIssuersQuerySchema = z.object({
  environment: z
    .enum(["sandbox", "production"])
    .optional()
    .openapi({
      param: { name: "environment", in: "query" },
      description:
        "Which environment hasCredentials and credentialStatus are reported for. Optional, and defaults to sandbox, so a caller written against the earlier shape keeps the answer it already had.",
    }),
});

/**
 * Three states per field, and the distinction between the last two is the
 * whole point:
 *
 * - **absent** — keep the stored value. A PUT that only replaces the accent
 *   colour must not blank out a logo nobody re-sent.
 * - **a value** — replace the stored one.
 * - **`null`** — clear it. Every column in `issuer_branding` is nullable and
 *   nothing here is fiscal, so an issuer who uploaded the wrong logo or
 *   typo'd a phone number must be able to take it back through the API. Until
 *   `null` was accepted, hand-written SQL was the only way.
 *
 * `validateLogo`/`validateAccentColor` (see `representation/branding.ts`)
 * enforce format on a `logoBase64` and an `accentColor` that carry one; the
 * contact fields are free text, bounded only by length.
 */
const putBrandingSchema = z
  .object({
    logoBase64: z.base64().nullable().optional().openapi({
      description:
        "Base64-encoded logo image, PNG or JPEG (max 512 KB). The format is " +
        "established from the decoded bytes, not this field's name. Send " +
        "null to remove the stored logo; omit to keep it.",
    }),
    accentColor: z.string().nullable().optional().openapi({
      description: "Brand accent colour, #RRGGBB. Null clears it.",
      example: "#1B4D3E",
    }),
    contactPhone: z.string().trim().min(1).max(40).nullable().optional(),
    contactEmail: z.string().trim().min(1).max(160).nullable().optional(),
    contactWebsite: z.string().trim().min(1).max(200).nullable().optional(),
    headerStyle: z.enum(["band", "minimal"]).nullable().optional().openapi({
      description:
        "`band`: a solid accent band across the top of the page. `minimal`: " +
        "a hairline in the accent colour. Null restores the default, `band`.",
    }),
    logoPosition: z.enum(["left", "center"]).nullable().optional().openapi({
      description:
        "Where the logo sits: beside the issuer's name, or centred above it. " +
        "Null restores the default, `left`.",
    }),
    footerNote: z.string().trim().min(1).max(500).nullable().optional().openapi({
      description:
        "A closing line printed above the fiscal information, e.g. a thank-you. " +
        "Not part of the signed document.",
    }),
    paymentInstructions: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .nullable()
      .optional()
      .openapi({
        description:
          "How to pay, printed in a box of its own: IBAN accounts, a SINPE Móvil " +
          "number. Not part of the signed document.",
      }),
    showLineCodes: z.boolean().optional().openapi({
      description:
        "Whether the line table carries a CAByS column. Off by default: the " +
        "code is then printed small under each description instead.",
    }),
    qrEnabled: z.boolean().optional().openapi({
      description:
        "Whether the representation carries a QR code of the clave in its " +
        "lower right. Off by default: MH-DGT-RES-0027-2024's Transitorio III " +
        "suspends the QR requirement until the DGT announces it.",
    }),
  })
  .strict()
  .openapi("PutBrandingRequest");

/**
 * Deliberately never the logo bytes -- `logoSha256` and `logoContentType` are
 * enough for a panel to tell a logo exists without downloading it on every
 * page load. `updatedAt` is null for an issuer that has never set branding.
 */
const brandingResponseSchema = z
  .object({
    logoContentType: z.string().nullable(),
    logoSha256: z.string().nullable(),
    accentColor: z.string().nullable(),
    contactPhone: z.string().nullable(),
    contactEmail: z.string().nullable(),
    contactWebsite: z.string().nullable(),
    headerStyle: z.string().nullable(),
    logoPosition: z.string().nullable(),
    footerNote: z.string().nullable(),
    paymentInstructions: z.string().nullable(),
    showLineCodes: z.boolean(),
    qrEnabled: z.boolean(),
    updatedAt: z.string().nullable(),
  })
  .openapi("IssuerBrandingResponse");

type BrandingResponse = z.infer<typeof brandingResponseSchema>;

const ERROR_STATUS: Record<IssuerServiceErrorCode, 400 | 404 | 409> = {
  issuer_not_found: 404,
  issuer_already_onboarded: 409,
  /** The account holds several issuers and the request named none. */
  issuer_id_required: 400,
  /** At the account's `max_issuers` allowance; provisioning decides that number. */
  issuer_limit_reached: 409,
  branch_not_found: 404,
  certificate_password_invalid: 400,
  certificate_incomplete: 400,
  certificate_invalid: 400,
  certificate_not_yet_valid: 400,
  certificate_expired: 400,
  certificate_identification_missing: 400,
  certificate_identification_mismatch: 400,
  duplicate_activity_code: 409,
  duplicate_branch_code: 409,
  duplicate_terminal_code: 409,
};

// Mirrors the `{error, message}` JSON error shape used across the gateway.
// Generic over the status literal so each call
// site's return type narrows to the specific status passed, rather than
// widening to every status this helper is ever called with.
function jsonError<Status extends ContentfulStatusCode>(
  context: Context,
  error: string,
  message: string,
  status: Status,
  issues?: unknown[],
) {
  return context.json(
    issues !== undefined ? { error, message, issues } : { error, message },
    status,
  );
}

/**
 * Refuses when the authenticated project's environment does not match
 * `required` -- see `AuthenticatedProject.environment`'s docblock. A sandbox
 * key must never read or write production issuer configuration, even though
 * issuer profiles, certificates and environment credentials are
 * account-scoped rather than project-scoped, so nothing else on the path from
 * authentication to these handlers otherwise stops it.
 */
function requireEnvironment(
  context: Context<AuthEnvironment>,
  required: "sandbox" | "production",
) {
  const { environment } = context.get("project");
  if (environment !== required) {
    return jsonError(
      context,
      "environment_mismatch",
      `This operation requires a '${required}' project key; the authenticated key is '${environment}'`,
      422,
    );
  }
  return null;
}

function invalidRequestHook(
  result: { success: true } | { success: false; target: string; error: { issues: unknown[] } },
  context: Context,
) {
  if (result.success) {
    return;
  }

  if (result.target === "param") {
    return jsonError(context, "invalid_path_parameter", "Path parameter is invalid", 400);
  }

  return jsonError(
    context,
    "invalid_payload",
    "Request payload is invalid",
    400,
    result.error.issues,
  );
}

/**
 * Resolve the account owning the authenticated project. A valid authenticated
 * project always has an owning account (enforced by a NOT NULL foreign key),
 * so a miss here means a data-integrity problem rather than a legitimate
 * 404 -- it is thrown so the gateway's generic error handler reports a 503.
 */
async function requireAccountId(
  context: Context<AuthEnvironment>,
  dependencies: IssuerRouteDependencies,
): Promise<string> {
  const accountId = await dependencies.resolveAccountId(context.get("project").id);
  if (!accountId) {
    throw new Error("Authenticated project has no owning account");
  }
  return accountId;
}

/**
 * Map a thrown `IssuerServiceError` to its JSON error response. Each route
 * handler's `try`/`catch` only ever sees the subset of `IssuerServiceError`
 * codes its own operation can throw, but `ERROR_STATUS` is typed across every
 * code so `@hono/zod-openapi`'s literal-status inference can't narrow the
 * result to that route's own declared response statuses. The cast is a type
 * assertion only -- `ERROR_STATUS` guarantees the actual runtime status is
 * correct, and `routes/issuers.test.ts` asserts the real HTTP status for
 * every code this module can produce.
 */
function handleServiceError(context: Context, error: unknown) {
  if (!(error instanceof IssuerServiceError)) {
    throw error;
  }
  return jsonError(context, error.code, error.message, ERROR_STATUS[error.code]) as never;
}

/**
 * `BrandingError` (see `representation/branding.ts`) maps to 422: the
 * request was well-formed JSON but the bytes or the colour it carried are
 * not acceptable, which is what 422 (as opposed to 400's "malformed
 * payload") is for. Anything else falls through to `handleServiceError`, the
 * same path every other branding-adjacent failure (`issuer_not_found`,
 * `issuer_id_required`) already takes.
 */
function handleBrandingError(context: Context, error: unknown) {
  if (error instanceof BrandingError) {
    return jsonError(context, error.code, error.message, 422) as never;
  }
  return handleServiceError(context, error);
}

const onboardIssuerRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["Issuers"],
  summary: "Onboard an issuer profile with its signing certificate",
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: onboardIssuerProfileSchema } },
    },
  },
  responses: {
    201: {
      description: "The issuer profile was created.",
      content: { "application/json": { schema: issuerProfileResponseSchema } },
    },
    400: {
      description: "The request payload or certificate is invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    409: {
      description: "This account already has an issuer profile.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const getIssuerRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Issuers"],
  summary: "Retrieve the calling account's issuer profile",
  description:
    "Serves a DEACTIVATED taxpayer exactly like an active one, deliberately: a deactivated profile has to stay reachable so it can be named to PUT /{issuerId}/active and brought back. Read the active field rather than assuming a profile that was returned can file -- an inactive taxpayer is refused at issuance, and it does not count against the account's maxIssuers allowance. This route answers for a single-issuer account; when the account holds several and none is named it refuses with issuer_id_required, and GET /list is how a caller discovers which exist.",
  security: [{ BearerAuth: [] }],
  request: { query: issuerQuerySchema },
    responses: {
    200: {
      description: "The issuer profile.",
      content: { "application/json": { schema: issuerProfileResponseSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "No issuer profile exists for this account.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

/**
 * A sibling of `GET /`, not a change to it.
 *
 * `GET /` is published in the customer-facing OpenAPI document and promises
 * exactly one profile; widening what it returns would break every integrator
 * relying on that shape. But `requireIssuer` refuses to guess when an account
 * holds several and none was named -- correctly, since guessing could put a
 * certificate on the wrong taxpayer -- and that refusal leaves a control
 * plane (a vendor's ERP issuing for fifty stores with one API key) unable to
 * ever name one: it has no way to ask which exist. This path answers that, as
 * a collection, with an empty array -- not a 404 -- for an account that holds
 * none, since that is a brand-new account's normal first state.
 */
const listIssuersRoute = createRoute({
  method: "get",
  path: "/list",
  tags: ["Issuers"],
  summary: "List every issuer the account holds",
  description:
    "A sibling of GET / -- that route is published in the customer-facing OpenAPI document and promises exactly one profile, so it cannot be widened. This route answers the account's full collection instead, with an empty array (not a 404) when the account holds none. It also reports maxIssuers, the account's stored allowance, so a caller can show the collection against its ceiling without keeping a copy that the control plane can silently outdate. Each issuer reports hasTerminal, hasCredentials and credentialStatus: terminals are shared across environments, credentials are not, so both credential fields are answered for the environment query parameter (sandbox when omitted). hasCredentials says a credential is stored; credentialStatus says what Hacienda last said about it, and only its 'rejected' state should block a taxpayer from filing. Every issuer the account holds is listed, deactivated ones included, each with its active flag: a deactivated taxpayer stops counting against maxIssuers but keeps everything it had, and has to stay findable to be brought back with PUT /{issuerId}/active.",
  security: [{ BearerAuth: [] }],
  request: { query: listIssuersQuerySchema },
  responses: {
    200: {
      description: "The account's issuers and the allowance bounding them.",
      content: { "application/json": { schema: issuersResponseSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const uploadCertificateRoute = createRoute({
  method: "put",
  path: "/certificate",
  tags: ["Issuers"],
  summary: "Rotate the issuer's signing certificate",
  security: [{ BearerAuth: [] }],
  request: {
      query: issuerQuerySchema,
    body: {
      required: true,
      content: { "application/json": { schema: uploadCertificateSchema } },
    },
  },
  responses: {
    200: {
      description: "The certificate was replaced.",
      content: { "application/json": { schema: issuerProfileResponseSchema } },
    },
    400: {
      description: "The request payload or certificate is invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "No issuer profile exists for this account.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    422: {
      description: "The authenticated project key is not a production key.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const updateTaxRegimeRoute = createRoute({
  method: "put",
  path: "/tax-regime",
  tags: ["Issuers"],
  summary: "Replace the issuer's tax regime",
  description:
    "Entering or leaving régimen simplificado is an ordinary event, not a re-registration. The replacement is stamped with its change time (taxRegimeUpdatedAt); past documents keep the regime their frozen provenance recorded.",
  security: [{ BearerAuth: [] }],
  request: {
      query: issuerQuerySchema,
    body: {
      required: true,
      content: { "application/json": { schema: updateTaxRegimeRequestSchema } },
    },
  },
  responses: {
    200: {
      description: "The regime was replaced.",
      content: { "application/json": { schema: issuerProfileResponseSchema } },
    },
    400: {
      description: "The request payload is invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "No issuer profile exists for this account.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    422: {
      description: "The authenticated project key is not a production key.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

/**
 * A sibling path, not a change to any published one.
 *
 * `issuerId` is a PATH parameter rather than the optional `issuerId` query
 * every other route takes, and that is the point: this route decides whether a
 * taxpayer can file at all, so there must be no spelling of it that leaves the
 * subject to be guessed. A path parameter makes "required" structural -- an
 * omitted one does not reach this route at all -- where an optional query
 * would let a caller silence a single-issuer account's only taxpayer by
 * accident.
 */
const setIssuerActiveRoute = createRoute({
  method: "put",
  path: "/{issuerId}/active",
  tags: ["Issuers"],
  summary: "Deactivate a taxpayer, or bring one back",
  description:
    "Deactivating is a state change and nothing else: the profile, its branches, its terminals and -- above all -- its numbering sequences are kept, because consecutive numbering is legally gapless and a reactivated taxpayer must resume where it stopped, not restart at 1. A deactivated taxpayer cannot file and stops counting against the account's maxIssuers allowance, which is what lets a vendor whose client left free the slot that client occupied. It stays in GET /list, reported with active: false, so it can be found and brought back. Reactivating re-checks the allowance exactly as onboarding does and is refused with issuer_limit_reached when the freed slot has since been taken.",
  security: [{ BearerAuth: [] }],
  request: {
    params: z.object({
      issuerId: z.uuid().openapi({
        param: { name: "issuerId", in: "path" },
        description:
          "UUID of the taxpayer to deactivate or reactivate. Required: this route changes whether a taxpayer can file, so it never acts on a guessed one.",
        example: "9f6a1d2c-3b4e-4c5d-8e7f-0a1b2c3d4e5f",
      }),
    }),
    body: {
      required: true,
      content: { "application/json": { schema: setIssuerActiveSchema } },
    },
  },
  responses: {
    200: {
      description: "The taxpayer's new state.",
      content: { "application/json": { schema: issuerProfileResponseSchema } },
    },
    400: {
      description: "The request payload or the issuer id is invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "No such issuer profile exists for this account.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    409: {
      description:
        "Reactivating would exceed the account's issuer allowance; deactivate another taxpayer first.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    422: {
      description: "The authenticated project key is not a production key.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const addActivityRoute = createRoute({
  method: "post",
  path: "/activities",
  tags: ["Issuers"],
  summary: "Register an economic activity for the issuer",
  security: [{ BearerAuth: [] }],
  request: {
      query: issuerQuerySchema,
    body: {
      required: true,
      content: { "application/json": { schema: createActivitySchema } },
    },
  },
  responses: {
    201: {
      description: "The activity was registered.",
      content: { "application/json": { schema: activityResponseSchema } },
    },
    400: {
      description: "The request payload is invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "No issuer profile exists for this account.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    409: {
      description: "This activity code is already registered for the issuer.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const listActivitiesRoute = createRoute({
  method: "get",
  path: "/activities",
  tags: ["Issuers"],
  summary: "List the issuer's registered economic activities",
  security: [{ BearerAuth: [] }],
  request: { query: issuerQuerySchema },
  responses: {
    200: {
      description: "The issuer's registered activities.",
      content: {
        "application/json": { schema: z.array(activityResponseSchema) },
      },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "No issuer profile exists for this account.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const setEnvironmentCredentialRoute = createRoute({
  method: "put",
  path: "/environments/{environment}/credentials",
  tags: ["Issuers"],
  summary: "Set the Hacienda credentials for one environment",
  security: [{ BearerAuth: [] }],
  request: {
      query: issuerQuerySchema,
    params: z.object({ environment: environmentParamSchema }),
    body: {
      required: true,
      content: {
        "application/json": { schema: setEnvironmentCredentialSchema },
      },
    },
  },
  responses: {
    200: {
      description: "The environment credentials were stored.",
      content: {
        "application/json": { schema: environmentCredentialResponseSchema },
      },
    },
    400: {
      description: "The request payload is invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "No issuer profile exists for this account.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    422: {
      description:
        "The path environment does not match the authenticated project's environment.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const createBranchRoute = createRoute({
  method: "post",
  path: "/branches",
  tags: ["Issuers"],
  summary: "Register a branch (sucursal) for the issuer",
  security: [{ BearerAuth: [] }],
  request: {
      query: issuerQuerySchema,
    body: {
      required: true,
      content: { "application/json": { schema: createBranchSchema } },
    },
  },
  responses: {
    201: {
      description: "The branch was registered.",
      content: { "application/json": { schema: branchResponseSchema } },
    },
    400: {
      description: "The request payload is invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "No issuer profile exists for this account.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    409: {
      description: "This branch code is already registered for the issuer.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const createTerminalRoute = createRoute({
  method: "post",
  path: "/branches/{branchId}/terminals",
  tags: ["Issuers"],
  summary: "Register a terminal (punto de venta) under a branch",
  security: [{ BearerAuth: [] }],
  request: {
      query: issuerQuerySchema,
    params: z.object({
      branchId: z.uuid().openapi({
        param: { name: "branchId", in: "path" },
        description: "UUID of the branch the terminal belongs to.",
        example: "0e9ea6bc-d381-4f2e-bfbd-0f9caa98536c",
      }),
    }),
    body: {
      required: true,
      content: { "application/json": { schema: createTerminalSchema } },
    },
  },
  responses: {
    201: {
      description: "The terminal was registered.",
      content: { "application/json": { schema: terminalResponseSchema } },
    },
    400: {
      description: "The request payload is invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "No issuer profile or branch exists for this account.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    409: {
      description: "This terminal code is already registered for the branch.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const listBranchesRoute = createRoute({
  method: "get",
  path: "/branches",
  tags: ["Issuers"],
  summary: "List the issuer's registered branches",
  security: [{ BearerAuth: [] }],
  request: { query: issuerQuerySchema },
  responses: {
    200: {
      description: "The issuer's registered branches.",
      content: { "application/json": { schema: branchesResponseSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "No issuer profile exists for this account.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const listTerminalsRoute = createRoute({
  method: "get",
  path: "/branches/{branchId}/terminals",
  tags: ["Issuers"],
  summary: "List a branch's registered terminals",
  security: [{ BearerAuth: [] }],
  request: {
    query: issuerQuerySchema,
    params: z.object({
      branchId: z.uuid().openapi({
        param: { name: "branchId", in: "path" },
        description: "UUID of the branch to list terminals for.",
        example: "0e9ea6bc-d381-4f2e-bfbd-0f9caa98536c",
      }),
    }),
  },
  responses: {
    200: {
      description: "The branch's registered terminals.",
      content: { "application/json": { schema: terminalsResponseSchema } },
    },
    400: {
      description: "The branch id path parameter is invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "No issuer profile or branch exists for this account.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const getEnvironmentCredentialStateRoute = createRoute({
  method: "get",
  path: "/environments/{environment}/credentials",
  tags: ["Issuers"],
  summary: "Report whether Hacienda credentials are configured for one environment",
  description:
    "Never the credential itself -- see `EnvironmentCredentialState`. Reports whether this environment has credentials configured and, to recognise a typo, the username; the password is sealed at rest and no screen needs it opened.",
  security: [{ BearerAuth: [] }],
  request: {
    query: issuerQuerySchema,
    params: z.object({ environment: environmentParamSchema }),
  },
  responses: {
    200: {
      description: "The environment's credential state.",
      content: {
        "application/json": { schema: environmentCredentialStateSchema },
      },
    },
    400: {
      description: "The environment path parameter is invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "No issuer profile exists for this account.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    422: {
      description:
        "The path environment does not match the authenticated project's environment.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const getBrandingRoute = createRoute({
  method: "get",
  path: "/branding",
  tags: ["Issuers"],
  summary: "Read the issuer's branding, without the logo bytes",
  description:
    "Reports whether a logo is set (`logoSha256`, `logoContentType`) without serving its bytes, so a panel can check on every page load without downloading an image each time.",
  security: [{ BearerAuth: [] }],
  request: { query: issuerQuerySchema },
  responses: {
    200: {
      description: "The issuer's branding.",
      content: { "application/json": { schema: brandingResponseSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "No issuer profile exists for this account.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

const putBrandingRoute = createRoute({
  method: "put",
  path: "/branding",
  tags: ["Issuers"],
  summary: "Replace the issuer's branding",
  description:
    "Fields omitted from the body keep their previously stored value. A logo is validated from its decoded bytes, never from a claimed content-type, and refused before anything is written.",
  security: [{ BearerAuth: [] }],
  request: {
    query: issuerQuerySchema,
    body: {
      required: true,
      content: { "application/json": { schema: putBrandingSchema } },
    },
  },
  responses: {
    200: {
      description: "The branding was stored.",
      content: { "application/json": { schema: brandingResponseSchema } },
    },
    400: {
      description: "The request payload is invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    404: {
      description: "No issuer profile exists for this account.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    422: {
      description: "The logo or the accent colour is invalid.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

export function createIssuerRoutes(
  dependencies: IssuerRouteDependencies,
): OpenAPIHono<AuthEnvironment> {
  const routes = new OpenAPIHono<AuthEnvironment>();

  routes.openapi(
    onboardIssuerRoute,
    async (context) => {
      const body = context.req.valid("json");
      const accountId = await requireAccountId(context, dependencies);

      try {
        const profile = await dependencies.onboardIssuerProfile(accountId, {
          identification: body.identification,
          tradeName: body.tradeName,
          taxRegime: body.taxRegime,
          certificate: Uint8Array.from(
            Buffer.from(body.certificateBase64, "base64"),
          ),
          certificatePassword: body.certificatePassword,
        });
        return context.json(issuerProfileResponse(profile), 201);
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  routes.openapi(getIssuerRoute, async (context) => {
    const accountId = await requireAccountId(context, dependencies);

    // Wrapped like every other handler: with several issuers on the account and
    // none named, the service refuses with `issuer_id_required`, and letting
    // that fall through to the gateway's catch-all reported it as a 503 -- a
    // caller's missing parameter dressed up as our outage.
    try {
      const profile = await dependencies.getIssuerProfile(
        accountId,
        context.req.valid("query").issuerId,
      );
      if (!profile) {
        return jsonError(
          context,
          "issuer_not_found",
          "No issuer profile exists for this account",
          404,
        );
      }
      return context.json(issuerProfileResponse(profile), 200);
    } catch (error) {
      return handleServiceError(context, error);
    }
  });

  // No try/catch: unlike every `issuerId`-taking route above, listing all of
  // an account's issuers never has an issuer to fail to resolve -- there is
  // nothing here for `requireIssuer`'s refusal to apply to.
  routes.openapi(listIssuersRoute, async (context) => {
    const accountId = await requireAccountId(context, dependencies);
    // Absent means sandbox, never "no environment": the parameter had to stay
    // optional for callers that predate it, and every one of those was asking
    // about sandbox.
    const { environment } = context.req.valid("query");
    const { issuers, maxIssuers } = await dependencies.listIssuers(
      accountId,
      environment ?? "sandbox",
    );
    return context.json(
      { issuers: issuers.map(issuerSummaryResponse), maxIssuers },
      200,
    );
  });

  routes.openapi(
    uploadCertificateRoute,
    async (context) => {
      const mismatch = requireEnvironment(context, "production");
      if (mismatch) return mismatch;

      const body = context.req.valid("json");
      const accountId = await requireAccountId(context, dependencies);

      try {
        const issuerId = context.req.valid("query").issuerId;
        const profile = await dependencies.uploadCertificate(accountId, {
          certificate: Uint8Array.from(
            Buffer.from(body.certificateBase64, "base64"),
          ),
          certificatePassword: body.certificatePassword,
        }, issuerId);
        return context.json(issuerProfileResponse(profile), 200);
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  routes.openapi(
    updateTaxRegimeRoute,
    async (context) => {
      const mismatch = requireEnvironment(context, "production");
      if (mismatch) return mismatch;

      const body = context.req.valid("json");
      const accountId = await requireAccountId(context, dependencies);

      try {
        const issuerId = context.req.valid("query").issuerId;
        const profile = await dependencies.updateTaxRegime(
          accountId,
          { taxRegime: body.taxRegime },
          issuerId,
        );
        return context.json(issuerProfileResponse(profile), 200);
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  // The subject comes from the path, never from a default: `issuerId` is not
  // optional on this route, so there is no code path here that acts on an
  // issuer the caller did not name.
  routes.openapi(
    setIssuerActiveRoute,
    async (context) => {
      const mismatch = requireEnvironment(context, "production");
      if (mismatch) return mismatch;

      const { issuerId } = context.req.valid("param");
      const { active } = context.req.valid("json");
      const accountId = await requireAccountId(context, dependencies);

      try {
        const profile = await dependencies.setIssuerActive(
          accountId,
          issuerId,
          active,
        );
        return context.json(issuerProfileResponse(profile), 200);
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  routes.openapi(
    addActivityRoute,
    async (context) => {
      const body = context.req.valid("json");
      const accountId = await requireAccountId(context, dependencies);

      try {
        const activity = await dependencies.addActivity(
          accountId,
          body,
          context.req.valid("query").issuerId,
        );
        return context.json(activityResponse(activity), 201);
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  // Forwards `issuerId` like every write route above it. Without it the
  // service always received `undefined`, so an account holding several issuers
  // could not read any of their activities at all: `requireIssuer` refused
  // with `issuer_id_required` and no query parameter existed to satisfy it.
  routes.openapi(listActivitiesRoute, async (context) => {
    const accountId = await requireAccountId(context, dependencies);

    try {
      const activities = await dependencies.listActivities(
        accountId,
        context.req.valid("query").issuerId,
      );
      return context.json(activities.map(activityResponse), 200);
    } catch (error) {
      return handleServiceError(context, error);
    }
  });

  routes.openapi(
    setEnvironmentCredentialRoute,
    async (context) => {
      const { environment } = context.req.valid("param");
      const mismatch = requireEnvironment(context, environment);
      if (mismatch) return mismatch;

      const body = context.req.valid("json");
      const accountId = await requireAccountId(context, dependencies);

      // The route declared `issuerQuerySchema` from the start but the handler
      // never read it, so the service saw `undefined` however the caller
      // spelled the request: the published document advertised a parameter
      // this route ignored, and a multi-issuer account could not configure
      // Hacienda credentials for a named taxpayer at all.
      try {
        const credential = await dependencies.setEnvironmentCredential(
          accountId,
          { environment, ...body },
          context.req.valid("query").issuerId,
        );
        return context.json(environmentCredentialResponse(credential), 200);
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  routes.openapi(
    createBranchRoute,
    async (context) => {
      const body = context.req.valid("json");
      const accountId = await requireAccountId(context, dependencies);

      try {
        const branch = await dependencies.createBranch(
          accountId,
          body,
          context.req.valid("query").issuerId,
        );
        return context.json(branchResponse(branch), 201);
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  routes.openapi(
    createTerminalRoute,
    async (context) => {
      const { branchId } = context.req.valid("param");
      const body = context.req.valid("json");
      const accountId = await requireAccountId(context, dependencies);

      // Declared but ignored, exactly like `setEnvironmentCredentialRoute`.
      // Registering a terminal is what makes an issuer able to issue at all,
      // so without the forward a second taxpayer could never be onboarded.
      try {
        const terminal = await dependencies.createTerminal(
          accountId,
          branchId,
          body,
          context.req.valid("query").issuerId,
        );
        return context.json(terminalResponse(terminal), 201);
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  // See `listActivitiesRoute`'s handler: without the forward, a multi-issuer
  // account could never list a named taxpayer's branches.
  routes.openapi(listBranchesRoute, async (context) => {
    const accountId = await requireAccountId(context, dependencies);

    try {
      const branches = await dependencies.listBranches(
        accountId,
        context.req.valid("query").issuerId,
      );
      return context.json({ branches: branches.map(branchResponse) }, 200);
    } catch (error) {
      return handleServiceError(context, error);
    }
  });

  routes.openapi(
    listTerminalsRoute,
    async (context) => {
      const { branchId } = context.req.valid("param");
      const accountId = await requireAccountId(context, dependencies);

      // The branch id alone does not identify the taxpayer: `listTerminals`
      // resolves the issuer first and only then looks the branch up under it.
      // Without the forward, a multi-issuer account was refused outright.
      try {
        const terminals = await dependencies.listTerminals(
          accountId,
          branchId,
          context.req.valid("query").issuerId,
        );
        return context.json({ terminals: terminals.map(terminalResponse) }, 200);
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  routes.openapi(
    getEnvironmentCredentialStateRoute,
    async (context) => {
      const { environment } = context.req.valid("param");
      const mismatch = requireEnvironment(context, environment);
      if (mismatch) return mismatch;

      const accountId = await requireAccountId(context, dependencies);

      // Credentials are per issuer, not per account: without the forward, a
      // multi-issuer account could not read any taxpayer's credential state,
      // so a panel could not tell whether onboarding was finished.
      try {
        const state = await dependencies.getEnvironmentCredentialState(
          accountId,
          environment,
          context.req.valid("query").issuerId,
        );
        return context.json(state, 200);
      } catch (error) {
        return handleServiceError(context, error);
      }
    },
    invalidRequestHook,
  );

  routes.openapi(getBrandingRoute, async (context) => {
    const accountId = await requireAccountId(context, dependencies);

    try {
      const branding = await dependencies.getBranding(
        accountId,
        context.req.valid("query").issuerId,
      );
      return context.json(brandingResponse(branding), 200);
    } catch (error) {
      return handleBrandingError(context, error);
    }
  });

  routes.openapi(
    putBrandingRoute,
    async (context) => {
      const body = context.req.valid("json");
      const accountId = await requireAccountId(context, dependencies);

      try {
        const issuerId = context.req.valid("query").issuerId;

        // The format is established from the decoded bytes, never from a
        // claimed content-type -- see `representation/branding.ts`'s
        // docstring. Validated here, before anything reaches the dependency,
        // so an invalid logo or colour never gets as far as a write. Built
        // key-by-key (rather than `{ logo, logoContentType, ... }` with some
        // values `undefined`) because `exactOptionalPropertyTypes` treats an
        // optional property holding `undefined` as distinct from the
        // property being absent -- and "absent" is what "keep the stored
        // value" (see `upsertBranding`) means, while an explicit `null`
        // clears.
        const input: Parameters<IssuerRouteDependencies["putBranding"]>[1] = {};
        if (body.logoBase64 === null) {
          // The three logo columns move together: bytes without their
          // content type would render as a broken image, and a sha256 of
          // bytes that are gone is a lie about what is stored.
          input.logo = null;
          input.logoContentType = null;
          input.logoSha256 = null;
        } else if (body.logoBase64 !== undefined) {
          const logo = Uint8Array.from(Buffer.from(body.logoBase64, "base64"));
          input.logo = logo;
          input.logoContentType = validateLogo(logo).contentType;
          input.logoSha256 = createHash("sha256").update(logo).digest("hex");
        }
        if (body.accentColor !== undefined) {
          input.accentColor =
            body.accentColor === null
              ? null
              : validateAccentColor(body.accentColor);
        }
        if (body.contactPhone !== undefined) input.contactPhone = body.contactPhone;
        if (body.contactEmail !== undefined) input.contactEmail = body.contactEmail;
        if (body.contactWebsite !== undefined) {
          input.contactWebsite = body.contactWebsite;
        }
        if (body.headerStyle !== undefined) input.headerStyle = body.headerStyle;
        if (body.logoPosition !== undefined) input.logoPosition = body.logoPosition;
        if (body.footerNote !== undefined) input.footerNote = body.footerNote;
        if (body.paymentInstructions !== undefined) {
          input.paymentInstructions = body.paymentInstructions;
        }
        if (body.showLineCodes !== undefined) {
          input.showLineCodes = body.showLineCodes;
        }
        if (body.qrEnabled !== undefined) input.qrEnabled = body.qrEnabled;

        const branding = await dependencies.putBranding(accountId, input, issuerId);
        return context.json(brandingResponse(branding), 200);
      } catch (error) {
        return handleBrandingError(context, error);
      }
    },
    invalidRequestHook,
  );

  return routes;
}
