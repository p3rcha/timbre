import { z } from "@hono/zod-openapi";
import type { TaxRegime } from "../fiscal/v4.4/tax/types";

/**
 * Environment enum mirrored from `db/schema.ts`'s `environmentEnum`. Kept as an
 * independent literal union (rather than importing the Drizzle enum) so this
 * API-facing module stays decoupled from the persistence layer, matching the
 * existing convention in `src/types/index.ts`.
 */
export const environmentSchema = z.enum(["sandbox", "production"]).openapi("Environment");

/**
 * Tax regime enum mirrored from `db/schema.ts`'s `taxRegimeEnum`, for the same
 * decoupling-from-the-persistence-layer reason as `environmentSchema` above.
 * The literal list is pinned to `fiscal/v4.4/tax/types.ts`'s `TaxRegime` via
 * `satisfies` (a type-only import -- no runtime dependency on the fiscal
 * module) so the two cannot silently drift apart.
 */
export const taxRegimeSchema = z
  .enum(["normal", "simplificado", "zona_franca"] satisfies readonly TaxRegime[])
  .openapi("TaxRegime");

export const identificationSchema = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .openapi({
    description: "Issuer's Hacienda identification number (cedula fisica or juridica).",
    example: "3101123456",
  });

export const certificateBase64Schema = z
  .base64()
  .openapi({
    description: "Base64-encoded contents of the issuer's PKCS#12 (.p12) certificate file.",
  });

export const certificateMetadataSchema = z
  .object({
    subject: z.string().openapi({ example: "CN=Empresa S.A., 2.5.4.5=3101123456, C=CR" }),
    issuer: z.string(),
    serialNumber: z.string(),
    fingerprint: z.string().openapi({ description: "SHA-256 fingerprint, hex encoded." }),
    notBefore: z.iso.datetime({ offset: true }),
    notAfter: z.iso.datetime({ offset: true }),
    /*
     * Whether `notAfter` is already past, decided by the engine against its
     * own clock rather than left for each caller to compare. Expiry is only
     * enforced when a certificate is UPLOADED, so a stored certificate is
     * not a valid one -- and a screen doing its own comparison is a screen
     * that will eventually disagree with the issuer listing, which reports
     * exactly this field.
     */
    expired: z.boolean().openapi({
      description:
        "Whether this certificate's validity window has already ended. Nothing can be filed when it is true: signing opens the same container. Decided by the engine so this and the issuer listing's 'certificate.expired' can never disagree.",
      example: false,
    }),
  })
  .openapi("CertificateMetadata");

export const onboardIssuerProfileSchema = z
  .object({
    identification: identificationSchema,
    tradeName: z.string().trim().min(1).max(160).openapi({
      description: "Commercial trade name displayed on issued documents.",
      example: "Empresa de Prueba S.A.",
    }),
    taxRegime: taxRegimeSchema.default("normal").openapi({
      description:
        "The issuer's Hacienda tax regime. Defaults to `normal` when omitted.",
    }),
    certificateBase64: certificateBase64Schema,
    certificatePassword: z.string().min(1).openapi({
      description: "Password protecting the PKCS#12 certificate.",
    }),
  })
  .strict()
  .openapi("OnboardIssuerProfileRequest");

export const uploadCertificateSchema = z
  .object({
    certificateBase64: certificateBase64Schema,
    certificatePassword: z.string().min(1),
  })
  .strict()
  .openapi("UploadCertificateRequest");

