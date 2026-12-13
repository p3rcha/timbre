import { describe, expect, spyOn, test } from "bun:test";
import forge from "node-forge";
import { PeculiarSignatureProvider } from "../fiscal/signature/signature-provider";
import { localMasterKeyProvider } from "../lib/key-provider";
import { decryptCertificate } from "../lib/crypto";
import {
  createHaciendaAuthClient,
  type HaciendaAuthClient,
  type HaciendaFetch,
  type HaciendaHttpResponse,
} from "../hacienda/auth-client";
import {
  acceptingAuthClient,
  unreachableAuthClient,
} from "../testing/offline-auth-client";
import {
  createIssuerService,
  IssuerServiceError,
  type IssuerRepository,
  type IssuerServiceErrorCode,
  type StoredActivity,
  type StoredBranch,
  type StoredBranding,
  type StoredEnvironmentCredential,
  type StoredIssuerProfile,
  type StoredTerminal,
} from "./service";

/*
 * Certificate fixtures are generated in-process with node-forge rather than
 * committed as binary files, so each test can control notBefore/notAfter and
 * the subject's identification RDN precisely. See
 * `test/fixtures/certificates/README.md` for why `test-only.p12` (the signing spike's
 * fixture) is committed instead: that one exercises the real Hacienda XAdES
 * signing stack end-to-end and its validity window doesn't need to vary.
 */

interface CertOptions {
  identification?: string;
  notBefore?: Date;
  notAfter?: Date;
  omitPrivateKey?: boolean;
  password?: string;
}

function generateTestCertificate(options: CertOptions = {}): {
  pkcs12: Uint8Array;
  password: string;
} {
  const password = options.password ?? "correct-horse-battery-staple";
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notBefore = options.notBefore ?? new Date(Date.now() - 60_000);
  cert.validity.notAfter =
    options.notAfter ?? new Date(Date.now() + 365 * 24 * 3_600_000);

  const attrs: forge.pki.CertificateField[] = [
    { name: "commonName", value: "Empresa de Prueba S.A." },
  ];
  if (options.identification) {
    // Costa Rica's Firma Digital PKI encodes the holder's cedula in the
    // Subject's SERIALNUMBER attribute (X.500 OID 2.5.4.5).
    attrs.push({
      type: "2.5.4.5",
      value: options.identification,
    } as forge.pki.CertificateField);
  }
  attrs.push({ name: "countryName", value: "CR" });

  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());

  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(
    options.omitPrivateKey ? null : keys.privateKey,
    cert,
    password,
    { algorithm: "3des" },
  );
  const der = forge.asn1.toDer(p12Asn1).getBytes();
  const pkcs12 = Uint8Array.from(der, (c) => c.charCodeAt(0));

  return { pkcs12, password };
}

const VALID_IDENTIFICATION = "3101123456";
const OTHER_IDENTIFICATION = "3101987654";

/** The account `anOnboardedIssuer` onboards its fixture issuer under. */
const accountId = "account-1";

function createFakeRepository() {
  const issuers = new Map<string, StoredIssuerProfile>();
  // Many per account now: `accounts.max_issuers` bounds it, not the schema.
  const issuersByAccount = new Map<string, string[]>();
  const allowanceByAccount = new Map<string, number>();
  const allowanceOf = (accountId: string) => allowanceByAccount.get(accountId) ?? 1;
  /** What the allowance is measured against -- active profiles, not stored rows. */
  const countActive = (accountId: string) =>
    (issuersByAccount.get(accountId) ?? []).filter(
      (id) => issuers.get(id)?.active === true,
    ).length;
  const activities = new Map<string, StoredActivity[]>();
  const environmentCredentials = new Map<
    string,
    Map<
      string,
      StoredEnvironmentCredential & {
        haciendaPassword: Uint8Array;
        verifiedAt?: Date | null;
        verificationError?: string | null;
      }
    >
  >();
  const branches = new Map<string, StoredBranch[]>();
  const terminalsByBranch = new Map<string, StoredTerminal[]>();
  const branding = new Map<string, StoredBranding>();
  const provisionedSequences: {
    issuerId: string;
    branchCode: string;
    terminalCode: string;
  }[] = [];
  let sequence = 0;
  const nextId = () => `id-${++sequence}`;

  const repository: IssuerRepository = {
    async insertIssuerProfile(row) {
      const stored: StoredIssuerProfile = {
        id: nextId(),
        active: true,
        taxRegime: "normal",
        taxRegimeUpdatedAt: new Date(),
        // Null unless the caller recorded a window, exactly as the nullable
        // columns behave. A fake that defaulted these to a valid-looking
        // window would hide the one state this feature exists to expose.
        certificateNotBefore: null,
        certificateNotAfter: null,
        certificateFingerprint: null,
        ...row,
      };
      issuers.set(stored.id, stored);
      issuersByAccount.set(row.accountId, [
        ...(issuersByAccount.get(row.accountId) ?? []),
        stored.id,
      ]);
      return stored;
    },
    async findIssuerProfileByAccountId(accountId) {
      const id = issuersByAccount.get(accountId)?.[0];
      return id ? (issuers.get(id) ?? null) : null;
    },
    async insertIssuerProfileWithinAllowance(row) {
      // The store enforces this in one statement; the fake enforces the same
      // rule so the service's behaviour is what is under test either way --
      // including that only ACTIVE profiles are counted, so a deactivated
      // taxpayer really does free the slot it occupied.
      if (countActive(row.accountId) >= allowanceOf(row.accountId)) return null;
      return repository.insertIssuerProfile(row);
    },
    async deactivateIssuerProfile(accountId, issuerId) {
      const held = issuersByAccount.get(accountId) ?? [];
      const existing = held.includes(issuerId) ? issuers.get(issuerId) : undefined;
      if (!existing) return null;
      const updated = { ...existing, active: false };
      issuers.set(issuerId, updated);
      // Nothing else is touched. `provisionedSequences` is deliberately NOT
      // cleared: the real store deletes no sequence row either, and a fake
      // that quietly did would hide the one defect this feature could cause.
      return updated;
    },
    async activateIssuerProfileWithinAllowance(accountId, issuerId) {
      const held = issuersByAccount.get(accountId) ?? [];
      const existing = held.includes(issuerId) ? issuers.get(issuerId) : undefined;
      if (!existing) return null;
      if (existing.active) return existing;
      if (countActive(accountId) >= allowanceOf(accountId)) return null;
      const updated = { ...existing, active: true };
      issuers.set(issuerId, updated);
      return updated;
    },
    async listIssuerProfilesByAccountId(accountId) {
      return (issuersByAccount.get(accountId) ?? [])
        .map((id) => issuers.get(id))
        .filter((row): row is StoredIssuerProfile => row !== undefined);
    },
    async findIssuerProfileForAccount(accountId, issuerId) {
      const held = issuersByAccount.get(accountId) ?? [];
      return held.includes(issuerId) ? (issuers.get(issuerId) ?? null) : null;
    },
    async findAccountIssuerAllowance(accountId) {
      return allowanceOf(accountId);
    },
    async findIssuerProfileById(issuerId) {
      return issuers.get(issuerId) ?? null;
    },
    async updateIssuerCertificate(issuerId, values) {
      const existing = issuers.get(issuerId);
      if (!existing) {
        throw new Error("issuer not found in fake repository");
      }
      issuers.set(issuerId, { ...existing, ...values });
    },
    async updateIssuerTaxRegime(issuerId, taxRegime) {
      const existing = issuers.get(issuerId);
      if (!existing) {
        return null;
      }
      const updated = {
        ...existing,
        taxRegime,
        taxRegimeUpdatedAt: new Date(),
      };
      issuers.set(issuerId, updated);
      return updated;
    },
    async findActivityByCode(issuerId, code) {
      return (activities.get(issuerId) ?? []).some((a) => a.code === code);
    },
    async insertActivity(issuerId, activity) {
      const stored: StoredActivity = { id: nextId(), ...activity };
      activities.set(issuerId, [...(activities.get(issuerId) ?? []), stored]);
      return stored;
    },
    async listActivities(issuerId) {
      return activities.get(issuerId) ?? [];
    },
    async upsertEnvironmentCredential(issuerId, values) {
      const perIssuer = environmentCredentials.get(issuerId) ?? new Map();
      const existing = perIssuer.get(values.environment);
      const stored = {
        id: existing?.id ?? nextId(),
        environment: values.environment,
        haciendaUsername: values.haciendaUsername,
        haciendaPassword: values.haciendaPassword,
        // Mirrors the real store's upsert, which clears both verdict
        // columns on conflict: a verdict never outlives the secret it
        // described (see `db/issuers-store.ts`).
        verifiedAt: null,
        verificationError: null,
      };
      perIssuer.set(values.environment, stored);
      environmentCredentials.set(issuerId, perIssuer);
      return {
        id: stored.id,
        environment: stored.environment,
        haciendaUsername: stored.haciendaUsername,
      };
    },
    async findEnvironmentCredential(issuerId, environment) {
      const stored = environmentCredentials.get(issuerId)?.get(environment);
      return stored
        ? {
            haciendaUsername: stored.haciendaUsername,
            haciendaPassword: stored.haciendaPassword,
          }
        : null;
    },
    async findEnvironmentCredentialState(issuerId, environment) {
      const stored = environmentCredentials.get(issuerId)?.get(environment);
      return stored
        ? {
            haciendaUsername: stored.haciendaUsername,
            verifiedAt: stored.verifiedAt ?? null,
            verificationError: stored.verificationError ?? null,
          }
        : null;
    },
    async recordCredentialVerification(issuerId, environment, verdict) {
      const perIssuer = environmentCredentials.get(issuerId);
      const stored = perIssuer?.get(environment);
      if (!perIssuer || !stored) {
        throw new Error(
          "cannot record a verification for a credential that was never stored",
        );
      }
      // Monotonic, exactly as the real store is (`db/issuers-store.ts`): a
      // fake that let an older observation win would hide the very race the
      // guard exists for.
      if (stored.verifiedAt && stored.verifiedAt >= verdict.verifiedAt) {
        return;
      }
      perIssuer.set(environment, {
        ...stored,
        verifiedAt: verdict.verifiedAt,
        verificationError: verdict.error,
      });
    },
    async clearCredentialRejection(issuerId, environment, verifiedAt) {
      const perIssuer = environmentCredentials.get(issuerId);
      const stored = perIssuer?.get(environment);
      if (!perIssuer || !stored || !stored.verificationError) {
        return;
      }
      if (stored.verifiedAt && stored.verifiedAt >= verifiedAt) {
        return;
      }
      perIssuer.set(environment, {
        ...stored,
        verifiedAt,
        verificationError: null,
      });
    },
    async findBranchByCode(issuerId, code) {
      return (branches.get(issuerId) ?? []).some((b) => b.code === code);
    },
    async insertBranch(issuerId, branch) {
      const stored: StoredBranch = { id: nextId(), active: true, ...branch };
      branches.set(issuerId, [...(branches.get(issuerId) ?? []), stored]);
      return stored;
    },
    async findBranchById(issuerId, branchId) {
      const found = (branches.get(issuerId) ?? []).find(
        (b) => b.id === branchId,
      );
      return found ? { id: found.id, code: found.code } : null;
    },
    async listBranches(issuerId) {
      return branches.get(issuerId) ?? [];
    },
    async ensureSequences(params) {
      provisionedSequences.push(params);
      return 8;
    },
    async findTerminalByCode(branchId, code) {
      return (terminalsByBranch.get(branchId) ?? []).some(
        (t) => t.code === code,
      );
    },
    async insertTerminal(branchId, terminal) {
      const stored: StoredTerminal = { id: nextId(), active: true, ...terminal };
      terminalsByBranch.set(branchId, [
        ...(terminalsByBranch.get(branchId) ?? []),
        stored,
      ]);
      return stored;
    },
    async listTerminals(branchId) {
      return terminalsByBranch.get(branchId) ?? [];
    },
    async listIssuerIdsWithTerminal(issuerIds) {
      return issuerIds.filter((issuerId) => {
        const issuerBranches = branches.get(issuerId) ?? [];
        return issuerBranches.some(
          (branch) => (terminalsByBranch.get(branch.id) ?? []).length > 0,
        );
      });
    },
    async listCredentialVerdicts(issuerIds, environment) {
      return issuerIds.flatMap((issuerId) => {
        const stored = environmentCredentials.get(issuerId)?.get(environment);
        return stored
          ? [
              {
                issuerId,
                verifiedAt: stored.verifiedAt ?? null,
                verificationError: stored.verificationError ?? null,
              },
            ]
          : [];
      });
    },
    async getBranding(issuerId) {
      return branding.get(issuerId) ?? null;
    },
    async upsertBranding(issuerId, values) {
      const existing = branding.get(issuerId);
      const stored: StoredBranding = {
        logoContentType:
          values.logoContentType ?? existing?.logoContentType ?? null,
        logoSha256: values.logoSha256 ?? existing?.logoSha256 ?? null,
        accentColor: values.accentColor ?? existing?.accentColor ?? null,
        contactPhone: values.contactPhone ?? existing?.contactPhone ?? null,
        contactEmail: values.contactEmail ?? existing?.contactEmail ?? null,
        contactWebsite:
          values.contactWebsite ?? existing?.contactWebsite ?? null,
        headerStyle: values.headerStyle ?? existing?.headerStyle ?? null,
        logoPosition: values.logoPosition ?? existing?.logoPosition ?? null,
        footerNote: values.footerNote ?? existing?.footerNote ?? null,
        paymentInstructions:
          values.paymentInstructions ?? existing?.paymentInstructions ?? null,
        showLineCodes: values.showLineCodes ?? existing?.showLineCodes ?? false,
        qrEnabled: values.qrEnabled ?? existing?.qrEnabled ?? false,
        updatedAt: new Date().toISOString(),
      };
      branding.set(issuerId, stored);
      return stored;
    },
  };

  return {
    repository,
    rawIssuer: (accountId: string) => {
      const id = issuersByAccount.get(accountId)?.[0];
      return id ? issuers.get(id) : undefined;
    },
    /** Lets a test raise an account's issuer allowance above the default of 1. */
    setAllowance: (accountId: string, maxIssuers: number) =>
      allowanceByAccount.set(accountId, maxIssuers),
    rawEnvironmentCredential: (issuerId: string, environment: string) =>
      environmentCredentials.get(issuerId)?.get(environment),
    /**
     * Exactly what `recordCredentialVerification` last wrote for this
     * environment, so a test can assert that an attempt which learned
     * nothing wrote nothing.
     */
    rawCredentialVerification: async (
      issuerId: string,
      environment: string,
    ): Promise<{ verifiedAt: Date; error: string | null } | null> => {
      const stored = environmentCredentials.get(issuerId)?.get(environment);
      if (!stored || !stored.verifiedAt) {
        return null;
      }
      return {
        verifiedAt: stored.verifiedAt,
        error: stored.verificationError ?? null,
      };
    },
    provisionedSequences,
  };
}

