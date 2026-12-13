import { decryptCertificate, encryptCertificate } from "../lib/crypto";
import type { KeyProvider } from "../lib/key-provider";
import {
  documentIdentification,
  documentIdentificationForType,
  identificationTypeFromCertificateForm,
} from "../lib/identification";
import type {
  CertificateMetadata,
  SignatureProvider,
} from "../fiscal/signature/signature-provider";
import {
  HaciendaAuthError,
  type HaciendaAuthClient,
} from "../hacienda/auth-client";
import type { TaxRegime } from "../fiscal/v4.4/tax/types";
import type { Environment, EnvironmentCredentialState } from "./schemas";
import { taxRegimeSchema } from "./schemas";

export interface StoredIssuerProfile {
  id: string;
  accountId: string;
  identification: string;
  tradeName: string;
  /**
   * The issuer's tax regime. Drives derivation: `simplificado` charges no
   * IVA, and `zona_franca` is deliberately unmodelled and refuses rather
   * than guess -- see `fiscal/v4.4/tax/derive.ts`.
   */
  taxRegime: TaxRegime;
  /** When the regime was last set (see the column note in `db/schema.ts`). */
  taxRegimeUpdatedAt: Date;
  /** AES-GCM versioned envelope (see `lib/crypto.ts`), never plaintext. */
  certificateP12: Uint8Array;
  /** AES-GCM versioned envelope, never plaintext. */
  certificatePassword: Uint8Array;
  /*
   * The stored certificate's validity window and identity, recorded when the
   * container was parsed. Null for every profile onboarded before these
   * columns existed: the engine never observed those windows, and inventing
   * one -- or treating the absence as "fine" -- is the failure this whole
   * field exists to prevent.
   *
   * Not derived on read. Opening a PKCS#12 needs the password unwrapped from
   * the KMS, which is far too much work for a listing an account's panel
   * calls on every page load.
   */
  certificateNotBefore: Date | null;
  certificateNotAfter: Date | null;
  /** SHA-256, hex. Lets an operator tell two uploads apart in a support thread. */
  certificateFingerprint: string | null;
  active: boolean;
}

export interface StoredActivity {
  id: string;
  code: string;
  name: string;
  isDefault: boolean;
}

export interface StoredEnvironmentCredential {
  id: string;
  environment: Environment;
  haciendaUsername: string;
}

/**
 * A stored Hacienda IdP credential, password included as its still-encrypted
 * envelope. Unlike {@link StoredEnvironmentCredential} (the HTTP-facing shape,
 * which deliberately never carries the secret), this is what the fiscal worker
 * reads: it decrypts the envelope with `config.masterKey` immediately before
 * requesting a token, exactly as `getIssuerProfile` does for the certificate.
 */
export interface StoredHaciendaCredential {
  haciendaUsername: string;
  /** AES-GCM versioned envelope (see `lib/crypto.ts`), never plaintext. */
  haciendaPassword: Uint8Array;
}

export interface StoredBranch {
  id: string;
  code: string;
  name: string;
  active: boolean;
}

export interface StoredTerminal {
  id: string;
  code: string;
  name: string;
  active: boolean;
}

/**
 * One issuer's stored credential row for one environment, as
 * `listCredentialVerdicts` returns it. The two nullable columns encode three
 * states between them -- see `db/schema.ts` on
 * `issuer_environment_credentials`.
 */
export interface StoredCredentialVerdict {
  issuerId: string;
  verifiedAt: Date | null;
  verificationError: string | null;
}

/** The stored credential state as a listing reports it; see {@link IssuerSummary.credentialStatus}. */
export type CredentialStatus =
  | "absent"
  | "unverified"
  | "accepted"
  | "rejected";

/**
 * Read the two verdict columns as the one word a caller can act on. Kept
 * beside the columns' own documentation so the encoding is decoded in exactly
 * one place: a screen reasoning about `verifiedAt !== null && error === null`
 * for itself is a screen that will eventually get it backwards.
 */
function credentialStatusOf(
  verdict: StoredCredentialVerdict | undefined,
): CredentialStatus {
  if (!verdict) return "absent";
  if (verdict.verifiedAt === null) return "unverified";
  return verdict.verificationError === null ? "accepted" : "rejected";
}

/**
 * Read the stored window as the listing reports it, or `null` when there is
 * none. A row missing `certificateNotAfter` has no window at all: `notBefore`
 * alone cannot say whether anything can be filed, so it is not half-reported.
 */
function certificateWindowOf(
  issuer: Pick<
    StoredIssuerProfile,
    "certificateNotBefore" | "certificateNotAfter"
  >,
  now: number,
): CertificateWindow | null {
  const notAfter = issuer.certificateNotAfter;
  if (notAfter === null) return null;
  return {
    notBefore: issuer.certificateNotBefore?.toISOString() ?? null,
    notAfter: notAfter.toISOString(),
    expired: now > notAfter.getTime(),
  };
}

/**
 * What `listIssuers` reports per issuer -- a summary, not the full profile.
 *
 * It carries the certificate's validity window, which it once deliberately did
 * not. The original reason still holds for everything else in the container --
 * a control plane choosing which issuer to name next has no use for the
 * subject or the serial, and this endpoint has to stay cheap enough to call on
 * every page load for an account holding fifty taxpayers. The window is the
 * exception because it is the one readiness fact that changes WITHOUT anybody
 * touching the account: expiry is refused at upload and never checked again,
 * so a certificate that lapses on a Tuesday leaves `hasTerminal`,
 * `hasCredentials` and `credentialStatus` all reading green while every filing
 * dies at signing. Three stored columns cost the listing nothing.
 */
export interface IssuerSummary {
  id: string;
  identification: string;
  tradeName: string;
  taxRegime: TaxRegime;
  /**
   * Whether this taxpayer may file. A deactivated one stays in the listing
   * rather than vanishing from it: a vendor needs to see it to reactivate it,
   * and needs it to explain why their count is what it is. Only ACTIVE
   * profiles are counted against `maxIssuers`, so a listing that hid the
   * inactive ones would show a collection that does not add up to the
   * allowance beside it.
   */
  active: boolean;
  hasTerminal: boolean;
  /**
   * Whether Hacienda credentials are stored for the environment the caller
   * asked about. Separate from `hasTerminal` because the two are scoped
   * differently in this schema: branches and terminals are shared across
   * environments, while credentials are keyed per environment. A taxpayer
   * configured in sandbox therefore reports `hasTerminal: true` in
   * production too -- and a screen reading that alone would tell an operator
   * a real document can be filed that would fail at authentication.
   */
  hasCredentials: boolean;
  /**
   * What Hacienda last said about those credentials, for the environment the
   * caller asked about. Four states, and only ONE of them means the taxpayer
   * cannot file:
   *
   * - `absent` -- no credentials stored. `hasCredentials` is false.
   * - `unverified` -- stored, never given a definitive answer. Either nothing
   *   has asked yet, or every attempt failed to reach the IdP.
   * - `accepted` -- Hacienda issued a token for them. A token, not
   *   necessarily a fresh password check: the fiscal worker also clears a
   *   rejection when the token it filed with came from its cache or a
   *   refresh grant, so `accepted` can outlast a credential that has just
   *   broken by up to the refresh token's remaining lifetime. It is still
   *   the right answer to "can this taxpayer invoice" -- during that window
   *   documents really are being filed and accepted -- and the next password
   *   grant re-records the rejection if one is due. See
   *   `withdrawStaleCredentialRejection` in `invoices/processor.ts`.
   * - `rejected` -- Hacienda refused them with `invalid_grant`, either when
   *   they were saved or while a real document was being filed.
   *
   * A caller computing readiness must block on `rejected` alone. Treating
   * `unverified` as not-ready would lock a taxpayer out of filing because WE
   * could not reach Hacienda -- our uncertainty charged to them, which is the
   * same class of error as telling them their credentials were refused when
   * they never were. `absent` is already carried by `hasCredentials`.
   */
  credentialStatus: CredentialStatus;
  /**
   * The signing certificate's validity window, or `null` when the engine
   * never recorded one -- every profile onboarded before the columns existed.
   *
   * `null` is NOT "fine". It means unknown, and a caller must render it as
   * unknown rather than folding it into a pass: the whole point of the field
   * is that a green readiness check over a lapsed certificate is a lie. A
   * profile reaches a real window by having its certificate rotated, which
   * `PUT .../certificate` already does.
   */
  certificate: CertificateWindow | null;
}