export const issuerProfileResponseSchema = z
  .object({
    id: z.uuid(),
    identification: z.string(),
    tradeName: z.string(),
    taxRegime: taxRegimeSchema,
    /**
     * Whether this taxpayer may file. THIS ROUTE SERVES A DEACTIVATED PROFILE
     * like any other -- see `getIssuerRoute` -- so a caller that ignores this
     * field will render a taxpayer that cannot invoice as an ordinary one.
     *
     * Described here and not only on `issuerSummaryResponseSchema` because a
     * panel reads whichever of the two it happens to call, and this one is
     * also the 200 body of `PUT /{issuerId}/active`, where the field is the
     * entire answer.
     */
    active: z.boolean().openapi({
      description:
        "Whether this taxpayer may file. A deactivated taxpayer keeps its profile, branches, terminals and numbering sequences, and stops counting against the account's maxIssuers allowance; reactivating it resumes its consecutives where they stopped. This route serves a deactivated profile like any other, so read this field rather than assuming a profile that was returned can issue documents.",
      example: true,
    }),
    certificate: certificateMetadataSchema.optional(),
    /**
     * True when the stored PKCS#12 could not be parsed to read its metadata
     * (e.g. a placeholder seed row). The profile is still served; only the
     * unreadable metadata is omitted, so one malformed row cannot take the
     * whole response down. Onboarding rejects unparseable containers, so a
     * real uploaded certificate always yields `certificate`.
     */
    certificateUnreadable: z.boolean().optional(),
    /** When the regime was last set (ISO 8601). Present on every profile. */
    taxRegimeUpdatedAt: z.string().datetime({ offset: true }).optional(),
  })
  .openapi("IssuerProfileResponse");

/**
 * One issuer as reported by `GET /list` -- a summary, not the full profile
 * `issuerProfileResponseSchema` describes: no certificate metadata, because a
 * caller choosing which issuer to name next has no use for it.
 */
export const issuerSummaryResponseSchema = z
  .object({
    id: z.uuid(),
    identification: z.string(),
    tradeName: z.string(),
    taxRegime: taxRegimeSchema,
    /**
     * Whether this taxpayer may file. Additive: a caller written before this
     * field existed keeps the answer it already had, because every issuer was
     * active until a deactivation route existed to make one otherwise.
     *
     * A deactivated taxpayer is REPORTED here, not hidden. It has to be
     * findable to be reactivated, and only active profiles count against
     * `maxIssuers` -- a listing that dropped them would not add up to the
     * allowance printed beside it.
     */
    active: z.boolean().openapi({
      description:
        "Whether this taxpayer may file. A deactivated taxpayer keeps its profile, branches, terminals and numbering sequences, and stops counting against maxIssuers; reactivating it resumes its consecutives where they stopped. Only active taxpayers can issue documents.",
      example: true,
    }),
    /**
     * Whether this issuer has at least one registered terminal. Registering a
     * terminal is what provisions numbering sequences, so this tracks the
     * terminal alone -- whether that amounts to "ready to issue" is the
     * caller's rule to state, not this field's. Deliberately not `canIssue`.
     */
    hasTerminal: z.boolean(),
    /**
     * Whether this issuer holds Hacienda credentials for the environment
     * the caller named. Terminals are shared across environments and
     * credentials are not, so `hasTerminal` alone would report that a
     * taxpayer configured only in sandbox is ready to file in production.
     * Reported as the fact it is; whether it amounts to "ready to issue" is
     * the caller's rule to state.
     */
    hasCredentials: z.boolean(),
    /**
     * What Hacienda last said about those credentials. Additive: a caller
     * written before this field existed keeps the answer it already had.
     *
     * `hasCredentials` says a credential is STORED; this says whether it
     * WORKS. The fiscal worker records a rejection it meets while filing, so
     * the two can disagree -- and a readiness check reading only
     * `hasCredentials` would show a green check over a credential the engine
     * itself has recorded as refused.
     *
     * Block on `rejected` and on nothing else. `unverified` means we never
     * got a definitive answer, usually because Hacienda's IdP could not be
     * reached; refusing to file on it would charge our own uncertainty to a
     * taxpayer whose credentials may be perfectly good.
     *
     * `accepted` means a token was obtained, which the worker also clears a
     * rejection on -- and that token may have come from a cache or a refresh
     * grant rather than a fresh password check. The published description
     * says so, because the panel encodes this field: `accepted` answers "can
     * this taxpayer invoice right now", which is exactly what it is good for
     * and slightly more than "the stored password was checked just now".
     */
    credentialStatus: z
      .enum(["absent", "unverified", "accepted", "rejected"])
      .openapi({
        description:
          "What Hacienda last said about the stored credentials for this environment. 'absent': none stored. 'unverified': stored but never given a definitive answer (typically the IdP could not be reached). 'accepted': a Hacienda token was obtained for them -- possibly from a cached or refreshed token rather than a fresh password check, so read it as 'this taxpayer can file right now' rather than 'the password was re-verified this instant'. 'rejected': Hacienda refused them. Treat only 'rejected' as blocking -- 'unverified' is our uncertainty, not the taxpayer's fault.",
        example: "accepted",
      }),
    /*
     * The signing certificate's window. Additive and NULLABLE: a profile
     * onboarded before the engine recorded windows has none, and null must
     * read as "not verified", never as a pass. A caller computing readiness
     * blocks on `expired`, and should warn well before it -- a certificate
     * that lapses takes every filing with it, and unlike a credential
     * rejection nothing announces it.
     */
    certificate: z
      .object({
        notBefore: z.iso.datetime({ offset: true }).nullable(),
        notAfter: z.iso.datetime({ offset: true }),
        expired: z.boolean(),
      })
      .nullable()
      .openapi({
        description:
          "The stored signing certificate's validity window, or null when the engine never recorded one (every profile onboarded before this field existed; such a profile records a window the next time its certificate is rotated). Null means UNKNOWN, not valid. 'expired' is decided by the engine against its own clock so callers do not each re-derive it: when it is true nothing can be filed, because signing opens the same certificate. Expiry is only checked when a certificate is uploaded, so this window is the sole signal that a previously working taxpayer has lapsed -- every other field on this object will still read healthy.",
        example: {
          notBefore: "2025-01-15T00:00:00.000Z",
          notAfter: "2027-01-15T00:00:00.000Z",
          expired: false,
        },
      }),
  })
  .openapi("IssuerSummaryResponse");