const masterKey = crypto.getRandomValues(new Uint8Array(32));
const signatureProvider = new PeculiarSignatureProvider();

function createService(authClient: HaciendaAuthClient = acceptingAuthClient()) {
  const fake = createFakeRepository();
  const service = createIssuerService({
    repository: fake.repository,
    signatureProvider,
    keyProvider: localMasterKeyProvider(masterKey),
    authClient,
  });
  return { service, fake };
}

type FakeRepository = ReturnType<typeof createFakeRepository>;

/**
 * The fake repository plus the two raw reads a verification test needs: what
 * is stored, and what the last DEFINITIVE verdict written for it was. Both
 * read the same in-memory state the service just wrote through.
 */
type IssuerRepositoryWithRawReads = IssuerRepository & {
  rawEnvironmentCredential: FakeRepository["rawEnvironmentCredential"];
  rawCredentialVerification: FakeRepository["rawCredentialVerification"];
};

/**
 * An onboarded issuer under `accountId` with a stored `sandbox` Hacienda
 * credential, for tests exercising credential verification alone. Reuses
 * `createService`'s fake repository rather than building a second one.
 */
async function anOnboardedIssuer(
  options: { authClient?: HaciendaAuthClient } = {},
): Promise<{
  service: ReturnType<typeof createService>["service"];
  repository: IssuerRepositoryWithRawReads;
  issuerId: string;
}> {
  const { service, fake } = createService(options.authClient);
  const { pkcs12, password } = generateTestCertificate({
    identification: VALID_IDENTIFICATION,
  });
  await service.onboardIssuerProfile(accountId, {
    identification: VALID_IDENTIFICATION,
    tradeName: "Empresa de Prueba S.A.",
    certificate: pkcs12,
    certificatePassword: password,
  });
  await service.setEnvironmentCredential(accountId, {
    environment: "sandbox",
    haciendaUsername: "cpj-3-101-123456@stag.comprobanteselectronicos.go.cr",
    haciendaPassword: "a-sandbox-secret",
  });

  const issuer = fake.rawIssuer(accountId);
  if (!issuer) {
    throw new Error("expected anOnboardedIssuer to have onboarded an issuer");
  }
  return {
    service,
    repository: {
      ...fake.repository,
      rawEnvironmentCredential: fake.rawEnvironmentCredential,
      rawCredentialVerification: fake.rawCredentialVerification,
    },
    issuerId: issuer.id,
  };
}

/**
 * A real Postgres unique-index violation, shaped the way the `postgres`
 * driver reports it (SQLSTATE `23505`), used to force the TOCTOU race between
 * a service's duplicate pre-check and its insert: the pre-check (backed by
 * the in-memory fake) reports "not found", but the insert -- as it would
 * against the real unique indexes -- fails anyway, simulating a concurrent
 * request that won the race.
 */
function postgresUniqueViolation(): Error & { code: string } {
  return Object.assign(
    new Error('duplicate key value violates unique constraint "some_unique_index"'),
    { code: "23505" },
  );
}

/** Build a service whose repository always fails `method` with a unique violation. */
function createServiceWithRacingInsert<K extends keyof IssuerRepository>(
  method: K,
): { service: ReturnType<typeof createIssuerService>; fake: ReturnType<typeof createFakeRepository> } {
  const fake = createFakeRepository();
  const racingRepository: IssuerRepository = {
    ...fake.repository,
    [method]: async () => {
      throw postgresUniqueViolation();
    },
  };
  const service = createIssuerService({
    repository: racingRepository,
    signatureProvider,
    keyProvider: localMasterKeyProvider(masterKey),
    authClient: acceptingAuthClient(),
  });
  return { service, fake };
}

