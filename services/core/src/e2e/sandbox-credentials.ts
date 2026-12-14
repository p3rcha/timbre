/**
 * Resolving real Hacienda **sandbox** credentials for the acceptance
 * gate.
 *
 * Secrets are read from mounted file paths rather than from environment
 * variables holding the values themselves: a path can be `docker compose`
 * secret-mounted, it does not appear in `docker inspect`, and it keeps the
 * certificate PIN and IdP password out of the process environment where a crash
 * dump or a child process would pick them up.
 *
 * Nothing in this module ever returns, logs, or embeds a secret's CONTENT — a
 * missing-credential report names variables and paths only. The values it does
 * load are handed straight to the harness and never leave it.
 */

/**
 * Explicit opt-in for the live gate. Mounted credentials alone are NOT enough:
 * a developer who leaves them mounted must still be able to run `bun test`
 * without submitting a real document to Hacienda. `bun run test:sandbox` sets
 * this inline, so the opt-in lives in the invocation rather than in a `.env`
 * file where it would silently persist.
 */
export const SANDBOX_ACCEPTANCE_FLAG = "TIMBRE_SANDBOX_ACCEPTANCE";

export const SANDBOX_CERTIFICATE_PATH = "TIMBRE_SANDBOX_CERTIFICATE_PATH";
export const SANDBOX_CERTIFICATE_PIN_PATH =
  "TIMBRE_SANDBOX_CERTIFICATE_PIN_PATH";
export const SANDBOX_USERNAME_PATH = "TIMBRE_SANDBOX_USERNAME_PATH";
export const SANDBOX_PASSWORD_PATH = "TIMBRE_SANDBOX_PASSWORD_PATH";
export const SANDBOX_ISSUER_IDENTIFICATION =
  "TIMBRE_SANDBOX_ISSUER_IDENTIFICATION";
export const SANDBOX_ISSUER_IDENTIFICATION_TYPE =
  "TIMBRE_SANDBOX_ISSUER_IDENTIFICATION_TYPE";
export const SANDBOX_ISSUER_NAME = "TIMBRE_SANDBOX_ISSUER_NAME";
export const SANDBOX_ACTIVITY_CODE = "TIMBRE_SANDBOX_ACTIVITY_CODE";
export const SANDBOX_RECEIVER_IDENTIFICATION =
  "TIMBRE_SANDBOX_RECEIVER_IDENTIFICATION";
export const SANDBOX_RECEIVER_IDENTIFICATION_TYPE =
  "TIMBRE_SANDBOX_RECEIVER_IDENTIFICATION_TYPE";
export const SANDBOX_EMAIL = "TIMBRE_SANDBOX_EMAIL";
export const SANDBOX_ISSUER_PROVINCE = "TIMBRE_SANDBOX_ISSUER_PROVINCE";
export const SANDBOX_ISSUER_CANTON = "TIMBRE_SANDBOX_ISSUER_CANTON";
export const SANDBOX_ISSUER_DISTRICT = "TIMBRE_SANDBOX_ISSUER_DISTRICT";
export const SANDBOX_ISSUER_BARRIO = "TIMBRE_SANDBOX_ISSUER_BARRIO";
export const SANDBOX_ISSUER_OTRAS_SENAS = "TIMBRE_SANDBOX_ISSUER_OTRAS_SENAS";

/** Every variable that must be present for the acceptance gate to run. */
export const REQUIRED_SANDBOX_VARIABLES = [
  SANDBOX_CERTIFICATE_PATH,
  SANDBOX_CERTIFICATE_PIN_PATH,
  SANDBOX_USERNAME_PATH,
  SANDBOX_PASSWORD_PATH,
  SANDBOX_ISSUER_IDENTIFICATION,
  SANDBOX_ACTIVITY_CODE,
] as const;

/** The four whose value is a path to a mounted secret file. */
const SECRET_PATH_VARIABLES = [
  SANDBOX_CERTIFICATE_PATH,
  SANDBOX_CERTIFICATE_PIN_PATH,
  SANDBOX_USERNAME_PATH,
  SANDBOX_PASSWORD_PATH,
] as const;

export {
  documentIdentification,
  documentIdentificationForType,
} from "../lib/identification";

export interface SandboxCredentials {
  /** Raw PKCS#12 bytes of the issuer's real sandbox certificate. */
  certificate: Uint8Array;
  /** Certificate PIN. Held only for the duration of onboarding. */
  certificatePin: string;
  /** Hacienda IdP username (the issuer's identification, per Hacienda's rules). */
  haciendaUsername: string;
  haciendaPassword: string;
  issuerIdentification: string;
  issuerIdentificationType: string;
  issuerName: string;
  issuerProvince: string;
  issuerCanton: string;
  issuerDistrict: string;
  issuerBarrio: string | undefined;
  issuerOtrasSenas: string;
  activityCode: string;
  receiverIdentification: string;
  receiverIdentificationType: string;
  email: string;
}

export type SandboxCredentialResolution =
  | { available: true; credentials: SandboxCredentials }
  /** `missing` names variables and unreadable paths — never any secret value. */
  | { available: false; missing: string[] };

export interface SandboxFileReader {
  exists(path: string): Promise<boolean>;
  readBytes(path: string): Promise<Uint8Array>;
  readText(path: string): Promise<string>;
}

/** Bun-backed reader; injected in tests so credential logic is testable without secrets. */
export const bunFileReader: SandboxFileReader = {
  async exists(path) {
    return Bun.file(path).exists();
  },
  async readBytes(path) {
    return new Uint8Array(await Bun.file(path).arrayBuffer());
  },
  async readText(path) {
    return (await Bun.file(path).text()).trim();
  },
};