export const issuersResponseSchema = z
  .object({
    issuers: z.array(issuerSummaryResponseSchema),
    /**
     * The account's `accounts.max_issuers` allowance, as stored right now.
     *
     * Reported on every read because an operator can raise it at any time
     * through the control plane. A caller that instead remembered the number
     * it was told at provisioning would keep showing a ceiling that has since
     * moved, and would hide an onboarding the account is now entitled to.
     */
    maxIssuers: z.number().int().min(1).openapi({
      description:
        "How many issuer profiles this account may hold, as currently stored. Read it from every response rather than caching it: the control plane can raise the allowance at any time.",
      example: 25,
    }),
  })
  .openapi("IssuersResponse");

/**
 * Deactivate a taxpayer, or bring one back.
 *
 * A state change and nothing else: nothing is deleted, so the taxpayer's
 * numbering sequences survive and a reactivated one resumes its consecutives
 * where they stopped. `active` is a required boolean rather than two verbs so
 * a caller states the state it wants rather than the transition it guesses it
 * is in.
 */
export const setIssuerActiveSchema = z
  .object({
    active: z.boolean().openapi({
      description:
        "False deactivates the taxpayer: it can no longer file, and it stops counting against the account's maxIssuers allowance. True reactivates it, which re-checks that allowance and is refused with issuer_limit_reached when the freed slot has since been taken. Nothing is ever deleted, so numbering resumes where it stopped.",
      example: false,
    }),
  })
  .strict()
  .openapi("SetIssuerActiveRequest");

export const updateTaxRegimeRequestSchema = z
  .object({
    taxRegime: taxRegimeSchema.openapi({
      description:
        "Replacement regime. Drives every future invoice's derivation; past documents keep the regime their frozen provenance recorded.",
    }),
  })
  .openapi("UpdateTaxRegimeRequest");

export const createActivitySchema = z
  .object({
    code: z.string().trim().min(1).max(20).openapi({
      description: "Hacienda economic activity code.",
      example: "620100",
    }),
    name: z.string().trim().min(1).max(160),
    isDefault: z.boolean().default(false),
  })
  .strict()
  .openapi("CreateActivityRequest");

export const activityResponseSchema = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    isDefault: z.boolean(),
  })
  .openapi("ActivityResponse");

export const setEnvironmentCredentialSchema = z
  .object({
    haciendaUsername: z.string().trim().min(1).max(160),
    haciendaPassword: z.string().min(1),
  })
  .strict()
  .openapi("SetEnvironmentCredentialRequest");