/**
 * The stored certificate's window as a listing reports it.
 *
 * `expired` is decided here rather than left to the caller for the same
 * reason `credentialStatus` decodes its two columns in one place: a screen
 * comparing `notAfter` to its own clock is a screen that will eventually get
 * the comparison, or the time zone, backwards.
 */
export interface CertificateWindow {
  notBefore: string | null;
  notAfter: string;
  /** Whether `notAfter` is already in the past. Nothing can be filed if so. */
  expired: boolean;
}

/**
 * What `listIssuers` answers: the account's issuers together with the
 * allowance that bounds them.
 *
 * The allowance rides along with the listing rather than being left for the
 * caller to remember from provisioning, because
 * `POST /core/v1/control/accounts/:accountId/allowance` can raise it
 * afterwards. A caller holding a copy taken at provisioning time would show a
 * ceiling that has since moved -- refusing an onboarding the account is now
 * entitled to, or worse, presenting room that never existed.
 */
export interface IssuerListing {
  issuers: IssuerSummary[];
  /** The account's stored `accounts.max_issuers`, never a recomputed guess. */
  maxIssuers: number;
}

/**
 * Persistence boundary the service depends on. Implementations talk to the
 * real database (see `db/issuers-store.ts`); tests inject an in-memory fake so
 * `service.test.ts` never touches Postgres.
 */
export interface IssuerRepository {
  /** Returns null when the account is already at its allowance. */
  insertIssuerProfileWithinAllowance(row: {
    accountId: string;
    identification: string;
    tradeName: string;
    taxRegime?: TaxRegime;
    certificateP12: Uint8Array;
    certificatePassword: Uint8Array;
    /*
     * The window parsed out of the container being stored. Optional only so
     * that a caller with no metadata to hand (a fixture, a seed) can still
     * write a row; every production path has just parsed the certificate and
     * MUST pass them, or it stores a profile whose readiness cannot be judged.
     */
    certificateNotBefore?: Date | null;
    certificateNotAfter?: Date | null;
    certificateFingerprint?: string | null;
  }): Promise<StoredIssuerProfile | null>;
  insertIssuerProfile(row: {
    accountId: string;
    identification: string;
    tradeName: string;
    /** Omit to let the database column default (`normal`) apply. */
    taxRegime?: TaxRegime;
    certificateP12: Uint8Array;
    certificatePassword: Uint8Array;
  }): Promise<StoredIssuerProfile>;
  /**
   * Every profile the account holds, INACTIVE ONES INCLUDED.
   *
   * Deliberately unfiltered: a deactivated taxpayer has to stay visible so a
   * vendor can reactivate it, and `requireIssuer` has to be able to resolve
   * one in order to reactivate it at all. The allowance is enforced by
   * counting the active subset at the two sites that enforce it
   * (`onboardIssuerProfile` and `insertIssuerProfileWithinAllowance`), never
   * by narrowing this read -- narrowing it would make a deactivated taxpayer
   * unreachable and unreactivatable.
   */
  listIssuerProfilesByAccountId(accountId: string): Promise<StoredIssuerProfile[]>;
  /**
   * Clear `active` on one of the account's issuers, freeing the allowance slot
   * it occupies. Idempotent, and a state change and nothing else: NOTHING is
   * deleted -- not the profile, not its branches or terminals, and above all
   * not a `sequences` row, because consecutive numbering is legally gapless
   * and a reactivated taxpayer must keep counting where it left off.
   *
   * Null when the account holds no such issuer.
   */
  deactivateIssuerProfile(
    accountId: string,
    issuerId: string,
  ): Promise<StoredIssuerProfile | null>;
  /**
   * Set `active` on one of the account's issuers, but only while the account
   * is still under its allowance counting ACTIVE profiles.
   *
   * Reactivation is an onboarding as far as the allowance is concerned: a
   * vendor at their cap who deactivated A to make room for B must not then be
   * able to reactivate A and hold both. Enforced inside the same
   * account-row lock `insertIssuerProfileWithinAllowance` takes, so the two
   * cannot race each other into an over-allowance account.
   *
   * Null when reactivating would exceed the allowance. An issuer that is
   * ALREADY active is returned unchanged rather than refused -- it occupies
   * the slot it is being asked to keep, so counting it against itself would
   * refuse a no-op.
   */
  activateIssuerProfileWithinAllowance(
    accountId: string,
    issuerId: string,
  ): Promise<StoredIssuerProfile | null>;
  findIssuerProfileForAccount(
    accountId: string,
    issuerId: string,
  ): Promise<StoredIssuerProfile | null>;
  /** How many issuers this account may hold; null when the account is gone. */
  findAccountIssuerAllowance(accountId: string): Promise<number | null>;
  findIssuerProfileByAccountId(
    accountId: string,
  ): Promise<StoredIssuerProfile | null>;
  /**
   * Look an issuer up by its own id rather than its account's. The self-service
   * HTTP routes always authenticate as an account, but the fiscal worker only
   * ever holds the invoice's `issuerId`, so it needs this lookup to reach the
   * signing certificate.
   */
  findIssuerProfileById(issuerId: string): Promise<StoredIssuerProfile | null>;
  /**
   * Replace the stored container AND the window it was parsed from. The two
   * move together on purpose: a rotation that wrote the new certificate but
   * left the old window would report the expiry the vendor just fixed.
   */
  updateIssuerCertificate(
    issuerId: string,
    values: {
      certificateP12: Uint8Array;
      certificatePassword: Uint8Array;
      certificateNotBefore: Date;
      certificateNotAfter: Date;
      certificateFingerprint: string;
    },
  ): Promise<void>;
  /**
   * Replace the regime and stamp `taxRegimeUpdatedAt` with the change time.
   * A replacement, not a history: past documents carry their regime in frozen
   * provenance (`R-REGIME-*`), so the row needs only the present value and
   * when it became present.
   */
  updateIssuerTaxRegime(
    issuerId: string,
    taxRegime: TaxRegime,
  ): Promise<StoredIssuerProfile | null>;

  findActivityByCode(issuerId: string, code: string): Promise<boolean>;
  insertActivity(
    issuerId: string,
    activity: { code: string; name: string; isDefault: boolean },
  ): Promise<StoredActivity>;
  listActivities(issuerId: string): Promise<StoredActivity[]>;

  upsertEnvironmentCredential(
    issuerId: string,
    values: {
      environment: Environment;
      haciendaUsername: string;
      haciendaPassword: Uint8Array;
    },
  ): Promise<StoredEnvironmentCredential>;

  /**
   * Read back one issuer's stored Hacienda credential for an environment,
   * password envelope included. Used only by the fiscal worker; the HTTP layer
   * never reads a stored secret back out.
   */
  findEnvironmentCredential(
    issuerId: string,
    environment: Environment,
  ): Promise<StoredHaciendaCredential | null>;

  /**
   * The HTTP-facing read of a stored credential: the username and the last
   * verdict, and deliberately NOT the sealed password. `findEnvironmentCredential`
   * above exists for the fiscal worker, which needs the secret; the panel's
   * read used to borrow it and pulled an encrypted password into a request
   * that had no use for it. Two methods keep the secret on the one path that
   * needs it.
   */
  findEnvironmentCredentialState(
    issuerId: string,
    environment: Environment,
  ): Promise<{
    haciendaUsername: string;
    verifiedAt: Date | null;
    verificationError: string | null;
  } | null>;

  /**
   * Record a DEFINITIVE answer from Hacienda about these credentials.
   * Callers must not call this for an attempt that never reached the IdP:
   * nothing was learned, and writing here would file a verdict Hacienda
   * never gave. `upsertEnvironmentCredential` has already reset the verdict
   * for the credential it stored, so skipping this call is what leaves the
   * row honestly at "never checked".
   */
  recordCredentialVerification(
    issuerId: string,
    environment: Environment,
    verdict: { verifiedAt: Date; error: string | null },
  ): Promise<void>;

  /**
   * Withdraw a stored rejection once a bearer token has been obtained for
   * these credentials again, and do nothing at all when the row is not
   * accusing anybody.
   *
   * The fiscal worker calls this on the path where a filing's token request
   * SUCCEEDED. Without it a rejection recorded at filing time could never go
   * back to green from the engine: only a credential save writes an
   * acceptance, so a taxpayer whose ATV account locked and then unlocked
   * would keep being told Hacienda refuses them while every document filed
   * perfectly well. The ability to make a durable claim about a customer has
   * to come with the ability to withdraw it.
   *
   * The caller's evidence is that a token exists, which is not the same as
   * the stored password having been re-presented -- `getAccessToken` may have
   * answered from its cache or spent a refresh grant. See
   * `withdrawStaleCredentialRejection` in `invoices/processor.ts` for the
   * bound on that window and why erring towards withdrawal is the right way
   * round.
   *
   * Implementations MUST make this a no-op when no rejection is stored --
   * this runs on the accepting path of every filing -- and MUST NOT let it
   * overwrite a verdict newer than `verifiedAt`.
   */
  clearCredentialRejection(
    issuerId: string,
    environment: Environment,
    verifiedAt: Date,
  ): Promise<void>;