async function expectServiceError(
  promise: Promise<unknown>,
  code: IssuerServiceErrorCode,
): Promise<void> {
  let error: unknown;
  await promise.then(
    () => {
      throw new Error(`Expected the operation to reject with ${code}`);
    },
    (caught: unknown) => {
      error = caught;
    },
  );
  expect(error).toBeInstanceOf(IssuerServiceError);
  expect((error as IssuerServiceError).code).toBe(code);
}

describe("issuer onboarding service", () => {
  test("onboards an issuer profile with a valid certificate", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });

    const result = await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    expect(result.identification).toBe(VALID_IDENTIFICATION);
    expect(result.active).toBe(true);
    expect(result.certificate!.serialNumber).toMatch(/^[0-9a-f]+$/i);
    expect(result.certificate!.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  test("rejects a second issuer once the account is at its allowance", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });
    const input = {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    };

    // The default allowance is 1, so this account behaves exactly as it did
    // when the schema enforced one issuer per account.
    await service.onboardIssuerProfile("account-1", input);

    await expectServiceError(
      service.onboardIssuerProfile("account-1", input),
      "issuer_limit_reached",
    );
  });

  test("allows a second issuer when the account's allowance permits it", async () => {
    // The point of the change: a gestoría or an ERP issues on behalf of several
    // taxpayers under one account, bounded by what provisioning granted.
    const { service, fake } = createService();
    fake.setAllowance("account-1", 2);

    const first = generateTestCertificate({ identification: VALID_IDENTIFICATION });
    const second = generateTestCertificate({ identification: OTHER_IDENTIFICATION });

    const a = await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Primera S.A.",
      certificate: first.pkcs12,
      certificatePassword: first.password,
    });
    const b = await service.onboardIssuerProfile("account-1", {
      identification: OTHER_IDENTIFICATION,
      tradeName: "Segunda S.A.",
      certificate: second.pkcs12,
      certificatePassword: second.password,
    });

    expect(a.id).not.toBe(b.id);

    // And the third is still refused: the allowance is a number, not a switch.
    await expectServiceError(
      service.onboardIssuerProfile("account-1", {
        identification: VALID_IDENTIFICATION,
        tradeName: "Tercera S.A.",
        certificate: first.pkcs12,
        certificatePassword: first.password,
      }),
      "issuer_limit_reached",
    );
  });

  test("refuses to guess which issuer an unqualified request meant", async () => {
    // With several issuers on the account, an operation that names none could
    // put a signing certificate on the wrong taxpayer. Refusing is the only
    // safe answer.
    const { service, fake } = createService();
    fake.setAllowance("account-1", 2);
    const first = generateTestCertificate({ identification: VALID_IDENTIFICATION });
    const second = generateTestCertificate({ identification: OTHER_IDENTIFICATION });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Primera S.A.",
      certificate: first.pkcs12,
      certificatePassword: first.password,
    });
    await service.onboardIssuerProfile("account-1", {
      identification: OTHER_IDENTIFICATION,
      tradeName: "Segunda S.A.",
      certificate: second.pkcs12,
      certificatePassword: second.password,
    });

    await expectServiceError(
      service.createBranch("account-1", { code: "001", name: "Main" }),
      "issuer_id_required",
    );
  });

  test("an explicit issuerId picks the right one of several", async () => {
    const { service, fake } = createService();
    fake.setAllowance("account-1", 2);
    const first = generateTestCertificate({ identification: VALID_IDENTIFICATION });
    const second = generateTestCertificate({ identification: OTHER_IDENTIFICATION });
    const a = await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Primera S.A.",
      certificate: first.pkcs12,
      certificatePassword: first.password,
    });
    const b = await service.onboardIssuerProfile("account-1", {
      identification: OTHER_IDENTIFICATION,
      tradeName: "Segunda S.A.",
      certificate: second.pkcs12,
      certificatePassword: second.password,
    });

    const branch = await service.createBranch("account-1", { code: "001", name: "Main" }, b.id);

    expect(branch.id).not.toBe("");
    // The branch belongs to B, so A can still take the same code.
    const other = await service.createBranch("account-1", { code: "001", name: "Main" }, a.id);
    expect(other.id).not.toBe(branch.id);
  });

  test("an issuerId from ANOTHER account is refused, not resolved", async () => {
    // The id alone must never be enough to reach a profile: that would be a
    // cross-tenant read on a surface that uploads signing certificates.
    const { service } = createService();
    const mine = generateTestCertificate({ identification: VALID_IDENTIFICATION });
    const theirs = generateTestCertificate({ identification: OTHER_IDENTIFICATION });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Mía S.A.",
      certificate: mine.pkcs12,
      certificatePassword: mine.password,
    });
    const other = await service.onboardIssuerProfile("account-2", {
      identification: OTHER_IDENTIFICATION,
      tradeName: "Ajena S.A.",
      certificate: theirs.pkcs12,
      certificatePassword: theirs.password,
    });

    await expectServiceError(
      service.createBranch("account-1", { code: "001", name: "Main" }, other.id),
      "issuer_not_found",
    );
  });

  test("rejects an incorrect certificate password", async () => {
    const { service } = createService();
    const { pkcs12 } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });

    await expectServiceError(
      service.onboardIssuerProfile("account-1", {
        identification: VALID_IDENTIFICATION,
        tradeName: "Empresa de Prueba S.A.",
        certificate: pkcs12,
        certificatePassword: "definitely-the-wrong-password",
      }),
      "certificate_password_invalid",
    );
  });

  test("rejects a PKCS#12 container missing a private key", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
      omitPrivateKey: true,
    });

    await expectServiceError(
      service.onboardIssuerProfile("account-1", {
        identification: VALID_IDENTIFICATION,
        tradeName: "Empresa de Prueba S.A.",
        certificate: pkcs12,
        certificatePassword: password,
      }),
      "certificate_incomplete",
    );
  });

  test("rejects an expired certificate", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
      notBefore: new Date(Date.now() - 2 * 365 * 24 * 3_600_000),
      notAfter: new Date(Date.now() - 24 * 3_600_000),
    });

    await expectServiceError(
      service.onboardIssuerProfile("account-1", {
        identification: VALID_IDENTIFICATION,
        tradeName: "Empresa de Prueba S.A.",
        certificate: pkcs12,
        certificatePassword: password,
      }),
      "certificate_expired",
    );
  });

  test("rejects a not-yet-valid certificate", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
      notBefore: new Date(Date.now() + 24 * 3_600_000),
      notAfter: new Date(Date.now() + 365 * 24 * 3_600_000),
    });

    await expectServiceError(
      service.onboardIssuerProfile("account-1", {
        identification: VALID_IDENTIFICATION,
        tradeName: "Empresa de Prueba S.A.",
        certificate: pkcs12,
        certificatePassword: password,
      }),
      "certificate_not_yet_valid",
    );
  });

  test("rejects a certificate whose subject identification does not match the issuer", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: "9999999999",
    });

    await expectServiceError(
      service.onboardIssuerProfile("account-1", {
        identification: VALID_IDENTIFICATION,
        tradeName: "Empresa de Prueba S.A.",
        certificate: pkcs12,
        certificatePassword: password,
      }),
      "certificate_identification_mismatch",
    );
  });

  // Real llave criptográfica subjects carry a type-prefixed, dashed form
  // ("CPF-01-2345-6789"); the caller may register the bare number because the
  // numeric-only Clave field is built from it. Both name the same taxpayer,
  // so `assertIdentificationMatches` accepts either -- but what gets STORED
  // is always derived from the certificate's own RDN, in Anexos note 4's
  // DOCUMENT form (a físicas leading zero stripped): the certificate is the
  // legal signing identity, and a caller who typed the un-stripped ten-digit
  // form must not have that persisted, since Hacienda's own receiver
  // registry validates the nine-digit DOCUMENT form and would reject it.
  test("stores the certificate's own identification, not the caller's typed form", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: "CPF-01-2345-6789",
    });

    const result = await service.onboardIssuerProfile("account-1", {
      identification: "0123456789",
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });
    expect(result.identification).toBe("123456789");
  });

  // The form a real signup screen would show someone for a persona física:
  // no letter prefix, no leading zero. Before the type-aware comparison in
  // `assertIdentificationMatches`, this was rejected as a "mismatch" against
  // its own certificate, because neither the normalized-full nor the
  // naively-stripped-bare comparison recognizes a nine-digit form against a
  // certificate whose bare form is ten digits.
  test("accepts the correctly-stripped físicas form a signup screen would actually collect", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: "CPF-01-2345-6789",
    });

    const result = await service.onboardIssuerProfile("account-1", {
      identification: "123456789",
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });
    expect(result.identification).toBe("123456789");
  });

  test("accepts a prefixed registration against a bare SERIALNUMBER, storing the certificate's bare form", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: "3101123456",
    });

    const result = await service.onboardIssuerProfile("account-1", {
      identification: "CPJ-3-101-123456",
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });
    expect(result.identification).toBe("3101123456");
  });

  test("still rejects a genuinely different cédula hiding behind a prefix", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: "CPF-01-2345-6789",
    });

    await expectServiceError(
      service.onboardIssuerProfile("account-1", {
        identification: "CPJ-3-101-123456",
        tradeName: "Empresa de Prueba S.A.",
        certificate: pkcs12,
        certificatePassword: password,
      }),
      "certificate_identification_mismatch",
    );
  });

  test("rejects a certificate whose subject has no identification RDN (fails closed)", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate();

    // The certificate IS the legal signing identity for fiscal onboarding, so
    // omitting the identification RDN entirely must not silently bypass the
    // one control tying the certificate to the claimed issuer identity.
    await expectServiceError(
      service.onboardIssuerProfile("account-1", {
        identification: VALID_IDENTIFICATION,
        tradeName: "Empresa de Prueba S.A.",
        certificate: pkcs12,
        certificatePassword: password,
      }),
      "certificate_identification_missing",
    );
  });

  test("never returns raw certificate or password material", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });

    const result = await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    expect(result).not.toHaveProperty("certificateP12");
    expect(result).not.toHaveProperty("certificatePassword");
    expect(result.certificate).not.toHaveProperty("privateKey");

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(password);
    expect(serialized).not.toContain(Buffer.from(pkcs12).toString("base64"));
  });

  test("persists the certificate and password encrypted at rest", async () => {
    const { service, fake } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });

    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    const raw = fake.rawIssuer("account-1");
    if (!raw) {
      throw new Error("Expected the fake repository to have stored a row");
    }

    // Not stored as plaintext.
    expect(raw.certificateP12).not.toEqual(pkcs12);
    expect(new TextDecoder().decode(raw.certificatePassword)).not.toBe(
      password,
    );

    // But recoverable with the master key, proving it is a real envelope
    // rather than corrupted/garbled bytes.
    expect(await decryptCertificate(raw.certificateP12, masterKey)).toEqual(
      pkcs12,
    );
    expect(
      new TextDecoder().decode(
        await decryptCertificate(raw.certificatePassword, masterKey),
      ),
    ).toBe(password);
  });

  test("uploadCertificate rotates the certificate for an existing issuer", async () => {
    const { service } = createService();
    const first = generateTestCertificate({ identification: VALID_IDENTIFICATION });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: first.pkcs12,
      certificatePassword: first.password,
    });

    const rotated = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
      password: "a-different-password",
    });
    const result = await service.uploadCertificate("account-1", {
      certificate: rotated.pkcs12,
      certificatePassword: rotated.password,
    });

    expect(result.certificate!.serialNumber).toMatch(/^[0-9a-f]+$/i);

    const fetched = await service.getIssuerProfile("account-1");
    expect(fetched?.certificate?.fingerprint).toBe(
      result.certificate!.fingerprint,
    );
  });

  test("updateTaxRegime replaces the regime and stamps the change time", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    const before = await service.getIssuerProfile("account-1");
    await Bun.sleep(5);

    const after = await service.updateTaxRegime("account-1", {
      taxRegime: "simplificado",
    });

    expect(after.taxRegime).toBe("simplificado");
    expect(after.taxRegimeUpdatedAt).not.toBe(before?.taxRegimeUpdatedAt);
    // The certificate block survives a regime change untouched.
    expect(after.certificateUnreadable).toBeUndefined();
  });

  test("updateTaxRegime rejects when no issuer profile exists", async () => {
    const { service } = createService();
    await expectServiceError(
      service.updateTaxRegime("missing-account", { taxRegime: "normal" }),
      "issuer_not_found",
    );
  });

  test("uploadCertificate rejects when no issuer profile exists yet", async () => {    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });

    await expectServiceError(
      service.uploadCertificate("missing-account", {
        certificate: pkcs12,
        certificatePassword: password,
      }),
      "issuer_not_found",
    );
  });

  test("getIssuerProfile returns null for an account with no issuer", async () => {
    const { service } = createService();
    expect(await service.getIssuerProfile("missing-account")).toBeNull();
  });

  // One malformed stored row must degrade ITS certificate block only, not
  // take the whole response down. Onboarding rejects
  // unparseable containers, so reaching this state means a placeholder seed
  // row or a master-key rotation without a re-upload -- both worth serving.
  test("getIssuerProfile degrades to certificateUnreadable when the stored container no longer parses", async () => {
    const { service, fake } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    await fake.repository.updateIssuerCertificate("id-1", {
      certificateP12: new TextEncoder().encode("not a pkcs12 container"),
      certificatePassword: new TextEncoder().encode("irrelevant"),
      // A window is written even here. The point of the test is a container
      // that cannot be REOPENED, and a rotation always records the window it
      // parsed before storing -- so leaving these out would test a state the
      // real store cannot produce.
      certificateNotBefore: new Date(Date.now() - 60_000),
      certificateNotAfter: new Date(Date.now() + 365 * 24 * 3_600_000),
      certificateFingerprint: "cd".repeat(32),
    });

    const fetched = await service.getIssuerProfile("account-1");
    expect(fetched?.identification).toBe(VALID_IDENTIFICATION);
    expect(fetched?.certificate).toBeUndefined();
    expect(fetched?.certificateUnreadable).toBe(true);
  });

  test("rejects duplicate activity codes for the same issuer", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    await service.addActivity("account-1", {
      code: "620100",
      name: "Software development",
      isDefault: true,
    });

    await expectServiceError(
      service.addActivity("account-1", {
        code: "620100",
        name: "Duplicate",
        isDefault: false,
      }),
      "duplicate_activity_code",
    );

    expect(await service.listActivities("account-1")).toHaveLength(1);
  });

  test("recovers a race between the duplicate check and the insert for activities", async () => {
    const { service } = createServiceWithRacingInsert("insertActivity");
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    // The pre-check (`findActivityByCode`) sees no conflict, but the real
    // unique index on `(issuer_id, code)` rejects the insert anyway.
    await expectServiceError(
      service.addActivity("account-1", {
        code: "620100",
        name: "Software development",
        isDefault: true,
      }),
      "duplicate_activity_code",
    );
  });

  test("isolates Hacienda credentials per environment and never returns them", async () => {
    const { service, fake } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    const sandbox = await service.setEnvironmentCredential("account-1", {
      environment: "sandbox",
      haciendaUsername: "sandbox-user@stag.comprobanteselectronicos.go.cr",
      haciendaPassword: "sandbox-secret",
    });
    const production = await service.setEnvironmentCredential("account-1", {
      environment: "production",
      haciendaUsername: "prod-user@comprobanteselectronicos.go.cr",
      haciendaPassword: "production-secret",
    });

    expect(sandbox.environment).toBe("sandbox");
    expect(production.environment).toBe("production");
    expect(sandbox.id).not.toBe(production.id);
    expect(sandbox).not.toHaveProperty("haciendaPassword");
    expect(production).not.toHaveProperty("haciendaPassword");

    const issuer = fake.rawIssuer("account-1");
    if (!issuer) throw new Error("expected issuer");

    const storedSandbox = fake.rawEnvironmentCredential(issuer.id, "sandbox");
    const storedProduction = fake.rawEnvironmentCredential(
      issuer.id,
      "production",
    );
    if (!storedSandbox || !storedProduction) {
      throw new Error("expected both environment credentials to be stored");
    }

    // Each environment keeps its own username...
    expect(storedSandbox.haciendaUsername).not.toBe(
      storedProduction.haciendaUsername,
    );
    // ...and its own encrypted password, isolated from the other environment.
    expect(
      new TextDecoder().decode(
        await decryptCertificate(storedSandbox.haciendaPassword, masterKey),
      ),
    ).toBe("sandbox-secret");
    expect(
      new TextDecoder().decode(
        await decryptCertificate(
          storedProduction.haciendaPassword,
          masterKey,
        ),
      ),
    ).toBe("production-secret");
    expect(storedSandbox.haciendaPassword).not.toEqual(
      storedProduction.haciendaPassword,
    );
  });

  test("reports environment credential state without the password, configured or not", async () => {
    // Saved while the IdP was unreachable, so no verdict was recorded and
    // the state under test is the unverified one this assertion describes.
    const { service } = createService(unreachableAuthClient());
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    const haciendaPassword = "una-clave-que-no-debe-salir";
    await service.setEnvironmentCredential("account-1", {
      environment: "sandbox",
      haciendaUsername: "cpj-3-101-123456@stag.comprobanteselectronicos.go.cr",
      haciendaPassword,
    });

    const configured = await service.getEnvironmentCredentialState(
      "account-1",
      "sandbox",
    );
    expect(configured).toEqual({
      configured: true,
      haciendaUsername: "cpj-3-101-123456@stag.comprobanteselectronicos.go.cr",
      verification: null,
    });
    expect(configured).not.toHaveProperty("haciendaPassword");
    // The property that matters: a real, sealed password went into the
    // store for this environment, and none of its forms -- not the envelope
    // bytes, not a base64 fragment -- made it into the served state.
    expect(JSON.stringify(configured)).not.toContain(haciendaPassword);

    const unconfigured = await service.getEnvironmentCredentialState(
      "account-1",
      "production",
    );
    expect(unconfigured).toEqual({
      configured: false,
      haciendaUsername: null,
      verification: null,
    });
  });

  /**
   * Onboarding already stores an acceptance dated now, and verdicts are
   * monotonic, so a fixture standing in for a LATER observation has to be
   * dated later. A fixed past date would simply be dropped -- which is the
   * guard working, not the read under test failing.
   */
  const aLaterObservation = () => new Date(Date.now() + 60_000);

  test("reports an accepted verdict as the state's verification block", async () => {
    const { service, repository, issuerId } = await anOnboardedIssuer();
    const verifiedAt = aLaterObservation();

    await repository.recordCredentialVerification(issuerId, "sandbox", {
      verifiedAt,
      error: null,
    });

    const state = await service.getEnvironmentCredentialState(
      accountId,
      "sandbox",
    );

    expect(state.verification).toEqual({
      outcome: "accepted",
      verifiedAt: verifiedAt.toISOString(),
      detail: null,
    });
  });

  test("reports a rejected verdict with the text Hacienda answered", async () => {
    const { service, repository, issuerId } = await anOnboardedIssuer();
    const verifiedAt = aLaterObservation();

    await repository.recordCredentialVerification(issuerId, "sandbox", {
      verifiedAt,
      error: "Hacienda refused the credentials (401 invalid_grant)",
    });

    const state = await service.getEnvironmentCredentialState(
      accountId,
      "sandbox",
    );

    expect(state.verification).toEqual({
      outcome: "rejected",
      verifiedAt: verifiedAt.toISOString(),
      detail: "Hacienda refused the credentials (401 invalid_grant)",
    });
  });

  test("reports no verification at all for a credential never checked", async () => {
    const { service } = await anOnboardedIssuer({
      authClient: unreachableAuthClient(),
    });

    const state = await service.getEnvironmentCredentialState(
      accountId,
      "sandbox",
    );

    expect(state.verification).toBeNull();
  });

  test("rejects duplicate branch codes for the same issuer", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    await service.createBranch("account-1", { code: "001", name: "Main" });

    await expectServiceError(
      service.createBranch("account-1", { code: "001", name: "Duplicate" }),
      "duplicate_branch_code",
    );
  });

  test("recovers a race between the duplicate check and the insert for branches", async () => {
    const { service } = createServiceWithRacingInsert("insertBranch");
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    // The pre-check (`findBranchByCode`) sees no conflict, but the real
    // unique index on `(issuer_id, code)` rejects the insert anyway.
    await expectServiceError(
      service.createBranch("account-1", { code: "001", name: "Main" }),
      "duplicate_branch_code",
    );
  });

  test("rejects duplicate terminal codes within the same branch but allows reuse across branches", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    const branchA = await service.createBranch("account-1", {
      code: "001",
      name: "Main",
    });
    const branchB = await service.createBranch("account-1", {
      code: "002",
      name: "Secondary",
    });

    await service.createTerminal("account-1", branchA.id, {
      code: "01",
      name: "POS 1",
    });

    await expectServiceError(
      service.createTerminal("account-1", branchA.id, {
        code: "01",
        name: "Duplicate",
      }),
      "duplicate_terminal_code",
    );

    // Same terminal code on a different branch is fine: terminals are unique
    // per-branch, not per-issuer.
    const terminal = await service.createTerminal("account-1", branchB.id, {
      code: "01",
      name: "POS 1 at secondary branch",
    });
    expect(terminal.code).toBe("01");
  });

  test("recovers a race between the duplicate check and the insert for terminals", async () => {
    const { service } = createServiceWithRacingInsert("insertTerminal");
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });
    const branch = await service.createBranch("account-1", {
      code: "001",
      name: "Main",
    });

    // The pre-check (`findTerminalByCode`) sees no conflict, but the real
    // unique index on `(branch_id, code)` rejects the insert anyway.
    await expectServiceError(
      service.createTerminal("account-1", branch.id, {
        code: "01",
        name: "POS 1",
      }),
      "duplicate_terminal_code",
    );
  });

  test("rejects creating a terminal under a branch that does not belong to the issuer", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    await expectServiceError(
      service.createTerminal("account-1", "not-a-real-branch-id", {
        code: "01",
        name: "POS 1",
      }),
      "branch_not_found",
    );
  });
});

