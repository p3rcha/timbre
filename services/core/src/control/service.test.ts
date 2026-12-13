import { describe, expect, test } from "bun:test";

import { hashApiKey } from "../middleware/auth";
import {
  createControlPlaneService,
  ControlPlaneError,
  type ControlPlaneRepository,
} from "./service";

/**
 * Provisioning: accounts, projects and the API keys that issue documents.
 *
 * The tests are weighted toward what must NOT happen, because this service
 * mints the credential that lets somebody file fiscal documents as a taxpayer.
 * Its failure modes are not "a feature is broken" -- they are a key that exists
 * in the database in plaintext, or a project orphaned from any tenant.
 */

function memoryRepository(): ControlPlaneRepository & {
  accounts: {
    id: string;
    name: string;
    maxIssuers: number;
    monthlyDocumentLimit: number | null;
    representationEnabled: boolean;
  }[];
  projects: {
    id: string;
    accountId: string;
    name: string;
    environment: "sandbox" | "production";
    webhookUrl: string;
    rateLimit: number;
  }[];
  keys: { id: string; projectId: string; keyHash: string; revokedAt: Date | null }[];
} {
  const accounts: {
    id: string;
    name: string;
    maxIssuers: number;
    monthlyDocumentLimit: number | null;
    representationEnabled: boolean;
  }[] = [];
  const projects: {
    id: string;
    accountId: string;
    name: string;
    environment: "sandbox" | "production";
    webhookUrl: string;
    rateLimit: number;
  }[] = [];
  const keys: {
    id: string;
    projectId: string;
    keyHash: string;
    revokedAt: Date | null;
  }[] = [];
  let counter = 0;
  const nextId = () => `id-${(counter += 1)}`;

  return {
    accounts,
    projects,
    keys,
    async insertAccount(input) {
      const account = {
        id: nextId(),
        name: input.name,
        maxIssuers: input.maxIssuers,
        // Every account starts with no document ceiling, exactly as the
        // nullable column does.
        monthlyDocumentLimit: null,
        representationEnabled: true,
      };
      accounts.push(account);
      return { ...account, createdAt: new Date(0) };
    },
    async updateAccountAllowance(id, maxIssuers) {
      const account = accounts.find((row) => row.id === id);
      if (account === undefined) return null;
      account.maxIssuers = maxIssuers;
      return { ...account, createdAt: new Date(0) };
    },
    async updateAccountDocumentAllowance(id, monthlyDocumentLimit) {
      const account = accounts.find((row) => row.id === id);
      if (account === undefined) return null;
      account.monthlyDocumentLimit = monthlyDocumentLimit;
      return { ...account, createdAt: new Date(0) };
    },
    async updateAccountFeatures(id, features) {
      const account = accounts.find((row) => row.id === id);
      if (account === undefined) return null;
      account.representationEnabled = features.representationEnabled;
      return { ...account, createdAt: new Date(0) };
    },
    async findAccount(id) {
      const account = accounts.find((row) => row.id === id);
      return account === undefined ? null : { ...account, createdAt: new Date(0) };
    },
    async listAccounts() {
      return accounts.map((row) => ({ ...row, createdAt: new Date(0) }));
    },
    async insertProject(input) {
      const project = {
        id: nextId(),
        accountId: input.accountId,
        name: input.name,
        environment: input.environment,
        webhookUrl: input.webhookUrl,
        rateLimit: input.rateLimit,
      };
      projects.push(project);
      return project;
    },
    async findProject(id) {
      const project = projects.find((row) => row.id === id);
      return project === undefined ? null : { ...project };
    },
    async listProjects(accountId) {
      return projects.filter((row) => row.accountId === accountId).map((row) => ({ ...row }));
    },
    async insertApiKey(input) {
      const key = {
        id: nextId(),
        projectId: input.projectId,
        keyHash: input.keyHash,
        revokedAt: null as Date | null,
      };
      keys.push(key);
      return {
        id: key.id,
        projectId: key.projectId,
        createdAt: new Date(0),
        revokedAt: null,
        lastUsedAt: null,
      };
    },
    async listApiKeys(projectId) {
      return keys
        .filter((row) => row.projectId === projectId)
        .map((row) => ({
          id: row.id,
          projectId: row.projectId,
          createdAt: new Date(0),
          revokedAt: row.revokedAt,
          lastUsedAt: null,
        }));
    },
    async revokeApiKey(id, at) {
      const key = keys.find((row) => row.id === id);
      if (key === undefined) return null;
      if (key.revokedAt === null) key.revokedAt = at;
      return {
        id: key.id,
        projectId: key.projectId,
        createdAt: new Date(0),
        revokedAt: key.revokedAt,
        lastUsedAt: null,
      };
    },
  };
}