  findBranchByCode(issuerId: string, code: string): Promise<boolean>;
  insertBranch(
    issuerId: string,
    branch: { code: string; name: string },
  ): Promise<StoredBranch>;
  /** The code is returned because it is half of the numbering-sequence key. */
  findBranchById(
    issuerId: string,
    branchId: string,
  ): Promise<{ id: string; code: string } | null>;
  listBranches(issuerId: string): Promise<StoredBranch[]>;

  findTerminalByCode(branchId: string, code: string): Promise<boolean>;
  insertTerminal(
    branchId: string,
    terminal: { code: string; name: string },
  ): Promise<StoredTerminal>;
  /**
   * The branch is already scoped by account (see `findBranchById`) by the
   * time this is called, so it is keyed on the branch alone -- the same
   * relationship `findTerminalByCode` and `insertTerminal` already trust.
   */
  listTerminals(branchId: string): Promise<StoredTerminal[]>;
  /**
   * Which of these issuers has at least one registered terminal, across all
   * of its branches -- one batched lookup, not a per-issuer existence check.
   * `listIssuers` calls this once for an account's whole page: a vendor
   * holding fifty taxpayers would otherwise fire fifty round trips, one per
   * issuer, on every page load. Returns the subset of `issuerIds` that has a
   * terminal; an id absent from the result has none.
   */
  listIssuerIdsWithTerminal(issuerIds: string[]): Promise<string[]>;
  /**
   * What each of these issuers holds for one environment: a row per issuer
   * that has credentials there, carrying the verdict columns. The same
   * batched shape as `listIssuerIdsWithTerminal`, and for the same reason --
   * a vendor holding fifty taxpayers must not cost fifty round trips per
   * page load. An issuer absent from the result has no credentials at all.
   *
   * Environment-scoped because credentials are, while terminals are shared:
   * a taxpayer configured in sandbox has no production credentials, and
   * reporting otherwise is what would tell a screen it can file a real
   * document it cannot authenticate.
   *
   * The verdict rides along rather than costing a second query: the unique
   * index on (issuer_id, environment) already yields one row per issuer, so
   * whether the stored credential was ACCEPTED is the same round trip as
   * whether it EXISTS.
   */
  listCredentialVerdicts(
    issuerIds: string[],
    environment: Environment,
  ): Promise<StoredCredentialVerdict[]>;
  /**
   * Create the numbering sequences a terminal issues from, if they do not exist.
   * One row per (issuer, environment, branch, terminal, document type), each
   * starting at 1. Idempotent: re-registering provisions nothing new.
   */
  ensureSequences(params: {
    issuerId: string;
    branchCode: string;
    terminalCode: string;
  }): Promise<number>;

  /**
   * Branding metadata only -- logo bytes never come back out through this
   * method. Nothing above the store needs to read a logo back; a panel only
   * needs to know one is set (`logoSha256`) and how to serve it later.
   * Returns null when no branding has ever been stored for this issuer.
   */
  getBranding(issuerId: string): Promise<StoredBranding | null>;
  /**
   * Upsert keyed on the issuer id, matching `issuer_branding`'s primary key --
   * a second call for the same issuer updates the one row, never inserts a
   * second.
   */
  upsertBranding(
    issuerId: string,
    values: BrandingUpsert,
  ): Promise<StoredBranding>;
}

/**
 * Three states per field, and the difference between the last two is what
 * makes branding editable rather than merely settable:
 *
 * - **absent** — keep the stored value. A save that only changes the accent
 *   colour must not blank out a logo nobody re-sent.
 * - **a value** — replace it.
 * - **`null`** — clear it. Every `issuer_branding` column is nullable and
 *   none of them is fiscal, so a wrong logo or a typo'd phone has to be
 *   removable through the API rather than by hand-written SQL.
 */
export interface BrandingUpsert {
  logo?: Uint8Array | null;
  logoContentType?: string | null;
  logoSha256?: string | null;
  accentColor?: string | null;
  contactPhone?: string | null;
  contactEmail?: string | null;
  contactWebsite?: string | null;
  headerStyle?: BrandingHeaderStyle | null;
  logoPosition?: BrandingLogoPosition | null;
  footerNote?: string | null;
  paymentInstructions?: string | null;
  /** Not nullable: a toggle is on or off, and absent keeps it. */
  showLineCodes?: boolean;
  qrEnabled?: boolean;
}

export type BrandingHeaderStyle = "band" | "minimal";
export type BrandingLogoPosition = "left" | "center";

/** See `getBranding`/`upsertBranding` above -- never carries logo bytes. */
export interface StoredBranding {
  logoContentType: string | null;
  logoSha256: string | null;
  accentColor: string | null;
  contactPhone: string | null;
  contactEmail: string | null;
  contactWebsite: string | null;
  headerStyle: string | null;
  logoPosition: string | null;
  footerNote: string | null;
  paymentInstructions: string | null;
  showLineCodes: boolean;
  qrEnabled: boolean;
  updatedAt: string;
}

/**
 * What `IssuerService.getBranding`/`putBranding` serve. Same shape as
 * `StoredBranding`, except `updatedAt` may be null -- an issuer that has
 * never had its branding set has no row to report a time from, and that is a
 * legitimate, common state (every issuer starts here), not an error.
 */
export type BrandingState = Omit<StoredBranding, "updatedAt"> & {
  updatedAt: string | null;
};

export type IssuerServiceErrorCode =
  | "issuer_not_found"
  | "issuer_already_onboarded"
  /** The account holds several issuers and the request named none. */
  | "issuer_id_required"
  /** The account is at its `max_issuers` allowance. */
  | "issuer_limit_reached"
  | "branch_not_found"
  | "certificate_password_invalid"
  | "certificate_incomplete"
  | "certificate_invalid"
  | "certificate_not_yet_valid"
  | "certificate_expired"
  | "certificate_identification_missing"
  | "certificate_identification_mismatch"
  | "duplicate_activity_code"
  | "duplicate_branch_code"
  | "duplicate_terminal_code";

export class IssuerServiceError extends Error {
  constructor(
    public readonly code: IssuerServiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "IssuerServiceError";
  }
}

export interface IssuerProfileResult {
  id: string;
  identification: string;
  tradeName: string;
  taxRegime: TaxRegime;
  /** When the regime was last set, ISO 8601. */
  taxRegimeUpdatedAt: string;
  active: boolean;
  /**
   * Present whenever the stored container parsed, with `expired` decided by
   * the engine against its own clock -- the SAME comparison
   * `IssuerSummary.certificate` reports. A caller reading the profile on one
   * screen and the listing on another must never see the two disagree, which
   * is exactly what happens when each screen compares `notAfter` itself.
   */
  certificate?: CertificateMetadata & { expired: boolean };
  /** True when the stored container could not be parsed (see the schema note). */
  certificateUnreadable?: boolean;
}

export interface IssuerServiceDependencies {
  repository: IssuerRepository;
  signatureProvider: SignatureProvider;
  /** Seals/opens secrets at rest (see `lib/key-provider.ts`). */
  keyProvider: KeyProvider;
  /**
   * Used only to ask Hacienda for a token when credentials are saved. The
   * preflight calls `invalidate` first on purpose -- see
   * `setEnvironmentCredential`.
   */
  authClient: HaciendaAuthClient;
}

/**
 * Costa Rica's Firma Digital Costarricense PKI convention encodes the
 * certificate holder's cedula/identification number in the certificate
 * Subject's SERIALNUMBER attribute (X.500 OID 2.5.4.5). We verified
 * empirically (see `service.test.ts`) that `@peculiar/x509` -- the library the
 * signature provider parses certificates with -- renders this RDN using its
 * raw dotted OID form ("2.5.4.5=...") rather than the friendly "SERIALNUMBER="
 * name, because it has no name mapping registered for that OID. We match both
 * forms defensively in case a differently-configured certificate ever
 * produces the friendly name. Subjects are comma-separated RDN lists, so we
 * stop at the next comma.
 */
const IDENTIFICATION_RDN_PATTERN = /(?:2\.5\.4\.5|SERIALNUMBER)=([^,]+)/i;

