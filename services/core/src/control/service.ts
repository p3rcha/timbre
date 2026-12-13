import { hashApiKey } from "../middleware/auth";

/**
 * Provisioning: accounts, projects, and the API keys that issue documents.
 *
 * This is the engine's half of the split described in
 * `docs/architecture/tenancy.md`. It creates **tenants**, and nothing else — no
 * users, no sessions, no plans. A deployment's own control plane owns those and
 * calls this to give a customer somewhere to invoice from.
 *
 * ## What it is careful about
 *
 * An API key here is the credential that files fiscal documents as a taxpayer.
 * So the secret is generated from the CSPRNG, returned **exactly once**, and
 * only its SHA-256 is stored: a key recoverable from the database is a key that
 * an operator, a backup or a dump can use to file documents as somebody else.
 *
 * Nothing here is created half-attached. A project under a missing account
 * would authenticate keys into nothing, and every scoping query in the codebase
 * joins through the account — so the reference is checked rather than trusted.
 */

export type ControlPlaneErrorCode =
  | "invalid_input"
  | "account_not_found"
  | "project_not_found"
  | "api_key_not_found";

export class ControlPlaneError extends Error {
  readonly code: ControlPlaneErrorCode;

  constructor(code: ControlPlaneErrorCode, message: string) {
    super(message);
    this.name = "ControlPlaneError";
    this.code = code;
  }
}

export type Environment = "sandbox" | "production";

export interface AccountRecord {
  id: string;
  name: string;
  /** How many issuer profiles this account may hold. */
  maxIssuers: number;
  /**
   * How many real documents this account may file per calendar month, or
   * `null` for no ceiling. The engine enforces the number and, as with
   * `maxIssuers`, never learns why it is that number.
   */
  monthlyDocumentLimit: number | null;
  /**
   * Whether documents accepted from now on are owed a printable
   * representation. A capability the control plane projects from a plan;
   * the engine never learns which plan.
   */
  representationEnabled: boolean;
  createdAt: Date;
}

export interface ProjectRecord {
  id: string;
  accountId: string;
  name: string;
  environment: Environment;
  webhookUrl: string;
  rateLimit: number;
}

export interface ApiKeyRecord {
  id: string;
  projectId: string;
  createdAt: Date;
  revokedAt: Date | null;
  /** Accurate to the recording interval; see `middleware/api-key-usage.ts`. */
  lastUsedAt: Date | null;
}

export interface ControlPlaneRepository {
  insertAccount(input: { name: string; maxIssuers: number }): Promise<AccountRecord>;
  /** Null when no such account exists. */
  updateAccountAllowance(id: string, maxIssuers: number): Promise<AccountRecord | null>;
  updateAccountDocumentAllowance(
    id: string,
    monthlyDocumentLimit: number | null,
  ): Promise<AccountRecord | null>;
  updateAccountFeatures(
    id: string,
    features: { representationEnabled: boolean },
  ): Promise<AccountRecord | null>;
  findAccount(id: string): Promise<AccountRecord | null>;
  listAccounts(): Promise<AccountRecord[]>;
  insertProject(input: {
    accountId: string;
    name: string;
    environment: Environment;
    webhookUrl: string;
    rateLimit: number;
  }): Promise<ProjectRecord>;
  findProject(id: string): Promise<ProjectRecord | null>;
  listProjects(accountId: string): Promise<ProjectRecord[]>;
  insertApiKey(input: { projectId: string; keyHash: string }): Promise<ApiKeyRecord>;
  listApiKeys(projectId: string): Promise<ApiKeyRecord[]>;
  /** Returns null when no such key exists; never moves an existing revocation. */
  revokeApiKey(id: string, at: Date): Promise<ApiKeyRecord | null>;
}

export interface ControlPlaneDependencies {
  repository: ControlPlaneRepository;
  /** Injectable clock, for deterministic tests. */
  now?: () => Date;
  /** Injectable secret source, for deterministic tests. Must be a CSPRNG. */
  generateSecret?: (environment: Environment) => string;
}

/**
 * A recognisable prefix so a leaked key is greppable and can be matched by
 * secret-scanning tooling. The entropy is in what follows it.
 */
const KEY_PREFIX = "timbre_sk_";
const KEY_BYTES = 32;

/**
 * The environment is in the prefix because a sandbox key pasted into a
 * production configuration authenticates perfectly -- against the wrong
 * project. The documents go to Hacienda's test environment while the
 * business believes it is invoicing. The prefix makes that visible before
 * the paste.
 */