/**
 * Resolve the credentials, or report precisely what is absent so an operator can
 * fix it. An unset variable and a path that does not exist are reported
 * differently, because they are different mistakes.
 */
export async function resolveSandboxCredentials(
  environment: Record<string, string | undefined>,
  reader: SandboxFileReader = bunFileReader,
): Promise<SandboxCredentialResolution> {
  const missing: string[] = [];

  for (const variable of REQUIRED_SANDBOX_VARIABLES) {
    const value = environment[variable];
    if (value === undefined || value.trim().length === 0) {
      missing.push(`${variable} is not set`);
    }
  }
  if (missing.length > 0) {
    return { available: false, missing };
  }

  for (const variable of SECRET_PATH_VARIABLES) {
    const path = environment[variable] as string;
    if (!(await reader.exists(path))) {
      // The path is operator-supplied configuration, not a secret; its CONTENT
      // is the secret and is never touched here.
      missing.push(`${variable} points at a missing file: ${path}`);
    }
  }
  if (missing.length > 0) {
    return { available: false, missing };
  }

  const issuerIdentification = (
    environment[SANDBOX_ISSUER_IDENTIFICATION] as string
  ).trim();

  return {
    available: true,
    credentials: {
      certificate: await reader.readBytes(
        environment[SANDBOX_CERTIFICATE_PATH] as string,
      ),
      certificatePin: await reader.readText(
        environment[SANDBOX_CERTIFICATE_PIN_PATH] as string,
      ),
      haciendaUsername: await reader.readText(
        environment[SANDBOX_USERNAME_PATH] as string,
      ),
      haciendaPassword: await reader.readText(
        environment[SANDBOX_PASSWORD_PATH] as string,
      ),
      issuerIdentification,
      issuerIdentificationType:
        environment[SANDBOX_ISSUER_IDENTIFICATION_TYPE]?.trim() || "02",
      issuerName:
        environment[SANDBOX_ISSUER_NAME]?.trim() ||
        "Timbre Sandbox Acceptance",
      // Hacienda cross-checks the emisor's provincia/cantón/distrito against
      // the taxpayer's DGT registration (rejection -37), so the gate must
      // carry the operator's REAL registered location, not fixture defaults.
      issuerProvince: environment[SANDBOX_ISSUER_PROVINCE]?.trim() || "1",
      issuerCanton: environment[SANDBOX_ISSUER_CANTON]?.trim() || "01",
      issuerDistrict: environment[SANDBOX_ISSUER_DISTRICT]?.trim() || "01",
      issuerBarrio: environment[SANDBOX_ISSUER_BARRIO]?.trim() || undefined,
      issuerOtrasSenas:
        environment[SANDBOX_ISSUER_OTRAS_SENAS]?.trim() ||
        "Avenida central, edificio 10, piso 3",
      activityCode: (environment[SANDBOX_ACTIVITY_CODE] as string).trim(),
      // Self-invoicing keeps the gate independent of a second real taxpayer.
      receiverIdentification:
        environment[SANDBOX_RECEIVER_IDENTIFICATION]?.trim() ||
        issuerIdentification,
      receiverIdentificationType:
        environment[SANDBOX_RECEIVER_IDENTIFICATION_TYPE]?.trim() ||
        environment[SANDBOX_ISSUER_IDENTIFICATION_TYPE]?.trim() ||
        "02",
      email:
        environment[SANDBOX_EMAIL]?.trim() || "acceptance@example.invalid",
    },
  };
}

/** Human-readable skip reason. Contains variable names and paths only. */
export function describeMissingCredentials(missing: string[]): string {
  return [
    "Skipping the Hacienda sandbox acceptance gate: no sandbox credentials are mounted.",
    ...missing.map((entry) => `  - ${entry}`),
    "  See docs/compuerta-sandbox.md for the required mounts.",
  ].join("\n");
}

/**
 * Strictly `true` (case-insensitive). Anything else — unset, empty, `1`, `yes` —
 * leaves the live gate off, because a value that merely looks affirmative is not
 * evidence that someone meant to file a document with the tax authority.
 */
export function isSandboxAcceptanceEnabled(
  environment: Record<string, string | undefined>,
): boolean {
  return environment[SANDBOX_ACCEPTANCE_FLAG]?.trim().toLowerCase() === "true";
}

export type SandboxGate =
  | { enabled: true; credentials: SandboxCredentials }
  /** `reason` is safe to print: it names variables and paths, never values. */
  | { enabled: false; reason: string };

/**
 * The complete decision for running against Hacienda's real sandbox: the
 * explicit flag AND every credential. Both must hold, and the flag is checked
 * first so an unflagged run never even reads the secret files.
 */
export async function resolveSandboxGate(
  environment: Record<string, string | undefined>,
  reader: SandboxFileReader = bunFileReader,
): Promise<SandboxGate> {
  if (!isSandboxAcceptanceEnabled(environment)) {
    return {
      enabled: false,
      reason: [
        "Skipping the Hacienda sandbox acceptance gate: it was not explicitly requested.",
        `  Run 'bun run test:sandbox' or 'bun run sandbox:smoke' — both set ${SANDBOX_ACCEPTANCE_FLAG}=true — to submit a real document.`,
      ].join("\n"),
    };
  }

  const resolution = await resolveSandboxCredentials(environment, reader);
  if (!resolution.available) {
    return {
      enabled: false,
      reason: describeMissingCredentials(resolution.missing),
    };
  }
  return { enabled: true, credentials: resolution.credentials };
}