describe("listing issuers", () => {
  test("returns every issuer the account holds, with hasTerminal per issuer", async () => {
    const { service, fake } = createService();
    fake.setAllowance("account-1", 2);
    const first = generateTestCertificate({ identification: VALID_IDENTIFICATION });
    const second = generateTestCertificate({ identification: OTHER_IDENTIFICATION });
    const a = await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Primera S.A.",
      certificate: first.pkcs12,
      certificatePassword: first.password,
    });
    const b = await service.onboardIssuerProfile("account-1", {
      identification: OTHER_IDENTIFICATION,
      tradeName: "Segunda S.A.",
      certificate: second.pkcs12,
      certificatePassword: second.password,
    });
    const branch = await service.createBranch(
      "account-1",
      { code: "001", name: "Main" },
      a.id,
    );
    await service.createTerminal(
      "account-1",
      branch.id,
      { code: "01", name: "POS 1" },
      a.id,
    );

    const { issuers: summaries } = await service.listIssuers("account-1", "sandbox");

    expect(summaries.map((s) => s.id).sort()).toEqual([a.id, b.id].sort());
    const byId = Object.fromEntries(summaries.map((s) => [s.id, s.hasTerminal]));
    // A registered a terminal; B never did -- only the one with a real
    // terminal reports true.
    expect(byId[a.id]).toBe(true);
    expect(byId[b.id]).toBe(false);
  });

  test("answers an empty list, not a refusal, when the account holds none", async () => {
    const { service } = createService();

    const listing = await service.listIssuers("account-with-no-issuers", "sandbox");

    expect(listing.issuers).toEqual([]);
  });

  test("reports the account's stored allowance, not a recomputed one", async () => {
    // The allowance is read on every list because an operator can raise it
    // afterwards through the control plane. A caller that remembered the
    // number it saw at provisioning would show a ceiling that has moved --
    // hiding an onboarding the account is now entitled to. Seeded at 9, which
    // is neither the fake's default (1) nor a hosted deployment's 25, so a
    // hardcoded constant could not pass this.
    const { service, fake } = createService();
    fake.setAllowance("account-1", 9);

    const listing = await service.listIssuers("account-1", "sandbox");

    expect(listing.maxIssuers).toBe(9);
  });

  test("follows an allowance the control plane raises after provisioning", async () => {
    const { service, fake } = createService();
    fake.setAllowance("account-1", 2);
    expect((await service.listIssuers("account-1", "sandbox")).maxIssuers).toBe(2);

    fake.setAllowance("account-1", 11);

    expect((await service.listIssuers("account-1", "sandbox")).maxIssuers).toBe(11);
  });

  test("never returns another account's issuers", async () => {
    const { service } = createService();
    const mine = generateTestCertificate({ identification: VALID_IDENTIFICATION });
    const theirs = generateTestCertificate({ identification: OTHER_IDENTIFICATION });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Mía S.A.",
      certificate: mine.pkcs12,
      certificatePassword: mine.password,
    });
    await service.onboardIssuerProfile("account-2", {
      identification: OTHER_IDENTIFICATION,
      tradeName: "Ajena S.A.",
      certificate: theirs.pkcs12,
      certificatePassword: theirs.password,
    });

    const { issuers: summaries } = await service.listIssuers("account-1", "sandbox");

    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.identification).toBe(VALID_IDENTIFICATION);
  });

  test("hasCredentials is read for the environment asked about", async () => {
    // Terminals are shared across environments and credentials are not, so a
    // taxpayer configured only in sandbox must not read as credentialed in
    // production -- every document it filed there would fail at
    // authentication.
    const { service, repository, issuerId } = await anOnboardedIssuer();

    await repository.upsertEnvironmentCredential(issuerId, {
      environment: "sandbox",
      haciendaUsername: "cpj@stag",
      haciendaPassword: new Uint8Array([1, 2, 3]),
    });

    const sandbox = await service.listIssuers(accountId, "sandbox");
    const production = await service.listIssuers(accountId, "production");

    expect(sandbox.issuers[0]!.hasCredentials).toBe(true);
    expect(production.issuers[0]!.hasCredentials).toBe(false);
  });

  test("credentialStatus separates a stored credential from a working one", async () => {
    // `hasCredentials` answers "a row exists". After the fiscal worker began
    // recording rejections it meets while filing, that row can say Hacienda
    // refuses it -- and a caller computing readiness from `hasCredentials`
    // alone would show a green check over a credential the engine itself
    // knows is refused.
    const { service, repository, issuerId } = await anOnboardedIssuer();

    await repository.upsertEnvironmentCredential(issuerId, {
      environment: "sandbox",
      haciendaUsername: "cpj@stag",
      haciendaPassword: new Uint8Array([1, 2, 3]),
    });

    // Stored, never judged. This is the state that must NOT block: it means
    // we could not reach Hacienda, which is our uncertainty, not the
    // taxpayer's fault.
    const stored = await service.listIssuers(accountId, "sandbox");
    expect(stored.issuers[0]).toMatchObject({
      hasCredentials: true,
      credentialStatus: "unverified",
    });

    await repository.recordCredentialVerification(issuerId, "sandbox", {
      verifiedAt: new Date(Date.now() + 60_000),
      error: null,
    });
    expect(
      (await service.listIssuers(accountId, "sandbox")).issuers[0],
    ).toMatchObject({ credentialStatus: "accepted" });

    await repository.recordCredentialVerification(issuerId, "sandbox", {
      verifiedAt: new Date(Date.now() + 120_000),
      error: "Hacienda token request failed with status 401 (invalid_grant)",
    });
    const rejected = await service.listIssuers(accountId, "sandbox");
    expect(rejected.issuers[0]).toMatchObject({
      hasCredentials: true,
      credentialStatus: "rejected",
    });

    // No row at all in the other environment, and `absent` rather than any
    // of the three verdicts -- the field is total, so a caller never has to
    // consult `hasCredentials` to know what it is looking at.
    expect(
      (await service.listIssuers(accountId, "production")).issuers[0],
    ).toMatchObject({ hasCredentials: false, credentialStatus: "absent" });
  });

  /*
   * The certificate's validity window, on the listing.
   *
   * Expiry is refused at upload, so a caller could be forgiven for assuming a
   * stored certificate is a valid one. It is not: the check happens once, and
   * the window keeps moving afterwards. Every other readiness axis here would
   * still read green the morning a certificate lapses, while every filing dies
   * at signing -- so the window has to be reported, not merely enforced once.
   */
  test("reports the stored certificate's validity window", async () => {
    const { service } = createService();
    // Whole seconds: X.509 encodes UTCTime, so a millisecond set here would
    // not survive the round trip through the container and the assertion
    // would be testing forge's rounding rather than our plumbing.
    const notAfter = new Date(Math.floor((Date.now() + 30 * 24 * 3_600_000) / 1000) * 1000);
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
      notAfter,
    });

    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    const { issuers } = await service.listIssuers("account-1", "sandbox");

    expect(issuers[0]!.certificate?.notAfter).toBe(notAfter.toISOString());
    expect(issuers[0]!.certificate?.expired).toBe(false);
  });

  test("reports a certificate that lapsed after it was uploaded as expired", async () => {
    const { service, fake } = createService();
    // Seeded through the repository rather than through onboarding, because
    // onboarding REFUSES an expired certificate -- which is exactly why this
    // state can only be reached by time passing, and exactly why the listing
    // has to be able to express it.
    const stored = await fake.repository.insertIssuerProfileWithinAllowance({
      accountId: "account-1",
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificateP12: new Uint8Array([1, 2, 3]),
      certificatePassword: new Uint8Array([4, 5, 6]),
      certificateNotBefore: new Date(Date.now() - 400 * 24 * 3_600_000),
      certificateNotAfter: new Date(Date.now() - 24 * 3_600_000),
      certificateFingerprint: "ab".repeat(32),
    });
    expect(stored).not.toBeNull();

    const { issuers } = await service.listIssuers("account-1", "sandbox");

    expect(issuers[0]!.certificate?.expired).toBe(true);
  });

  test("reports no certificate window for a profile stored before it was recorded", async () => {
    const { service, fake } = createService();
    // Every profile onboarded before this feature existed. `null` is the only
    // honest answer -- the engine never observed the window -- and a caller
    // must not be able to mistake it for a certificate it has checked.
    const stored = await fake.repository.insertIssuerProfileWithinAllowance({
      accountId: "account-1",
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificateP12: new Uint8Array([1, 2, 3]),
      certificatePassword: new Uint8Array([4, 5, 6]),
    });
    expect(stored).not.toBeNull();

    const { issuers } = await service.listIssuers("account-1", "sandbox");

    expect(issuers[0]!.certificate).toBeNull();
  });
});