function service(repository = memoryRepository()) {
  return { service: createControlPlaneService({ repository }), repository };
}

describe("control plane - accounts", () => {
  test("an account is created with just a name", async () => {
    const { service: control } = service();

    const account = await control.createAccount({ name: "Ferretería López" });

    expect(account.id).not.toBe("");
    expect(account.name).toBe("Ferretería López");
  });

  test("a blank name is refused rather than stored", async () => {
    const { service: control } = service();

    await expect(control.createAccount({ name: "   " })).rejects.toThrow(ControlPlaneError);
  });
});

describe("control plane - the issuer allowance", () => {
  test("an account defaults to a single issuer", async () => {
    // So an account provisioned without a thought behaves like a self-hosted
    // one, exactly as the old schema forced.
    const { service: control } = service();

    expect((await control.createAccount({ name: "Cafe Central" })).maxIssuers).toBe(1);
  });

  test("a tier can be granted at creation", async () => {
    const { service: control } = service();

    const account = await control.createAccount({ name: "Contadores CR", maxIssuers: 50 });

    expect(account.maxIssuers).toBe(50);
  });

  test("an allowance below one is refused", async () => {
    // Zero would leave the account unable to onboard the taxpayer it exists for.
    const { service: control } = service();

    await expect(
      control.createAccount({ name: "x", maxIssuers: 0 }),
    ).rejects.toThrow(ControlPlaneError);
  });

  test("an upgrade moves the allowance", async () => {
    const { service: control } = service();
    const account = await control.createAccount({ name: "Cafe Central" });

    const upgraded = await control.setAccountAllowance({ id: account.id, maxIssuers: 10 });

    expect(upgraded.maxIssuers).toBe(10);
  });

  test("a DOWNGRADE is allowed and removes nothing", async () => {
    // Deleting a taxpayer's issuer profile to fit a billing change would
    // destroy a signing certificate over an invoice. The account simply cannot
    // add more until it is back under the number.
    const { service: control, repository } = service();
    const account = await control.createAccount({ name: "Contadores CR", maxIssuers: 10 });

    const downgraded = await control.setAccountAllowance({ id: account.id, maxIssuers: 1 });

    expect(downgraded.maxIssuers).toBe(1);
    expect(repository.accounts).toHaveLength(1);
  });

  test("moving the allowance of a missing account is refused", async () => {
    const { service: control } = service();

    await expect(
      control.setAccountAllowance({ id: "nope", maxIssuers: 5 }),
    ).rejects.toThrow(/account/i);
  });
});

describe("control plane - optional features", () => {
  test("an account renders PDFs until told otherwise", async () => {
    // The default every self-hosted deployment and every account that predates
    // the flag runs on. Off by default would silently stop their PDFs.
    const { service: control } = service();

    const account = await control.createAccount({ name: "Cafe Central" });

    expect(account.representationEnabled).toBe(true);
  });

  test("a plan without PDFs switches the representation off, and back on", async () => {
    const { service: control } = service();
    const account = await control.createAccount({ name: "Cafe Central" });

    const off = await control.setAccountFeatures({
      id: account.id,
      representationEnabled: false,
    });
    expect(off.representationEnabled).toBe(false);

    const on = await control.setAccountFeatures({
      id: account.id,
      representationEnabled: true,
    });
    expect(on.representationEnabled).toBe(true);
  });

  test("switching the features of a missing account is refused", async () => {
    const { service: control } = service();

    await expect(
      control.setAccountFeatures({ id: "nope", representationEnabled: false }),
    ).rejects.toThrow(/account/i);
  });
});