export const environmentCredentialResponseSchema = z
  .object({
    id: z.uuid(),
    environment: environmentSchema,
    haciendaUsername: z.string(),
    /**
     * What this save's own preflight found. `unreachable` appears only
     * here and never in `EnvironmentCredentialState`: it describes the
     * attempt, not the credentials, and nothing about it is stored.
     */
    verification: z
      .object({
        outcome: z.enum(["accepted", "rejected", "unreachable"]),
        detail: z.string().nullable(),
      })
      .openapi("CredentialVerificationAttempt"),
  })
  .openapi("EnvironmentCredentialResponse");

export const createBranchSchema = z
  .object({
    code: z.string().trim().min(1).max(20).openapi({
      description: "Hacienda branch (sucursal) code.",
      example: "001",
    }),
    name: z.string().trim().min(1).max(160),
  })
  .strict()
  .openapi("CreateBranchRequest");

export const branchResponseSchema = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    active: z.boolean(),
  })
  .openapi("BranchResponse");

export const createTerminalSchema = z
  .object({
    code: z.string().trim().min(1).max(20).openapi({
      description: "Hacienda terminal (punto de venta) code.",
      example: "01",
    }),
    name: z.string().trim().min(1).max(160),
  })
  .strict()
  .openapi("CreateTerminalRequest");

export const terminalResponseSchema = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    active: z.boolean(),
  })
  .openapi("TerminalResponse");

export const branchesResponseSchema = z
  .object({ branches: z.array(branchResponseSchema) })
  .openapi("BranchesResponse");

export const terminalsResponseSchema = z
  .object({ terminals: z.array(terminalResponseSchema) })
  .openapi("TerminalsResponse");

/**
 * Deliberately not the credential. The panel and the customer's own screens
 * need to know whether this environment is configured and, to recognise a
 * typo, which username was used. The password is sealed at rest and there is
 * no screen that needs it opened.
 */
export const credentialVerificationSchema = z
  .object({
    /**
     * What Hacienda's IdP answered. Only definitive answers reach this
     * shape: an attempt that could not reach the IdP is reported on the
     * write's own response and never stored, because it is a fact about the
     * attempt, not about the credentials.
     */
    outcome: z.enum(["accepted", "rejected"]),
    verifiedAt: z.iso.datetime({ offset: true }),
    /** Redacted IdP text for a rejection; null for an acceptance. */
    detail: z.string().nullable(),
  })
  .openapi("CredentialVerification");

export const environmentCredentialStateSchema = z
  .object({
    configured: z.boolean(),
    haciendaUsername: z.string().nullable(),
    verification: credentialVerificationSchema.nullable(),
  })
  .openapi("EnvironmentCredentialState");

export type Environment = z.infer<typeof environmentSchema>;
export type OnboardIssuerProfileInput = z.infer<typeof onboardIssuerProfileSchema>;
export type UploadCertificateInput = z.infer<typeof uploadCertificateSchema>;
export type IssuerProfileResponse = z.infer<typeof issuerProfileResponseSchema>;
export type IssuerSummaryResponse = z.infer<typeof issuerSummaryResponseSchema>;
export type IssuersResponse = z.infer<typeof issuersResponseSchema>;
export type SetIssuerActiveInput = z.infer<typeof setIssuerActiveSchema>;
export type CreateActivityInput = z.infer<typeof createActivitySchema>;
export type ActivityResponse = z.infer<typeof activityResponseSchema>;
export type SetEnvironmentCredentialInput = z.infer<typeof setEnvironmentCredentialSchema>;
export type EnvironmentCredentialResponse = z.infer<typeof environmentCredentialResponseSchema>;
export type CreateBranchInput = z.infer<typeof createBranchSchema>;
export type BranchResponse = z.infer<typeof branchResponseSchema>;
export type CreateTerminalInput = z.infer<typeof createTerminalSchema>;
export type TerminalResponse = z.infer<typeof terminalResponseSchema>;
export type BranchesResponse = z.infer<typeof branchesResponseSchema>;
export type TerminalsResponse = z.infer<typeof terminalsResponseSchema>;
export type EnvironmentCredentialState = z.infer<typeof environmentCredentialStateSchema>;