function defaultSecret(environment: Environment): string {
  const bytes = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
  // base64url: no padding, no characters that need escaping in a header.
  const base64 = Buffer.from(bytes).toString("base64url");
  return `${KEY_PREFIX}${environment}_${base64}`;
}

/**
 * Zero is a legitimate ceiling and `null` is a legitimate absence, so the
 * only thing refused here is a number that could not describe a month's
 * filing: a negative, or a fraction.
 *
 * Zero is worth allowing on purpose. It is how a deployment suspends an
 * account that is abusing the free tier without deleting anything it owns --
 * the taxpayers, certificates and history all stay, and one number restores
 * it.
 */
function assertDocumentAllowance(limit: number | null): void {
  if (limit === null) return;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new ControlPlaneError(
      "invalid_input",
      "monthlyDocumentLimit must be a non-negative integer, or null for no ceiling",
    );
  }
}

function assertAllowance(maxIssuers: number): void {
  if (!Number.isInteger(maxIssuers) || maxIssuers < 1) {
    throw new ControlPlaneError(
      "invalid_input",
      "maxIssuers must be a positive integer; zero would leave the account unable to " +
        "onboard the taxpayer it exists for",
    );
  }
}

function requireText(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new ControlPlaneError("invalid_input", `${field} must not be blank`);
  }
  return trimmed;
}