describe("issuer tax regime", () => {
  test("defaults a new issuer to the normal regime", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });

    const profile = await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    expect(profile.taxRegime).toBe("normal");
  });

  test("accepts an explicit simplificado regime", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });

    const profile = await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Empresa de Prueba S.A.",
      certificate: pkcs12,
      certificatePassword: password,
      taxRegime: "simplificado",
    });

    expect(profile.taxRegime).toBe("simplificado");
  });

  test("rejects an unknown regime", async () => {
    const { service } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });

    await expect(
      service.onboardIssuerProfile("account-1", {
        identification: VALID_IDENTIFICATION,
        tradeName: "Empresa de Prueba S.A.",
        certificate: pkcs12,
        certificatePassword: password,
        taxRegime: "not_a_regime",
      } as never),
    ).rejects.toThrow();
  });
});

describe("numbering sequences follow terminal registration", () => {
  /**
   * Nothing else in the API creates a `sequences` row, so a terminal without
   * one is a terminal that cannot issue: the first finalize fails with
   * `sequence_not_found` and the operator has to write SQL by hand.
   */
  async function withTerminal() {
    const { service, fake } = createService();
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Timbre",
      certificate: pkcs12,
      certificatePassword: password,
    });
    const branch = await service.createBranch("account-1", {
      code: "002",
      name: "Sucursal",
    });
    const terminal = await service.createTerminal("account-1", branch.id, {
      code: "00007",
      name: "Caja",
    });
    return { fake, terminal };
  }

  test("registering a terminal provisions its sequences", async () => {
    const { fake, terminal } = await withTerminal();

    expect(terminal.code).toBe("00007");
    expect(fake.provisionedSequences).toHaveLength(1);
    expect(fake.provisionedSequences[0]).toMatchObject({
      // Keyed by the BRANCH's code, not the terminal's — the two are
      // independent, and mixing them up numbers documents on the wrong line.
      branchCode: "002",
      terminalCode: "00007",
    });
  });

  test("still returns the created terminal to the caller", async () => {
    const { terminal } = await withTerminal();

    expect(terminal.id).toBeTruthy();
    expect(terminal.name).toBe("Caja");
  });
});