/**
 * Extract the identification value from a certificate subject using the
 * Costa Rica Firma Digital convention above. Returns `null` when the RDN is
 * absent. For fiscal onboarding the certificate IS the legal signing
 * identity, so a missing RDN is treated as a fail-closed rejection by the
 * caller (see `assertIdentificationMatches`) rather than silently accepted:
 * an absent RDN is trivial to produce and would otherwise let anyone bypass
 * the one control tying the certificate to the claimed issuer identity.
 */
function extractIdentificationFromSubject(subject: string): string | null {
  const match = subject.match(IDENTIFICATION_RDN_PATTERN);
  return match?.[1]?.trim() || null;
}

/** Normalize an identification value for comparison: strip separators, uppercase. */
function normalizeIdentification(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}

async function inspectCertificateSafely(
  signatureProvider: SignatureProvider,
  certificate: Uint8Array,
  password: Uint8Array,
): Promise<CertificateMetadata> {
  try {
    return await signatureProvider.inspectPkcs12(certificate, password);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    // node-forge's PKCS#12 MAC verification failure message, surfaced
    // unchanged by `PeculiarSignatureProvider.inspectPkcs12`.
    if (/invalid password|mac could not be verified/i.test(message)) {
      throw new IssuerServiceError(
        "certificate_password_invalid",
        "Certificate password is incorrect",
      );
    }

    // The signature provider's explicit error for a PKCS#12 container missing
    // a private key or certificate bag.
    if (/missing a private key or certificate/i.test(message)) {
      throw new IssuerServiceError(
        "certificate_incomplete",
        "Certificate file is missing a private key or certificate",
      );
    }

    throw new IssuerServiceError(
      "certificate_invalid",
      `Certificate could not be read: ${message}`,
    );
  }
}

/**
 * Detect a Postgres unique-constraint violation (SQLSTATE 23505). The pre-checks below
 * (`findActivityByCode`, `findBranchByCode`, etc.) are a fast, friendly path,
 * but they can never be race-free on their own: two concurrent requests can
 * both pass the check before either inserts. The real unique indexes
 * (`issuer_profiles_account_id_unique`, `issuer_activities_issuer_id_code_unique`,
 * `branches_issuer_id_code_unique`, `terminals_branch_id_code_unique`) are the
 * actual source of truth, so every insert behind a uniqueness rule is wrapped
 * with this to convert the raw driver error into the same `IssuerServiceError`
 * the pre-check produces.
 */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505"
  );
}

/** Run an insert that is guarded by a unique constraint; map a race to `code`/`message`. */
async function insertUniqueOrThrow<T>(
  insert: () => Promise<T>,
  code: IssuerServiceErrorCode,
  message: string,
): Promise<T> {
  try {
    return await insert();
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new IssuerServiceError(code, message);
    }
    throw error;
  }
}

/**
 * The three columns a parsed container contributes to its issuer's row.
 *
 * One place, because both write paths -- onboarding and rotation -- must
 * record exactly the same thing. A rotation that recorded a different shape
 * than an onboard is a listing that reports two kinds of truth.
 */
function certificateColumnsFrom(metadata: CertificateMetadata): {
  certificateNotBefore: Date;
  certificateNotAfter: Date;
  certificateFingerprint: string;
} {
  return {
    certificateNotBefore: new Date(metadata.notBefore),
    certificateNotAfter: new Date(metadata.notAfter),
    certificateFingerprint: metadata.fingerprint,
  };
}

function assertCertificateIsCurrentlyValid(metadata: CertificateMetadata): void {
  const now = Date.now();

  if (now < Date.parse(metadata.notBefore)) {
    throw new IssuerServiceError(
      "certificate_not_yet_valid",
      "Certificate validity period has not started yet",
    );
  }

  if (now > Date.parse(metadata.notAfter)) {
    throw new IssuerServiceError(
      "certificate_expired",
      "Certificate validity period has expired",
    );
  }
}

function assertIdentificationMatches(
  metadata: CertificateMetadata,
  identification: string,
): void {
  const certificateIdentification = extractIdentificationFromSubject(
    metadata.subject,
  );

  if (certificateIdentification === null) {
    // Fail closed: a certificate without a parseable identification RDN
    // cannot be tied to the claimed issuer identity at all, so it is
    // rejected rather than silently accepted.
    throw new IssuerServiceError(
      "certificate_identification_missing",
      "Certificate subject does not include an identification (SERIALNUMBER) attribute",
    );
  }

  // The certificate's SERIALNUMBER carries a prefixed form ("CPF-01-2345-6789")
  // while the caller may legitimately register any of three forms naming the
  // same taxpayer: that same prefixed form, the naively-stripped bare number
  // ("0123456789" — prefix and dashes gone, leading zero still there), or the
  // Anexos-note-4 DOCUMENT form a físicas signup form would actually show
  // someone ("123456789" — no leading zero). The third comparison is why: a
  // real UI has no reason to ask a persona física for a form nobody uses,
  // and without it a correctly-typed cédula was rejected as a "mismatch"
  // against its own certificate. (The type prefix itself is not part of the
  // identity: Hacienda's own Clave carries the bare numeric cédula.)
  const identificationType = identificationTypeFromCertificateForm(
    certificateIdentification,
  );
  const canonicalMatch =
    identificationType !== null &&
    documentIdentificationForType(certificateIdentification, identificationType) ===
      documentIdentificationForType(identification, identificationType);

  if (
    normalizeIdentification(certificateIdentification) !==
      normalizeIdentification(identification) &&
    documentIdentification(certificateIdentification) !==
      documentIdentification(identification) &&
    !canonicalMatch
  ) {
    throw new IssuerServiceError(
      "certificate_identification_mismatch",
      "Certificate identification does not match the issuer identification",
    );
  }
}

/**
 * What gets stored for `identification`, once `assertIdentificationMatches`
 * has already confirmed the caller's value names the same taxpayer as the
 * certificate: the certificate's own RDN, in the exact numeric form Anexos
 * note 4 requires for a DOCUMENT (a physical-person cédula's leading zero
 * stripped, everything else kept as-is) -- never the caller-typed value
 * verbatim, since `assertIdentificationMatches` deliberately accepts either
 * form and a caller who typed the un-stripped ten-digit form would otherwise
 * have it persisted and later rejected by Hacienda's own receiver registry
 * (it validates the DOCUMENT form, not the certificate's prefixed one).
 *
 * Falls back to `documentIdentification(fallback)` only when the
 * certificate's prefix names no known type (the RDN itself was already
 * confirmed non-null by the caller) -- best-effort rather than a hard
 * failure, since Anexos note 4 is only vendored for tipo 01/03 (see
 * `fiscal/v4.4/receiver.ts`'s docblock).
 */
function canonicalIdentification(
  metadata: CertificateMetadata,
  fallback: string,
): string {
  const certificateIdentification = extractIdentificationFromSubject(
    metadata.subject,
  );
  if (certificateIdentification === null) {
    return documentIdentification(fallback);
  }
  const identificationType = identificationTypeFromCertificateForm(
    certificateIdentification,
  );
  return identificationType === null
    ? documentIdentification(certificateIdentification)
    : documentIdentificationForType(certificateIdentification, identificationType);
}

export type CredentialVerificationOutcome =
  | "accepted"
  | "rejected"
  | "unreachable";

export interface CredentialVerificationResult {
  outcome: CredentialVerificationOutcome;
  /**
   * Redacted IdP text, capped at {@link MAX_VERIFICATION_DETAIL_LENGTH}
   * characters; null only for an acceptance.
   */
  detail: string | null;
}

export interface StoredEnvironmentCredentialWithVerification
  extends StoredEnvironmentCredential {
  verification: CredentialVerificationResult;
}

/**
 * The one OAuth error code that is a statement about the customer's
 * credentials. Keycloak answers a bad username/password with
 * `invalid_grant`, and that is the only refusal we are entitled to store
 * against a taxpayer.
 */
const CREDENTIAL_REJECTION_ERROR_CODE = "invalid_grant";

/**
 * OAuth token-endpoint error codes (RFC 6749 5.2, which Hacienda's Keycloak
 * implements) that describe OUR request rather than their credentials: a
 * wrong `client_id`, a malformed body, a grant type the realm does not
 * accept, a `scope` field we should not have sent (see the 2025-06-21 notice
 * in `hacienda/auth-client.ts`).
 *
 * Status cannot separate these from a real rejection -- Keycloak answers both
 * a wrong `client_id` and a wrong password with 401 -- so the code is the
 * only discriminator available, and classifying on status alone would file
 * our own misconfiguration as the vendor's bad password.
 *
 * This set exists for the log line, not for the verdict: everything that is
 * not `invalid_grant` is already treated as indecisive, so a code missing
 * from this list is still handled safely.
 */