describe("control plane - projects", () => {
  test("a project under a missing account is refused, not orphaned", async () => {
    // A project with no tenant would authenticate API keys into nothing, and
    // every scoping query in the codebase joins through the account.
    const { service: control } = service();

    await expect(
      control.createProject({
        accountId: "does-not-exist",
        name: "production",
        environment: "production",
        webhookUrl: "https://example.test/hook",
        rateLimit: 1000,
      }),
    ).rejects.toThrow(/account/i);
  });

  test("a project is created under an existing account", async () => {
    const { service: control } = service();
    const account = await control.createAccount({ name: "Café Central" });

    const project = await control.createProject({
      accountId: account.id,
      name: "production",
      environment: "production",
      webhookUrl: "https://example.test/hook",
      rateLimit: 500,
    });

    expect(project.accountId).toBe(account.id);
    expect(project.rateLimit).toBe(500);
  });

  test("a non-https webhook is refused", async () => {
    // Invoice status carries a clave and a taxpayer identification; delivering
    // that over plaintext http is a leak the engine should not accept.
    const { service: control } = service();
    const account = await control.createAccount({ name: "x" });

    await expect(
      control.createProject({
        accountId: account.id,
        name: "production",
        environment: "production",
        webhookUrl: "http://example.test/hook",
        rateLimit: 100,
      }),
    ).rejects.toThrow(/https/i);
  });

  test("accepts an http webhook URL on loopback, as the endpoint route does", async () => {
    const { service: control } = service();
    const account = await control.createAccount({ name: "acme" });

    await expect(
      control.createProject({
        accountId: account.id,
        name: "sandbox",
        environment: "sandbox",
        webhookUrl: "http://127.0.0.1:3002/api/v1/core-events",
        rateLimit: 100,
      }),
    ).resolves.toBeDefined();
  });

  test("accepts an http webhook URL addressed to the Docker host", async () => {
    const { service: control } = service();
    const account = await control.createAccount({ name: "acme" });

    await expect(
      control.createProject({
        accountId: account.id,
        name: "sandbox",
        environment: "sandbox",
        webhookUrl: "http://host.docker.internal:3002/api/v1/core-events",
        rateLimit: 100,
      }),
    ).resolves.toBeDefined();
  });

  test("a non-http, non-https scheme on loopback is still refused", async () => {
    // The loopback exception is for http specifically, not for "any scheme on
    // a loopback host" -- matching webhooks/service.ts, which only relaxes
    // the https requirement for the http: scheme.
    const { service: control } = service();
    const account = await control.createAccount({ name: "acme" });

    await expect(
      control.createProject({
        accountId: account.id,
        name: "sandbox",
        environment: "sandbox",
        webhookUrl: "ftp://127.0.0.1/hook",
        rateLimit: 100,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  test("a rate limit of zero is refused, since it would wedge the project shut", async () => {
    const { service: control } = service();
    const account = await control.createAccount({ name: "x" });

    await expect(
      control.createProject({
        accountId: account.id,
        name: "production",
        environment: "production",
        webhookUrl: "https://example.test/hook",
        rateLimit: 0,
      }),
    ).rejects.toThrow();
  });
});

describe("control plane - API keys", () => {
  async function withProject() {
    const built = service();
    const account = await built.service.createAccount({ name: "Café Central" });
    const project = await built.service.createProject({
      accountId: account.id,
      name: "production",
      environment: "production",
      webhookUrl: "https://example.test/hook",
      rateLimit: 1000,
    });
    return { ...built, account, project };
  }

  test("the secret is returned once, and only its hash is stored", async () => {
    // The single most important property here. A key recoverable from the
    // database is a key an operator, a backup or a dump can use to file
    // documents as somebody else's taxpayer.
    const { service: control, repository, project } = await withProject();

    const created = await control.createApiKey({ projectId: project.id });

    expect(created.secret).toBeDefined();
    const stored = repository.keys.find((row) => row.id === created.id);
    expect(stored?.keyHash).toBe(await hashApiKey(created.secret));
    expect(stored?.keyHash).not.toBe(created.secret);
    expect(JSON.stringify(repository.keys)).not.toContain(created.secret);
  });

  test("lists a project's keys, revoked ones included, with no secret or hash", async () => {
    const { service: control, project } = await withProject();
    const kept = await control.createApiKey({ projectId: project.id });
    const revoked = await control.createApiKey({ projectId: project.id });
    await control.revokeApiKey({ id: revoked.id });

    const listed = await control.listApiKeys({ projectId: project.id });

    expect(listed.map((key) => key.id)).toEqual([kept.id, revoked.id]);
    expect(listed[1]!.revokedAt).not.toBeNull();
    expect(JSON.stringify(listed)).not.toContain(kept.secret);
    expect(listed[0]).not.toHaveProperty("keyHash");
  });

  test("listing keys for an unknown project is project_not_found", async () => {
    const { service: control } = await withProject();

    await expect(
      control.listApiKeys({ projectId: "no-such-project" }),
    ).rejects.toMatchObject({ code: "project_not_found" });
  });

  test("the secret carries a recognisable prefix, so a leak can be scanned for", async () => {
    const { service: control, project } = await withProject();

    const created = await control.createApiKey({ projectId: project.id });

    expect(created.secret.startsWith("timbre_sk_")).toBe(true);
  });

  test("two keys are never the same", async () => {
    const { service: control, project } = await withProject();

    const first = await control.createApiKey({ projectId: project.id });
    const second = await control.createApiKey({ projectId: project.id });

    expect(first.secret).not.toBe(second.secret);
  });

  test("the secret has enough entropy to be unguessable", async () => {
    const { service: control, project } = await withProject();

    const created = await control.createApiKey({ projectId: project.id });
    const random = created.secret.slice("timbre_sk_".length);

    // 32 bytes, base64url -- 43 characters.
    expect(random.length).toBeGreaterThanOrEqual(43);
  });

  test("a key for a missing project is refused", async () => {
    const { service: control } = service();

    await expect(control.createApiKey({ projectId: "nope" })).rejects.toThrow(/project/i);
  });

  test("the secret names the environment it belongs to", async () => {
    const { service: control } = service();
    const account = await control.createAccount({ name: "acme" });
    const project = await control.createProject({
      accountId: account.id,
      name: "sandbox",
      environment: "sandbox",
      webhookUrl: "https://acme.test/hook",
      rateLimit: 100,
    });

    const key = await control.createApiKey({ projectId: project.id });

    expect(key.secret.startsWith("timbre_sk_sandbox_")).toBe(true);
  });

  test("the prefix is derived from the project's environment, not hardcoded", async () => {
    // withProject() creates a "production" project -- proves the branch the
    // sandbox test above cannot.
    const { service: control, project } = await withProject();

    const key = await control.createApiKey({ projectId: project.id });

    expect(key.secret.startsWith("timbre_sk_production_")).toBe(true);
  });

  test("revoking a key marks it and reports when", async () => {
    const { service: control, project } = await withProject();
    const created = await control.createApiKey({ projectId: project.id });

    const revoked = await control.revokeApiKey({ id: created.id });

    expect(revoked.revokedAt).not.toBeNull();
  });

  test("revoking twice keeps the FIRST revocation time", async () => {
    // The moment a credential stopped being valid is an audit fact. Moving it
    // forward on a repeated call would quietly rewrite it.
    const { service: control, project } = await withProject();
    const created = await control.createApiKey({ projectId: project.id });

    const first = await control.revokeApiKey({ id: created.id });
    const second = await control.revokeApiKey({ id: created.id });

    expect(second.revokedAt?.getTime()).toBe(first.revokedAt?.getTime());
  });

  test("revoking a key that does not exist is refused rather than reported as done", async () => {
    const { service: control } = service();

    await expect(control.revokeApiKey({ id: "nope" })).rejects.toThrow();
  });
});