export function createControlPlaneService(dependencies: ControlPlaneDependencies) {
  const { repository } = dependencies;
  const now = dependencies.now ?? (() => new Date());
  const generateSecret = dependencies.generateSecret ?? defaultSecret;

  return {
    async createAccount(input: {
      name: string;
      maxIssuers?: number;
    }): Promise<AccountRecord> {
      // Defaults to 1 so an account provisioned without a thought behaves like
      // a self-hosted one: a single taxpayer, exactly as the old schema forced.
      const maxIssuers = input.maxIssuers ?? 1;
      assertAllowance(maxIssuers);
      return repository.insertAccount({
        name: requireText(input.name, "name"),
        maxIssuers,
      });
    },

    /**
     * Moves an account's allowance -- a plan upgrade, or a downgrade.
     *
     * A downgrade below what the account already holds is permitted and does
     * NOT remove anything: deleting a taxpayer's issuer profile to fit a
     * billing change would destroy a signing certificate over an invoice. The
     * account simply cannot add more until it is back under the number.
     */
    async setAccountAllowance(input: {
      id: string;
      maxIssuers: number;
    }): Promise<AccountRecord> {
      assertAllowance(input.maxIssuers);
      const updated = await repository.updateAccountAllowance(input.id, input.maxIssuers);
      if (updated === null) {
        throw new ControlPlaneError(
          "account_not_found",
          `No account ${JSON.stringify(input.id)} exists`,
        );
      }
      return updated;
    },

    /**
     * Sets or clears the account's monthly document ceiling.
     *
     * A SIBLING of `setAccountAllowance`, deliberately not folded into it.
     * `maxIssuers` is a structural allowance that must be at least one -- an
     * account admitting no taxpayers could do nothing at all -- while this is
     * a usage ceiling whose absence is meaningful and common: `null` is "no
     * ceiling", which is what every account holds until a deployment decides
     * otherwise.
     *
     * Lowering it below what the month has already filed removes nothing and
     * unfiles nothing. Documents are fiscal facts; the account simply cannot
     * file more until the month turns or the number moves.
     */
    async setAccountDocumentAllowance(input: {
      id: string;
      monthlyDocumentLimit: number | null;
    }): Promise<AccountRecord> {
      assertDocumentAllowance(input.monthlyDocumentLimit);
      const updated = await repository.updateAccountDocumentAllowance(
        input.id,
        input.monthlyDocumentLimit,
      );
      if (updated === null) {
        throw new ControlPlaneError(
          "account_not_found",
          `No account ${JSON.stringify(input.id)} exists`,
        );
      }
      return updated;
    },

    /**
     * Switches the account's optional capabilities -- today only whether
     * accepted documents get a PDF representation.
     *
     * Applies forward only. A document already accepted keeps whatever its
     * render row recorded at acceptance: turning PDFs off does not delete a
     * representation already written (it is write-once, like the signed
     * XML), and turning them on does not render documents accepted while it
     * was off.
     */
    async setAccountFeatures(input: {
      id: string;
      representationEnabled: boolean;
    }): Promise<AccountRecord> {
      const updated = await repository.updateAccountFeatures(input.id, {
        representationEnabled: input.representationEnabled,
      });
      if (updated === null) {
        throw new ControlPlaneError(
          "account_not_found",
          `No account ${JSON.stringify(input.id)} exists`,
        );
      }
      return updated;
    },

    async listAccounts(): Promise<AccountRecord[]> {
      return repository.listAccounts();
    },

    async createProject(input: {
      accountId: string;
      name: string;
      environment: Environment;
      webhookUrl: string;
      rateLimit: number;
    }): Promise<ProjectRecord> {
      const name = requireText(input.name, "name");
      const webhookUrl = requireText(input.webhookUrl, "webhookUrl");

      // Invoice status carries a clave and a taxpayer identification. Delivering
      // that over plaintext http is a leak the engine should not accept on a
      // caller's behalf. http is allowed for loopback only, matching the
      // predicate `webhooks/service.ts` (assertDeliveryUrl) already uses, so a
      // developer can point an endpoint at a local listener.
      let parsed: URL;
      try {
        parsed = new URL(webhookUrl);
      } catch {
        throw new ControlPlaneError("invalid_input", "webhookUrl must be a URL");
      }
      const loopback =
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]" ||
        // Docker Desktop's alias for the host machine -- see the matching
        // note in `webhooks/service.ts`'s `LOOPBACK_HOSTS`.
        parsed.hostname === "host.docker.internal";

      if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
        throw new ControlPlaneError(
          "invalid_input",
          "webhookUrl must be https: invoice notifications carry a clave and a " +
            "taxpayer identification (http is allowed only for loopback)",
        );
      }

      if (!Number.isInteger(input.rateLimit) || input.rateLimit < 1) {
        throw new ControlPlaneError(
          "invalid_input",
          "rateLimit must be a positive integer; zero would wedge the project shut",
        );
      }

      // Checked, not trusted: a project with no tenant would authenticate keys
      // into nothing.
      const account = await repository.findAccount(input.accountId);
      if (account === null) {
        throw new ControlPlaneError(
          "account_not_found",
          `No account ${JSON.stringify(input.accountId)} exists to own this project`,
        );
      }

      return repository.insertProject({
        accountId: account.id,
        name,
        environment: input.environment,
        webhookUrl,
        rateLimit: input.rateLimit,
      });
    },

    async listProjects(accountId: string): Promise<ProjectRecord[]> {
      const account = await repository.findAccount(accountId);
      if (account === null) {
        throw new ControlPlaneError(
          "account_not_found",
          `No account ${JSON.stringify(accountId)} exists`,
        );
      }
      return repository.listProjects(account.id);
    },

    /**
     * Mints a key. The returned `secret` is the ONLY time it exists outside the
     * caller's memory — the store keeps a SHA-256 and nothing else.
     */
    async createApiKey(input: {
      projectId: string;
    }): Promise<ApiKeyRecord & { secret: string }> {
      const project = await repository.findProject(input.projectId);
      if (project === null) {
        throw new ControlPlaneError(
          "project_not_found",
          `No project ${JSON.stringify(input.projectId)} exists to hold this key`,
        );
      }

      const secret = generateSecret(project.environment);
      const record = await repository.insertApiKey({
        projectId: project.id,
        keyHash: await hashApiKey(secret),
      });

      return { ...record, secret };
    },

    /** Every key the project ever held, revoked ones included, oldest first. */
    async listApiKeys(input: { projectId: string }): Promise<ApiKeyRecord[]> {
      const project = await repository.findProject(input.projectId);
      if (project === null) {
        throw new ControlPlaneError(
          "project_not_found",
          `No project ${JSON.stringify(input.projectId)} exists`,
        );
      }
      return repository.listApiKeys(project.id);
    },

    async revokeApiKey(input: { id: string }): Promise<ApiKeyRecord> {
      // The repository keeps the FIRST revocation time on a repeated call: the
      // moment a credential stopped being valid is an audit fact, and moving it
      // forward would quietly rewrite it.
      const record = await repository.revokeApiKey(input.id, now());
      if (record === null) {
        throw new ControlPlaneError(
          "api_key_not_found",
          `No API key ${JSON.stringify(input.id)} exists`,
        );
      }
      return record;
    },
  };
}

export type ControlPlaneService = ReturnType<typeof createControlPlaneService>;