const OUR_REQUEST_ERROR_CODES = new Set([
  "invalid_client",
  "unauthorized_client",
  "invalid_request",
  "unsupported_grant_type",
  "invalid_scope",
]);

/**
 * Only ever log an error code we already know the name of.
 *
 * `haciendaErrorCode` is copied verbatim out of the IdP's response body and,
 * unlike `HaciendaAuthError.message`, never passes through `redactSecrets`.
 * The module guards against "a pathological IdP error response that echoes
 * back the request", so no IdP-controlled bytes reach a log line here: a code
 * outside the known vocabulary is recorded as `unrecognised`, which is
 * exactly as much as an operator can act on anyway.
 */
function loggableErrorCode(code: string | undefined): string {
  if (code === undefined) return "absent";
  if (code === CREDENTIAL_REJECTION_ERROR_CODE) return code;
  return OUR_REQUEST_ERROR_CODES.has(code) ? code : "unrecognised";
}

/**
 * Announce a token request Hacienda refused for a reason that is not the
 * customer's. The verdict is deliberately withheld from them, so this is the
 * only place the failure is visible at all -- an `invalid_client` that were
 * silent here would be silent everywhere, and a misconfiguration nobody can
 * see is one nobody fixes.
 *
 * Follows the `errorName`-only convention in `worker.ts` / `server.ts`: no
 * message, no response body, no username.
 */
function logUnjudgeableTokenFailure(
  error: HaciendaAuthError,
  context: { issuerId: string; environment: Environment },
): void {
  console.error(
    "Hacienda refused Timbre's own token request; credential verdict withheld",
    {
      issuerId: context.issuerId,
      environment: context.environment,
      errorName: error.name,
      haciendaErrorCode: loggableErrorCode(error.haciendaErrorCode),
      status: error.status ?? null,
    },
  );
}

/**
 * How much of the IdP's text a verdict may carry.
 *
 * `issuer_environment_credentials.verification_error` is an unbounded `text`
 * column, and the message it is fed contains the IdP's response body. A
 * misconfigured or interposed endpoint answering with a full HTML error page
 * would otherwise write that page into the row for every credential that hit
 * it, and serve it back on every read of the environment's state. 500
 * characters is far more than any OAuth error body needs -- Keycloak's are a
 * short code plus a sentence -- while capping what a hostile or broken
 * responder can make us store and re-serve.
 */
const MAX_VERIFICATION_DETAIL_LENGTH = 500;

/**
 * The redacted IdP text, truncated to {@link MAX_VERIFICATION_DETAIL_LENGTH}.
 * Applied where the verdict's detail is built, so both the stored column and
 * the value returned on the write's response are bounded by construction and
 * no later caller has to remember the cap.
 */
function verificationDetail(message: string): string {
  return message.length <= MAX_VERIFICATION_DETAIL_LENGTH
    ? message
    : `${message.slice(0, MAX_VERIFICATION_DETAIL_LENGTH)}...[truncated]`;
}

/**
 * Which of Hacienda's three answers a failed token request was.
 *
 * ## Only the error code can make it a rejection; status never can
 *
 * A stored `rejected` is a claim about the customer: the panel will tell them
 * Hacienda refused their username and password. We are only entitled to make
 * that claim when Hacienda actually made it, which is `invalid_grant` and
 * nothing else. Every other code the IdP returns describes our own request --
 * and since Keycloak answers a wrong `client_id` with the same 401 as a wrong
 * password, status alone cannot tell the two apart. Classifying on status
 * would send a vendor off to re-check credentials that were fine all along
 * while our misconfiguration stayed invisible.
 *
 * An unrecognised code is treated as indecisive too. Being silently unsure
 * costs a re-save; being confidently wrong about somebody's credentials costs
 * them a support call and their trust in the verdict.
 *
 * ## A failure carrying no code is not the IdP speaking
 *
 * Keycloak's token endpoint answers every failure with a JSON
 * `{"error": ...}` body, so a refusal we cannot read a code out of almost by
 * construction did not come from the IdP at all: it is an interposed WAF, CDN
 * or corporate proxy returning an HTML page, and it has judged nobody's
 * credentials. There is therefore no status fallback -- a code-less failure
 * is unreachable whatever its status. A `rejected` this preflight cannot
 * trace to Hacienda's own `invalid_grant` is a rejection Hacienda never
 * issued.
 *
 * ## What is worth waking an operator for
 *
 * A refusal is logged when the IdP named an error code, and when a code-less
 * failure carries a client-side (4xx) status -- the interposed-page case,
 * which is a misconfiguration on somebody's side that only this log reveals.
 * Everything else is weather and stays quiet: a transport failure carries no
 * status at all, and a code-less 5xx is the same event one hop further out --
 * Hacienda's IdP or its edge is down. Neither says anything about our
 * request, and logging them would fill the log with one line per save for the
 * duration of an outage, each one naming the wrong party.
 *
 * `HaciendaAuthError.message` is already built through `redactSecrets`
 * (`hacienda/auth-client.ts`), so the text stored or returned here cannot
 * become a second place the password lives.
 *
 * ## Anything that is not a `HaciendaAuthError` is rethrown
 *
 * Deliberately, and it surfaces as a 500 on a save whose storage already
 * succeeded. That is the correct trade: a bug in the preflight -- a
 * programming error, an unexpected throw from the client -- must fail loudly
 * rather than be laundered into a verdict about somebody's credentials. The
 * credential is stored either way; only the verdict is lost, and the caller
 * is told plainly that something went wrong instead of being handed a
 * fabricated answer.
 *
 * ## Exported because there must only ever be one of these
 *
 * The credential save is not the only place a token request fails: the fiscal
 * worker asks for one on every filing, and a refusal it meets there is fresh
 * evidence about the same stored credential (`invoices/processor.ts`). Both
 * write to the same two columns, so a second classifier that drew the line
 * anywhere else would let the two disagree about what a taxpayer is accused
 * of, depending only on which path happened to observe it first.
 */
export function classifyVerificationFailure(
  error: unknown,
  context: {
    issuerId: string;
    environment: Environment;
    /**
     * Whether this caller may emit the log line. Defaults to true, which is
     * what the credential save wants: it runs once per save. The fiscal
     * worker passes false while it is inside its own window, because an
     * `invalid_client` there lasts as long as the misconfiguration does and
     * would otherwise write one line per document for hours. The flag gates
     * the announcement only -- the verdict is decided identically either
     * way, so no caller can talk itself into a different answer by going
     * quiet.
     */
    logUnjudgeable?: boolean;
  },
): CredentialVerificationResult {
  if (!(error instanceof HaciendaAuthError)) {
    throw error;
  }

  if (error.haciendaErrorCode === CREDENTIAL_REJECTION_ERROR_CODE) {
    return { outcome: "rejected", detail: verificationDetail(error.message) };
  }

  // Every other refusal -- a code that is ours, a code we do not recognise,
  // and a failure carrying no code at all -- withholds the verdict. Only a
  // named code, or a code-less 4xx, is loud: a timeout, a refused connection
  // and a 502/503 are all ordinary weather, not a misconfiguration an
  // operator needs paging about.
  const status = error.status;
  if (
    (context.logUnjudgeable ?? true) &&
    (error.haciendaErrorCode !== undefined ||
      (status !== undefined && status < 500))
  ) {
    logUnjudgeableTokenFailure(error, context);
  }
  return { outcome: "unreachable", detail: verificationDetail(error.message) };
}