describe("the credential preflight", () => {
  const GOOD_PASSWORD = "la-clave-correcta";

  /**
   * A fake Hacienda IdP that mints a token for one password and refuses
   * every other one with 401, plus a switch that makes it unreachable. The
   * auth client wrapped around it is the REAL one: a fake client would
   * cache nothing, and the cache is exactly what this block exists to
   * prove is bypassed.
   */
  function anIdentityProvider() {
    let password = GOOD_PASSWORD;
    let reachable = true;
    let tokenRequests = 0;
    let refusal: { status: number; body: string } | null = null;

    const fetchImpl: HaciendaFetch = async (_url, init) => {
      tokenRequests += 1;
      if (!reachable) {
        throw new Error("connect ECONNREFUSED");
      }
      if (refusal !== null) {
        const answer = refusal;
        return { status: answer.status, text: async () => answer.body };
      }
      const sent = new URLSearchParams(init.body).get("password");
      if (sent !== password) {
        return {
          status: 401,
          text: async () => JSON.stringify({ error: "invalid_grant" }),
        };
      }
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            access_token: `token-${tokenRequests}`,
            expires_in: 300,
            refresh_token: "refresh",
            refresh_expires_in: 3600,
            token_type: "Bearer",
          }),
      };
    };

    return {
      client: createHaciendaAuthClient(
        {
          sandbox: {
            tokenUrl: "https://idp.test/rut-stag/token",
            clientId: "api-stag",
          },
          production: {
            tokenUrl: "https://idp.test/rut/token",
            clientId: "api-prod",
          },
        },
        { fetch: fetchImpl },
      ),
      changeStoredPassword(next: string) {
        password = next;
      },
      /** Answer every token request with one specific OAuth error instead. */
      refuseWith(status: number, error: string) {
        refusal = { status, body: JSON.stringify({ error }) };
      },
      /** Refuse with a body the client cannot read an error code out of. */
      refuseWithBody(status: number, body: string) {
        refusal = { status, body };
      },
      goDown() {
        reachable = false;
      },
      comeBack() {
        reachable = true;
      },
      get tokenRequests() {
        return tokenRequests;
      },
    };
  }

  test("a token cached before the password changed cannot report success", async () => {
    const idp = anIdentityProvider();
    const { service, repository, issuerId } = await anOnboardedIssuer({
      authClient: idp.client,
    });

    // A good save warms the cache under (sandbox, the username).
    const accepted = await service.setEnvironmentCredential(accountId, {
      environment: "sandbox",
      haciendaUsername: "cpj@stag",
      haciendaPassword: GOOD_PASSWORD,
    });
    expect(accepted.verification.outcome).toBe("accepted");

    // Hacienda's side of the password changes; the cached token is still
    // fresh and would still be handed back by `getAccessToken`.
    idp.changeStoredPassword("la-clave-nueva");

    const second = await service.setEnvironmentCredential(accountId, {
      environment: "sandbox",
      haciendaUsername: "cpj@stag",
      haciendaPassword: GOOD_PASSWORD,
    });

    expect(second.verification.outcome).toBe("rejected");
    expect(
      await repository.rawCredentialVerification(issuerId, "sandbox"),
    ).toMatchObject({ error: expect.any(String) });
  });

  test("an unreachable identity provider records no verdict", async () => {
    const idp = anIdentityProvider();
    const { service, repository, issuerId } = await anOnboardedIssuer({
      authClient: idp.client,
    });

    idp.goDown();
    const attempt = await service.setEnvironmentCredential(accountId, {
      environment: "sandbox",
      haciendaUsername: "cpj@stag",
      haciendaPassword: GOOD_PASSWORD,
    });

    expect(attempt.verification.outcome).toBe("unreachable");
    // Nothing was learned, so nothing is written -- in particular the
    // attempt is not filed as a rejection of credentials Hacienda never saw.
    expect(
      await repository.rawCredentialVerification(issuerId, "sandbox"),
    ).toBeNull();
  });

  test("a verified credential replaced while Hacienda is unreachable reads as never checked", async () => {
    const idp = anIdentityProvider();
    const { service } = await anOnboardedIssuer({ authClient: idp.client });

    await service.setEnvironmentCredential(accountId, {
      environment: "sandbox",
      haciendaUsername: "cpj@stag",
      haciendaPassword: GOOD_PASSWORD,
    });
    expect(
      (await service.getEnvironmentCredentialState(accountId, "sandbox"))
        .verification,
    ).toMatchObject({ outcome: "accepted" });

    // A different password is saved and the preflight cannot reach the IdP.
    idp.goDown();
    const attempt = await service.setEnvironmentCredential(accountId, {
      environment: "sandbox",
      haciendaUsername: "cpj@stag",
      haciendaPassword: "una-clave-distinta",
    });
    expect(attempt.verification.outcome).toBe("unreachable");

    // What the panel would render: never checked. Keeping the old
    // "accepted" here would show a green verdict for a secret nobody has
    // ever verified -- the exact failure this preflight exists to prevent.
    const state = await service.getEnvironmentCredentialState(
      accountId,
      "sandbox",
    );
    expect(state.configured).toBe(true);
    expect(state.verification).toBeNull();
  });

  test("an unreachable re-verification does not survive as a stale acceptance", async () => {
    const idp = anIdentityProvider();
    const { service } = await anOnboardedIssuer({ authClient: idp.client });

    await service.setEnvironmentCredential(accountId, {
      environment: "sandbox",
      haciendaUsername: "cpj@stag",
      haciendaPassword: GOOD_PASSWORD,
    });

    idp.goDown();
    await service.setEnvironmentCredential(accountId, {
      environment: "sandbox",
      haciendaUsername: "cpj@stag",
      haciendaPassword: GOOD_PASSWORD,
    });
    idp.comeBack();

    // The stored password is nonce-sealed, so no write can tell a re-save of
    // the same secret from a replacement. The safe reading of the ambiguity
    // is "unverified", never a verdict carried over from an earlier one.
    expect(
      (await service.getEnvironmentCredentialState(accountId, "sandbox"))
        .verification,
    ).toBeNull();
  });

  test("the credentials are stored even when Hacienda rejects them", async () => {
    const idp = anIdentityProvider();
    const { service, repository, issuerId } = await anOnboardedIssuer({
      authClient: idp.client,
    });

    const result = await service.setEnvironmentCredential(accountId, {
      environment: "sandbox",
      haciendaUsername: "cpj@stag",
      haciendaPassword: "la-clave-equivocada",
    });

    expect(result.verification.outcome).toBe("rejected");
    expect(
      await repository.rawEnvironmentCredential(issuerId, "sandbox"),
    ).not.toBeNull();
  });

  test("an identity provider that never answers times out as unreachable and stores nothing", async () => {
    // A transport that never resolves: the IdP accepted the connection and
    // then went quiet. Without the client's deadline this save would hold
    // the vendor's request open indefinitely -- Hacienda's availability
    // deciding whether credentials can be stored at all, which is the one
    // thing this feature promised not to do.
    const hangingFetch: HaciendaFetch = () =>
      new Promise<HaciendaHttpResponse>(() => {});
    const { service, repository, issuerId } = await anOnboardedIssuer({
      authClient: createHaciendaAuthClient(
        {
          sandbox: {
            tokenUrl: "https://idp.test/rut-stag/token",
            clientId: "api-stag",
          },
          production: {
            tokenUrl: "https://idp.test/rut/token",
            clientId: "api-prod",
          },
        },
        { fetch: hangingFetch, timeoutMs: 20 },
      ),
    });

    const attempt = await service.setEnvironmentCredential(accountId, {
      environment: "sandbox",
      haciendaUsername: "cpj@stag",
      haciendaPassword: GOOD_PASSWORD,
    });

    // A deadline says nothing about whether the credentials are valid.
    expect(attempt.verification.outcome).toBe("unreachable");
    expect(
      await repository.rawCredentialVerification(issuerId, "sandbox"),
    ).toBeNull();
    // ...and the save itself still succeeded: the credential is stored.
    expect(
      await repository.rawEnvironmentCredential(issuerId, "sandbox"),
    ).not.toBeNull();
  });

  describe("what the IdP's error code, not its status, decides", () => {
    /**
     * Keycloak answers a wrong password and a wrong `client_id` with the same
     * 401. Status alone therefore cannot tell "their credentials are wrong"
     * from "our request is wrong", which is why these three tests are about
     * the `error` field and not about the status line.
     */
    async function aRefusedSave(status: number, errorCode: string) {
      const idp = anIdentityProvider();
      const onboarded = await anOnboardedIssuer({ authClient: idp.client });
      idp.refuseWith(status, errorCode);
      const result = await onboarded.service.setEnvironmentCredential(
        accountId,
        {
          environment: "sandbox",
          haciendaUsername: "cpj@stag",
          haciendaPassword: GOOD_PASSWORD,
        },
      );
      return { ...onboarded, result };
    }

    test("a rejection's stored detail is capped, however much the IdP sent", async () => {
      const idp = anIdentityProvider();
      const { service, repository, issuerId } = await anOnboardedIssuer({
        authClient: idp.client,
      });
      // A misconfigured IdP answering `invalid_grant` with a megabyte of
      // padding: `verification_error` is an unbounded `text` column, so
      // without a cap this is written per credential and served back on
      // every read of the environment's state.
      idp.refuseWithBody(
        401,
        JSON.stringify({
          error: "invalid_grant",
          error_description: "x".repeat(200_000),
        }),
      );

      const result = await service.setEnvironmentCredential(accountId, {
        environment: "sandbox",
        haciendaUsername: "cpj@stag",
        haciendaPassword: GOOD_PASSWORD,
      });

      expect(result.verification.outcome).toBe("rejected");
      expect(result.verification.detail?.length).toBeLessThan(600);
      const stored = await repository.rawCredentialVerification(
        issuerId,
        "sandbox",
      );
      expect(stored?.error?.length).toBeLessThan(600);
      // Still diagnosable: the cap trims the padding, not the diagnosis.
      expect(stored?.error).toContain("invalid_grant");
    });

    test("invalid_grant is Hacienda judging the credentials, and is stored", async () => {
      const { result, repository, issuerId } = await aRefusedSave(
        401,
        "invalid_grant",
      );

      expect(result.verification.outcome).toBe("rejected");
      expect(
        await repository.rawCredentialVerification(issuerId, "sandbox"),
      ).toMatchObject({ error: expect.any(String) });
    });

    test("invalid_client is our misconfiguration, so the vendor is never told their credentials were refused", async () => {
      const logged = spyOn(console, "error").mockImplementation(() => {});
      try {
        const { result, repository, issuerId } = await aRefusedSave(
          401,
          "invalid_client",
        );

        // What the panel would say. A rejection here would send someone off
        // to re-check a username and password that were never judged.
        expect(result.verification.outcome).toBe("unreachable");
        // No verdict is filed. (The save's own upsert has already retired
        // any earlier one -- the point being asserted is that nothing new,
        // and in particular no rejection, was written in its place.)
        expect(
          await repository.rawCredentialVerification(issuerId, "sandbox"),
        ).toBeNull();

        // Silent to the customer, loud to us: this is the only place an
        // `invalid_client` is visible at all.
        expect(logged).toHaveBeenCalled();
        const [message, context] = logged.mock.calls[0] as [
          string,
          Record<string, unknown>,
        ];
        expect(message).toContain("Timbre's own token request");
        expect(context).toMatchObject({
          issuerId,
          environment: "sandbox",
          haciendaErrorCode: "invalid_client",
        });
      } finally {
        logged.mockRestore();
      }
    });

    test("an unrecognised error code is never turned into a rejection", async () => {
      const logged = spyOn(console, "error").mockImplementation(() => {});
      try {
        const { result, repository, issuerId } = await aRefusedSave(
          400,
          "una_cosa_nueva",
        );

        // Preferring "unsure" to "confidently wrong about the customer" is
        // what makes the code list above safe to be incomplete.
        expect(result.verification.outcome).toBe("unreachable");
        expect(
          await repository.rawCredentialVerification(issuerId, "sandbox"),
        ).toBeNull();

        // The code itself never reaches the log: it is copied verbatim from
        // the IdP body and, unlike the message, never passes through
        // `redactSecrets`.
        const [, context] = logged.mock.calls[0] as [
          string,
          Record<string, unknown>,
        ];
        expect(context).toMatchObject({ haciendaErrorCode: "unrecognised" });
      } finally {
        logged.mockRestore();
      }
    });

    test("a 401 carrying no error code is not the IdP speaking, and is never a rejection", async () => {
      const logged = spyOn(console, "error").mockImplementation(() => {});
      try {
        const idp = anIdentityProvider();
        const { service, repository, issuerId } = await anOnboardedIssuer({
          authClient: idp.client,
        });
        // Keycloak answers every failure with a JSON `{"error": ...}` body,
        // so a 401 returning HTML did not come from Keycloak: it is a WAF,
        // CDN or corporate proxy in front of it, which has judged nobody's
        // credentials. Status is not a fallback -- there is no fallback.
        idp.refuseWithBody(401, "<html>Unauthorized</html>");

        const result = await service.setEnvironmentCredential(accountId, {
          environment: "sandbox",
          haciendaUsername: "cpj@stag",
          haciendaPassword: GOOD_PASSWORD,
        });

        expect(result.verification.outcome).toBe("unreachable");
        expect(
          await repository.rawCredentialVerification(issuerId, "sandbox"),
        ).toBeNull();
        // The interposition is still visible to an operator.
        const [, context] = logged.mock.calls[0] as [
          string,
          Record<string, unknown>,
        ];
        expect(context).toMatchObject({
          haciendaErrorCode: "absent",
          status: 401,
        });
      } finally {
        logged.mockRestore();
      }
    });

    test("a code-less 5xx is an outage, not a misconfiguration, and is not logged", async () => {
      const logged = spyOn(console, "error").mockImplementation(() => {});
      try {
        const idp = anIdentityProvider();
        const { service, repository, issuerId } = await anOnboardedIssuer({
          authClient: idp.client,
        });
        // Hacienda's IdP (or its edge) is down. That is the same ordinary
        // weather as a refused connection, one hop further out, and it says
        // nothing about our request -- so the "Timbre's own token request"
        // line would both be noise for the length of the outage and name the
        // wrong party.
        idp.refuseWithBody(503, "<html>Service Unavailable</html>");

        const result = await service.setEnvironmentCredential(accountId, {
          environment: "sandbox",
          haciendaUsername: "cpj@stag",
          haciendaPassword: GOOD_PASSWORD,
        });

        expect(result.verification.outcome).toBe("unreachable");
        expect(
          await repository.rawCredentialVerification(issuerId, "sandbox"),
        ).toBeNull();
        expect(logged).not.toHaveBeenCalled();
      } finally {
        logged.mockRestore();
      }
    });
  });
});

/**
 * Deactivating a taxpayer is what lets a vendor whose client left free the
 * allowance slot that client occupied. Everything here is about the two ways
 * that can go wrong: an allowance that does not actually come back (or comes
 * back twice), and a taxpayer that loses something it must keep.
 */
describe("taxpayer deactivation", () => {
  /** Onboard `count` taxpayers under `account`, returning their ids in order. */
  async function onboardMany(
    service: ReturnType<typeof createService>["service"],
    account: string,
    count: number,
  ): Promise<string[]> {
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const identification =
        index % 2 === 0 ? VALID_IDENTIFICATION : OTHER_IDENTIFICATION;
      const { pkcs12, password } = generateTestCertificate({ identification });
      const profile = await service.onboardIssuerProfile(account, {
        identification,
        tradeName: `Taxpayer ${index + 1} S.A.`,
        certificate: pkcs12,
        certificatePassword: password,
      });
      ids.push(profile.id);
    }
    return ids;
  }

  test("deactivating frees the slot, so an account at its allowance can onboard again", async () => {
    // The whole point: without this, a vendor's cap ratchets upward for
    // clients they no longer serve and only an operator can move it back.
    const { service } = createService();
    const [first] = await onboardMany(service, "account-1", 1);

    const { pkcs12, password } = generateTestCertificate({
      identification: OTHER_IDENTIFICATION,
    });
    const replacement = {
      identification: OTHER_IDENTIFICATION,
      tradeName: "Cliente nuevo S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    };
    await expectServiceError(
      service.onboardIssuerProfile("account-1", replacement),
      "issuer_limit_reached",
    );

    const deactivated = await service.setIssuerActive("account-1", first!, false);
    expect(deactivated.active).toBe(false);

    const onboarded = await service.onboardIssuerProfile("account-1", replacement);
    expect(onboarded.id).not.toBe(first);
  });

  test("reactivating re-checks the allowance and is refused once the freed slot has been taken", async () => {
    // A vendor at their cap deactivates A to make room for B. Reactivating A
    // must not let them hold both -- reactivation is an onboarding as far as
    // the allowance is concerned.
    const { service } = createService();
    const [a] = await onboardMany(service, "account-1", 1);
    await service.setIssuerActive("account-1", a!, false);

    const { pkcs12, password } = generateTestCertificate({
      identification: OTHER_IDENTIFICATION,
    });
    await service.onboardIssuerProfile("account-1", {
      identification: OTHER_IDENTIFICATION,
      tradeName: "Cliente B S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });

    await expectServiceError(
      service.setIssuerActive("account-1", a!, true),
      "issuer_limit_reached",
    );
  });

  test("reactivating succeeds once room is made again", async () => {
    // The refusal above must be about the allowance, not about reactivation
    // being impossible: free a slot and the same call goes through.
    const { service, fake } = createService();
    fake.setAllowance("account-1", 2);
    const [a, b] = await onboardMany(service, "account-1", 2);

    await service.setIssuerActive("account-1", a!, false);
    const { pkcs12, password } = generateTestCertificate({
      identification: VALID_IDENTIFICATION,
    });
    await service.onboardIssuerProfile("account-1", {
      identification: VALID_IDENTIFICATION,
      tradeName: "Cliente C S.A.",
      certificate: pkcs12,
      certificatePassword: password,
    });
    await expectServiceError(
      service.setIssuerActive("account-1", a!, true),
      "issuer_limit_reached",
    );

    await service.setIssuerActive("account-1", b!, false);
    const reactivated = await service.setIssuerActive("account-1", a!, true);
    expect(reactivated.id).toBe(a!);
    expect(reactivated.active).toBe(true);
  });

  test("re-asserting active on a taxpayer that already holds its slot is never refused", async () => {
    // It occupies the slot it is being asked to keep. Counting it against
    // itself would refuse a no-op, which is how an idempotent panel control
    // ends up unable to press its own button twice.
    const { service } = createService();
    const [only] = await onboardMany(service, "account-1", 1);

    const result = await service.setIssuerActive("account-1", only!, true);
    expect(result.active).toBe(true);
  });

  test("a deactivated taxpayer stays in the listing, reported as inactive", async () => {
    // It has to be findable to be brought back, and it explains why the
    // vendor's count is what it is.
    const { service, fake } = createService();
    fake.setAllowance("account-1", 2);
    const [a, b] = await onboardMany(service, "account-1", 2);

    await service.setIssuerActive("account-1", a!, false);

    const listing = await service.listIssuers("account-1", "sandbox");
    expect(listing.issuers.map((issuer) => issuer.id).sort()).toEqual(
      [a!, b!].sort(),
    );
    expect(listing.issuers.find((issuer) => issuer.id === a)?.active).toBe(false);
    expect(listing.issuers.find((issuer) => issuer.id === b)?.active).toBe(true);
    // The allowance itself never moves; only what counts against it does.
    expect(listing.maxIssuers).toBe(2);
  });

  test("deactivating and reactivating provisions no numbering sequence and removes none", async () => {
    // The one change here that could be a fiscal defect rather than an
    // inconvenience. `sequences` is keyed on (issuer, environment, branch,
    // terminal, docType); if a deactivation dropped those rows, a reactivated
    // taxpayer would restart its consecutives at 1 and the gapless-numbering
    // requirement would be broken. `invoices/repository.integration.test.ts`
    // proves the surviving counter against a real Postgres; this pins the
    // service never asking for one to be touched in the first place.
    const { service, fake } = createService();
    const [only] = await onboardMany(service, "account-1", 1);
    const branch = await service.createBranch(
      "account-1",
      { code: "001", name: "Casa Matriz" },
      only!,
    );
    await service.createTerminal(
      "account-1",
      branch.id,
      { code: "00001", name: "POS" },
      only!,
    );

    const provisionedBefore = [...fake.provisionedSequences];
    expect(provisionedBefore).toHaveLength(1);

    await service.setIssuerActive("account-1", only!, false);
    await service.setIssuerActive("account-1", only!, true);

    expect(fake.provisionedSequences).toEqual(provisionedBefore);
  });

  test("deactivating keeps the taxpayer's branches and terminals", async () => {
    // Deletion would orphan fiscal records the taxpayer is legally required to
    // keep, and would make reactivation a re-onboarding rather than a state
    // change.
    const { service } = createService();
    const [only] = await onboardMany(service, "account-1", 1);
    const branch = await service.createBranch(
      "account-1",
      { code: "001", name: "Casa Matriz" },
      only!,
    );
    await service.createTerminal(
      "account-1",
      branch.id,
      { code: "00001", name: "POS" },
      only!,
    );

    await service.setIssuerActive("account-1", only!, false);

    expect(await service.listBranches("account-1", only!)).toHaveLength(1);
    expect(
      await service.listTerminals("account-1", branch.id, only!),
    ).toHaveLength(1);
  });

  test("an issuerId from ANOTHER account cannot be deactivated", async () => {
    // The id alone must never be enough to silence another tenant's taxpayer.
    const { service } = createService();
    const [mine] = await onboardMany(service, "account-1", 1);
    await onboardMany(service, "account-2", 1);

    await expectServiceError(
      service.setIssuerActive("account-2", mine!, false),
      "issuer_not_found",
    );

    // And it really was left alone.
    const listing = await service.listIssuers("account-1", "sandbox");
    expect(listing.issuers[0]?.active).toBe(true);
  });

  test("an unknown issuerId is refused rather than resolved to the account's only taxpayer", async () => {
    // This operation decides whether a taxpayer can file; a fallback to "the
    // one issuer" would silence a company the caller never named.
    const { service } = createService();
    await onboardMany(service, "account-1", 1);

    await expectServiceError(
      service.setIssuerActive("account-1", "id-does-not-exist", false),
      "issuer_not_found",
    );
  });
});