export function createIssuerService(dependencies: IssuerServiceDependencies) {
  const { repository, signatureProvider, keyProvider, authClient } =
    dependencies;

/**
 * Read one stored profile into its API result shape, degrading a container
 * that no longer parses (a placeholder seed row, a key rotation that was
 * never re-uploaded) to `certificateUnreadable` instead of failing: the
 * profile itself is still servable, only its certificate metadata is not.
 */
function readProfileResult(
  row: StoredIssuerProfile,
): Promise<IssuerProfileResult> {
  return (async () => {
    try {
      const [certificate, password] = await Promise.all([
        keyProvider.open(row.certificateP12),
        keyProvider.open(row.certificatePassword),
      ]);
      // `decryptCertificate` already returns the password as raw bytes, and the
      // provider now consumes bytes directly, so we pass the `Uint8Array`
      // straight through — no `TextDecoder` round-trip that would materialise an
      // unscrubbable JS `string`.
      const metadata = await signatureProvider.inspectPkcs12(certificate, password);

      return toIssuerProfileResult(row, metadata);
    } catch {
      return {
        id: row.id,
        identification: row.identification,
        tradeName: row.tradeName,
        taxRegime: row.taxRegime,
        taxRegimeUpdatedAt: row.taxRegimeUpdatedAt.toISOString(),
        active: row.active,
        certificateUnreadable: true,
      };
    }
  })();
}


  /**
   * The issuer an account-scoped operation acts on.
   *
   * With an explicit `issuerId`, that one -- scoped by account, so an id alone
   * is never enough to reach another tenant's profile.
   *
   * Without one, the account's single issuer. When the account holds SEVERAL,
   * this refuses rather than picking: the operations behind it upload signing
   * certificates and register numbering terminals, and guessing which taxpayer
   * an unqualified request meant is how a certificate ends up on the wrong
   * profile. A caller that has more than one issuer has to say which.
   */
  async function requireIssuer(
    accountId: string,
    issuerId?: string,
  ): Promise<StoredIssuerProfile> {
    if (issuerId !== undefined) {
      const issuer = await repository.findIssuerProfileForAccount(accountId, issuerId);
      if (!issuer) {
        throw new IssuerServiceError(
          "issuer_not_found",
          "No such issuer profile exists for this account",
        );
      }
      return issuer;
    }

    const issuers = await repository.listIssuerProfilesByAccountId(accountId);
    if (issuers.length === 0) {
      throw new IssuerServiceError(
        "issuer_not_found",
        "No issuer profile exists for this account",
      );
    }
    if (issuers.length > 1) {
      throw new IssuerServiceError(
        "issuer_id_required",
        `This account holds ${issuers.length} issuer profiles; name one with issuerId. ` +
          `Guessing which taxpayer you meant could put a signing certificate on the ` +
          `wrong profile.`,
      );
    }
    return issuers[0]!;
  }

  async function inspectAndValidateCertificate(
    certificate: Uint8Array,
    password: Uint8Array,
    identification: string,
  ): Promise<CertificateMetadata> {
    const metadata = await inspectCertificateSafely(
      signatureProvider,
      certificate,
      password,
    );
    assertCertificateIsCurrentlyValid(metadata);
    assertIdentificationMatches(metadata, identification);
    return metadata;
  }

  async function toIssuerProfileResult(
    row: StoredIssuerProfile,
    certificate: CertificateMetadata,
  ): Promise<IssuerProfileResult> {
    return {
      id: row.id,
      identification: row.identification,
      tradeName: row.tradeName,
      taxRegime: row.taxRegime,
      taxRegimeUpdatedAt: row.taxRegimeUpdatedAt.toISOString(),
      active: row.active,
      certificate: {
        ...certificate,
        expired: Date.now() > Date.parse(certificate.notAfter),
      },
    };
  }

  return {
    async onboardIssuerProfile(
      accountId: string,
      input: {
        identification: string;
        tradeName: string;
        taxRegime?: TaxRegime;
        certificate: Uint8Array;
        certificatePassword: string;
      },
    ): Promise<IssuerProfileResult> {
      // The allowance is the account's, set by whoever provisioned it. The
      // engine enforces the number and never learns why it is that number --
      // which is what keeps a hosted deployment's tier system entirely outside
      // it. Checked BEFORE any certificate crypto: an over-limit request should
      // be refused cheaply, not after a PKCS#12 has been parsed.
      const allowance = await repository.findAccountIssuerAllowance(accountId);
      if (allowance === null) {
        throw new IssuerServiceError(
          "issuer_not_found",
          "No account exists to own this issuer profile",
        );
      }
      // ACTIVE profiles only. A vendor whose client left deactivates that
      // taxpayer, and the slot it occupied has to come back -- otherwise the
      // cap ratchets upward for clients the vendor no longer serves, and the
      // only remedy is an operator raising the allowance. The row itself is
      // never deleted (fiscal records reference it), so "held" and "counted"
      // are deliberately different numbers.
      const existing = await repository.listIssuerProfilesByAccountId(accountId);
      const active = existing.filter((profile) => profile.active);
      if (active.length >= allowance) {
        throw new IssuerServiceError(
          "issuer_limit_reached",
          `This account already holds ${active.length} of ${allowance} permitted ` +
            `active issuer profiles`,
        );
      }

      // Validate/default before doing any certificate crypto: an unknown
      // regime should reject cleanly and cheaply rather than silently
      // mis-tax every future invoice for this issuer (see
      // `fiscal/v4.4/tax/types.ts`'s `TaxRegime`). The HTTP boundary already
      // guarantees a valid value via `onboardIssuerProfileSchema`, but this
      // is called directly in tests and could be called directly by future
      // non-HTTP callers, so the service re-validates rather than trusting
      // its caller.
      const taxRegime = taxRegimeSchema.parse(input.taxRegime ?? "normal");

      // The password arrives as a string at this HTTP boundary; encode it to
      // bytes once and reuse the same buffer for both encryption-at-rest and
      // certificate inspection (no double-encoding, and the byte buffer is what
      // the `SignatureProvider` boundary now consumes).
      const passwordBytes = new TextEncoder().encode(input.certificatePassword);

      // Seal the at-rest envelopes BEFORE validating: the hardened
      // `XadesSignatureProvider` treats the certificate and password buffers it
      // is handed as consumed and zeros them in a `finally`. Encrypting first
      // guarantees we capture the real plaintext into the envelopes; validation
      // (which may scrub those buffers) then runs, and nothing is persisted
      // unless it succeeds.
      const [certificateP12, certificatePassword] = await Promise.all([
        keyProvider.seal(input.certificate),
        keyProvider.seal(passwordBytes),
      ]);

      const metadata = await inspectAndValidateCertificate(
        input.certificate,
        passwordBytes,
        input.identification,
      );

      // The allowance is re-checked inside the INSERT. The read above is for a
      // cheap, legible refusal; this is what makes it true under concurrency,
      // since two onboardings can both see room before either writes.
      const row = await repository.insertIssuerProfileWithinAllowance({
        accountId,
        identification: canonicalIdentification(metadata, input.identification),
        tradeName: input.tradeName,
        taxRegime,
        certificateP12,
        certificatePassword,
        ...certificateColumnsFrom(metadata),
      });
      if (row === null) {
        throw new IssuerServiceError(
          "issuer_limit_reached",
          `This account is at its limit of ${allowance} issuer profile(s)`,
        );
      }

      return toIssuerProfileResult(row, metadata);
    },

    /**
     * Every issuer the account holds, for a caller that has to choose one.
     *
     * `GET /` deliberately refuses when an account holds several -- guessing
     * which taxpayer a certificate belongs to is the one mistake worth
     * refusing outright -- so a control plane needs a way to ASK which exist
     * before it can name one. That is this.
     *
     * `hasTerminal`, `hasCredentials` and `credentialStatus` are reported
     * rather than a `canIssue` verdict: registering a terminal is what
     * provisions numbering sequences and credentials are what let the
     * document be filed, and whether the three amount to "ready" is the
     * caller's rule to state, not the engine's. `credentialStatus` exists
     * because a stored credential is not the same as an accepted one -- the
     * fiscal worker records a rejection it meets while filing, and a listing
     * that reported only "a row exists" would put a green check over a
     * credential the engine itself has recorded as refused. Which of its
     * states blocks is stated on {@link IssuerSummary.credentialStatus};
     * only `rejected` does. Both facts are needed because a terminal
     * alone is necessary but not sufficient -- and because terminals are
     * shared across environments while credentials are not, a taxpayer set
     * up only in sandbox looks terminal-ready in production while every
     * document it attempted would fail at authentication. That is why
     * `environment` is a required argument here: there is no environment-
     * neutral answer to give.
     *
     * Every fact for every issuer comes from TWO batched lookups, not one
     * query per issuer: an account with fifty taxpayers renders this list on
     * every page load, and firing a hundred existence checks would defeat
     * the whole reason `listIssuerIdsWithTerminal` is a single query in the
     * first place.
     *
     * `maxIssuers` is the account's stored allowance, read on every call --
     * see `IssuerListing` for why it is answered here rather than left to a
     * caller's memory of provisioning. Only ACTIVE issuers count against it,
     * which is why every issuer -- deactivated ones included -- is reported
     * here with its `active` flag rather than filtered out: a listing that
     * hid them would not add up to the allowance printed beside it, and a
     * vendor could not find the taxpayer they need to reactivate.
     */
    async listIssuers(
      accountId: string,
      environment: Environment,
    ): Promise<IssuerListing> {
      const issuers = await repository.listIssuerProfilesByAccountId(accountId);
      // The account row is guaranteed to exist by the time a caller can ask:
      // an authenticated project's `account_id` is a NOT NULL foreign key. A
      // miss is therefore a data-integrity problem, not a 404, and is thrown
      // so the gateway's generic handler reports a 503 -- the same reasoning
      // `routes/issuers.ts`'s `requireAccountId` applies to the account it
      // resolves.
      const maxIssuers = await repository.findAccountIssuerAllowance(accountId);
      if (maxIssuers === null) {
        throw new Error("Account has no stored issuer allowance");
      }
      const issuerIds = issuers.map((issuer) => issuer.id);
      const [withTerminal, verdicts] = await Promise.all([
        repository.listIssuerIdsWithTerminal(issuerIds),
        repository.listCredentialVerdicts(issuerIds, environment),
      ]);
      const idsWithTerminal = new Set(withTerminal);
      const verdictByIssuer = new Map(
        verdicts.map((verdict) => [verdict.issuerId, verdict]),
      );
      // One clock for the whole page. Reading `Date.now()` per issuer could
      // put two taxpayers of the same account on opposite sides of the same
      // instant, which is a difference no caller could explain.
      const now = Date.now();
      return {
        issuers: issuers.map((issuer) => {
          const verdict = verdictByIssuer.get(issuer.id);
          return {
            id: issuer.id,
            identification: issuer.identification,
            tradeName: issuer.tradeName,
            taxRegime: issuer.taxRegime,
            // Reported, never filtered on: see `IssuerSummary.active`.
            active: issuer.active,
            hasTerminal: idsWithTerminal.has(issuer.id),
            hasCredentials: verdict !== undefined,
            credentialStatus: credentialStatusOf(verdict),
            certificate: certificateWindowOf(issuer, now),
          };
        }),
        maxIssuers,
      };
    },

    /**
     * The account's issuer, or the named one.
     *
     * Returns null when the account holds none. When it holds several and none
     * was named, this refuses like every other unqualified operation -- a
     * caller reading "the" certificate metadata of an account with fifty
     * taxpayers is asking a question with no answer.
     */
    async getIssuerProfile(
      accountId: string,
      issuerId?: string,
    ): Promise<IssuerProfileResult | null> {
      const issuers = await repository.listIssuerProfilesByAccountId(accountId);
      if (issuers.length === 0) return null;
      const row = await requireIssuer(accountId, issuerId);
      return readProfileResult(row);
    },

    /**
     * Deactivate a taxpayer, or bring one back.
     *
     * ## Why this exists
     *
     * A vendor's client leaves and their profile stays forever, consuming one
     * of `accounts.max_issuers`. Without this the only remedy is an operator
     * raising the allowance -- a cap that ratchets upward for clients the
     * vendor no longer serves.
     *
     * ## What it deliberately does NOT do
     *
     * It deletes nothing. Not the profile (filed documents reference it, and
     * a taxpayer is legally required to keep them), not its branches or
     * terminals, and above all not a `sequences` row. Consecutive numbering
     * is legally gapless, and `sequences` is keyed on `(issuer, environment,
     * branch, terminal, docType)`: because the row survives, a
     * deactivate-then-reactivate cycle keeps counting where it left off. A
     * deletion here would restart a taxpayer's numbering at 1 and produce a
     * fiscal defect rather than an inconvenience.
     *
     * ## Why `issuerId` is required rather than optional
     *
     * Every other account-scoped operation takes it optionally and lets
     * `requireIssuer` resolve a single-issuer account's one profile. This one
     * does not: it decides whether a taxpayer can file at all, and a guess
     * here silences the wrong company's invoicing. A caller has to say which.
     *
     * ## Reactivation is an onboarding, as far as the allowance goes
     *
     * A vendor at their cap who deactivated A to make room for B must not be
     * able to reactivate A and hold both, so this runs the same check
     * `onboardIssuerProfile` runs and can refuse with `issuer_limit_reached`.
     * The definitive check is inside the store's conditional update, under the
     * same account-row lock the conditional insert takes; the read below is
     * only for a cheap, legible refusal.
     */
    async setIssuerActive(
      accountId: string,
      issuerId: string,
      active: boolean,
    ): Promise<IssuerProfileResult> {
      const row = await repository.findIssuerProfileForAccount(
        accountId,
        issuerId,
      );
      if (!row) {
        throw new IssuerServiceError(
          "issuer_not_found",
          "No such issuer profile exists for this account",
        );
      }

      // Already in the asked-for state. Answered rather than written, so
      // re-asserting "active" on a taxpayer that already holds its slot can
      // never be refused for occupying it.
      if (row.active === active) {
        return readProfileResult(row);
      }

      if (!active) {
        const deactivated = await repository.deactivateIssuerProfile(
          accountId,
          issuerId,
        );
        if (!deactivated) {
          throw new IssuerServiceError(
            "issuer_not_found",
            "No such issuer profile exists for this account",
          );
        }
        return readProfileResult(deactivated);
      }

      // The account row is guaranteed to exist: the issuer above is joined to
      // it by a NOT NULL foreign key. A miss is a data-integrity problem, not
      // a 404, and is thrown so the gateway reports a 503 -- the same
      // reasoning `listIssuers` applies.
      const allowance = await repository.findAccountIssuerAllowance(accountId);
      if (allowance === null) {
        throw new Error("Account has no stored issuer allowance");
      }
      const held = await repository.listIssuerProfilesByAccountId(accountId);
      const activeCount = held.filter((profile) => profile.active).length;
      if (activeCount >= allowance) {
        throw new IssuerServiceError(
          "issuer_limit_reached",
          `This account already holds ${activeCount} of ${allowance} permitted ` +
            `active issuer profiles; deactivate one before reactivating this one`,
        );
      }

      const reactivated =
        await repository.activateIssuerProfileWithinAllowance(
          accountId,
          issuerId,
        );
      // The store's null is overloaded three ways -- no account, no issuer,
      // allowance refused -- and only the third is reachable here: both rows
      // were read above, inside this same request. So `issuer_limit_reached`
      // is a true statement about the account rather than a guess, and the
      // race it names (a concurrent onboarding taking the slot between that
      // read and this write) is exactly what the store's account-row lock
      // turns into this null. If the other two ever became reachable, this
      // would tell a vendor they are at a limit they are not at, which is the
      // reason the missing-allowance case a few lines up throws instead.
      if (reactivated === null) {
        throw new IssuerServiceError(
          "issuer_limit_reached",
          `This account is at its limit of ${allowance} active issuer profile(s)`,
        );
      }
      return readProfileResult(reactivated);
    },

    async updateTaxRegime(
      accountId: string,
      input: { taxRegime: TaxRegime },
      issuerId?: string,
    ): Promise<IssuerProfileResult> {
      const row = await requireIssuer(accountId, issuerId);

      const updated = await repository.updateIssuerTaxRegime(
        row.id,
        input.taxRegime,
      );
      if (!updated) {
        throw new IssuerServiceError(
          "issuer_not_found",
          "No issuer profile exists for this account",
        );
      }

      // Serve the same shape as GET, including the certificate block when the
      // stored container parses. A no-op change still stamps a new time --
      // recording that someone re-asserted the regime IS the record.
      return readProfileResult(updated);
    },

    async uploadCertificate(
      accountId: string,
      input: { certificate: Uint8Array; certificatePassword: string },
      issuerId?: string,
    ): Promise<IssuerProfileResult> {
      const row = await requireIssuer(accountId, issuerId);

      // See `onboardIssuerProfile` for why we encode once and seal the at-rest
      // envelopes before validating (the provider may zero the input buffers).
      const passwordBytes = new TextEncoder().encode(input.certificatePassword);

      const [certificateP12, certificatePassword] = await Promise.all([
        keyProvider.seal(input.certificate),
        keyProvider.seal(passwordBytes),
      ]);

      const metadata = await inspectAndValidateCertificate(
        input.certificate,
        passwordBytes,
        row.identification,
      );

      await repository.updateIssuerCertificate(row.id, {
        certificateP12,
        certificatePassword,
        ...certificateColumnsFrom(metadata),
      });

      return toIssuerProfileResult(row, metadata);
    },

    async addActivity(
      accountId: string,
      input: { code: string; name: string; isDefault: boolean },
      issuerId?: string,
    ): Promise<StoredActivity> {
      const issuer = await requireIssuer(accountId, issuerId);

      const duplicate = await repository.findActivityByCode(
        issuer.id,
        input.code,
      );
      if (duplicate) {
        throw new IssuerServiceError(
          "duplicate_activity_code",
          `Activity code ${input.code} is already registered for this issuer`,
        );
      }

      return insertUniqueOrThrow(
        () => repository.insertActivity(issuer.id, input),
        "duplicate_activity_code",
        `Activity code ${input.code} is already registered for this issuer`,
      );
    },

    async listActivities(accountId: string,
      issuerId?: string,
    ): Promise<StoredActivity[]> {
      const issuer = await requireIssuer(accountId, issuerId);
      return repository.listActivities(issuer.id);
    },

    /**
     * Stores the credentials, then asks Hacienda whether they work.
     *
     * ## The save never waits on Hacienda's verdict
     *
     * The upsert happens first and is never rolled back by a rejection.
     * Coupling storage to the IdP's uptime would turn an outage into a
     * refusal that looks definitive to the person typing.
     *
     * That promise only holds if the wait is bounded, so the token request
     * runs under the auth client's deadline
     * (`config.haciendaAuthTimeoutMs`, 5 s by default). A hung IdP would
     * otherwise hold this request -- and the browser behind it -- open
     * indefinitely. `invalidate` above has just emptied the cache, so there
     * is no refresh attempt to fall back from: the wait here is one
     * deadline, not two.
     *
     * ## Why the cache is invalidated before the token is asked for
     *
     * `getAccessToken` answers from a cache keyed on
     * `(environment, username)` and does not contact Hacienda while the
     * cached token is fresh. The username usually does not change when a
     * password does, so a naive preflight would hand back "accepted" on the
     * strength of a token minted before the password moved -- reporting a
     * fact it never observed, which is the one thing this feature exists to
     * prevent. `invalidate` forces a real token request.
     *
     * ## Only a definitive answer is recorded
     *
     * Accepted and rejected are things Hacienda said. Unreachable is a fact
     * about the attempt, not the credentials: nothing was learned, so
     * nothing is written. It is reported on this response, where it is
     * correctly ephemeral. A rejection is only ever Hacienda's own
     * `invalid_grant` -- our misconfiguration is never filed against the
     * taxpayer, see `classifyVerificationFailure`.
     *
     * The upsert above has already cleared any earlier verdict (see
     * `db/issuers-store.ts`), so an unreachable attempt leaves the row at
     * "never checked" rather than at a green "accepted" describing the
     * password that was just replaced.
     */
    async setEnvironmentCredential(
      accountId: string,
      input: {
        environment: Environment;
        haciendaUsername: string;
        haciendaPassword: string;
      },
      issuerId?: string,
    ): Promise<StoredEnvironmentCredentialWithVerification> {
      const issuer = await requireIssuer(accountId, issuerId);

      const haciendaPassword = await keyProvider.seal(
        new TextEncoder().encode(input.haciendaPassword),
      );

      const credential = await repository.upsertEnvironmentCredential(
        issuer.id,
        {
          environment: input.environment,
          haciendaUsername: input.haciendaUsername,
          haciendaPassword,
        },
      );

      authClient.invalidate(input.environment, input.haciendaUsername);

      let verification: CredentialVerificationResult;
      try {
        await authClient.getAccessToken(input.environment, {
          username: input.haciendaUsername,
          password: input.haciendaPassword,
        });
        verification = { outcome: "accepted", detail: null };
      } catch (error) {
        verification = classifyVerificationFailure(error, {
          issuerId: issuer.id,
          environment: input.environment,
        });
      }

      if (verification.outcome !== "unreachable") {
        await repository.recordCredentialVerification(
          issuer.id,
          input.environment,
          {
            verifiedAt: new Date(),
            error:
              verification.outcome === "rejected" ? verification.detail : null,
          },
        );
      }

      return { ...credential, verification };
    },

    /**
     * Whether this environment has Hacienda credentials configured, and the
     * username only -- never the password. See `environmentCredentialStateSchema`
     * for why: the password is sealed at rest and no screen needs it opened.
     */
    async getEnvironmentCredentialState(
      accountId: string,
      environment: Environment,
      issuerId?: string,
    ): Promise<EnvironmentCredentialState> {
      const issuer = await requireIssuer(accountId, issuerId);

      const credential = await repository.findEnvironmentCredentialState(
        issuer.id,
        environment,
      );
      if (!credential) {
        return { configured: false, haciendaUsername: null, verification: null };
      }

      return {
        configured: true,
        haciendaUsername: credential.haciendaUsername,
        verification:
          credential.verifiedAt === null
            ? null
            : {
                outcome:
                  credential.verificationError === null
                    ? "accepted"
                    : "rejected",
                verifiedAt: credential.verifiedAt.toISOString(),
                detail: credential.verificationError,
              },
      };
    },

    async createBranch(
      accountId: string,
      input: { code: string; name: string },
      issuerId?: string,
    ): Promise<StoredBranch> {
      const issuer = await requireIssuer(accountId, issuerId);

      const duplicate = await repository.findBranchByCode(
        issuer.id,
        input.code,
      );
      if (duplicate) {
        throw new IssuerServiceError(
          "duplicate_branch_code",
          `Branch code ${input.code} is already registered for this issuer`,
        );
      }

      return insertUniqueOrThrow(
        () => repository.insertBranch(issuer.id, input),
        "duplicate_branch_code",
        `Branch code ${input.code} is already registered for this issuer`,
      );
    },

    async listBranches(
      accountId: string,
      issuerId?: string,
    ): Promise<StoredBranch[]> {
      const issuer = await requireIssuer(accountId, issuerId);
      return repository.listBranches(issuer.id);
    },

    async createTerminal(
      accountId: string,
      branchId: string,
      input: { code: string; name: string },
      issuerId?: string,
    ): Promise<StoredTerminal> {
      const issuer = await requireIssuer(accountId, issuerId);

      const branch = await repository.findBranchById(issuer.id, branchId);
      if (!branch) {
        throw new IssuerServiceError(
          "branch_not_found",
          "Branch does not exist for this issuer",
        );
      }
      const branchCode = branch.code;

      const duplicate = await repository.findTerminalByCode(
        branch.id,
        input.code,
      );
      if (duplicate) {
        throw new IssuerServiceError(
          "duplicate_terminal_code",
          `Terminal code ${input.code} is already registered for this branch`,
        );
      }

      const terminal = await insertUniqueOrThrow(
        () => repository.insertTerminal(branch.id, input),
        "duplicate_terminal_code",
        `Terminal code ${input.code} is already registered for this branch`,
      );

      // A terminal that cannot be issued from is useless, and nothing else in
      // the API creates numbering sequences — without this, the first finalize
      // fails with `sequence_not_found` and the operator has to write SQL.
      // Provisioned for every environment and document type, because a sequence
      // is just a counter starting at 1: creating them eagerly costs nothing,
      // while leaving them missing costs a failed invoice at the worst moment.
      await repository.ensureSequences({
        issuerId: issuer.id,
        branchCode,
        terminalCode: input.code,
      });

      return terminal;
    },

    async listTerminals(
      accountId: string,
      branchId: string,
      issuerId?: string,
    ): Promise<StoredTerminal[]> {
      const issuer = await requireIssuer(accountId, issuerId);

      const branch = await repository.findBranchById(issuer.id, branchId);
      if (!branch) {
        throw new IssuerServiceError(
          "branch_not_found",
          "Branch does not exist for this issuer",
        );
      }

      return repository.listTerminals(branch.id);
    },

    /**
     * An issuer that has never configured branding gets the all-null default
     * rather than a 404 -- mirrors `getEnvironmentCredentialState`: absence is
     * a state to report, not an error, since every issuer starts here.
     */
    async getBranding(
      accountId: string,
      issuerId?: string,
    ): Promise<BrandingState> {
      const issuer = await requireIssuer(accountId, issuerId);
      const stored = await repository.getBranding(issuer.id);
      return (
        stored ?? {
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
          // The column defaults, reported as what an issuer with no row
          // gets: no code column, and no QR while Transitorio III holds.
          showLineCodes: false,
          qrEnabled: false,
          updatedAt: null,
        }
      );
    },

    async putBranding(
      accountId: string,
      input: BrandingUpsert,
      issuerId?: string,
    ): Promise<BrandingState> {
      const issuer = await requireIssuer(accountId, issuerId);
      return repository.upsertBranding(issuer.id, input);
    },
  };
}

export type IssuerService = ReturnType<typeof createIssuerService>;
