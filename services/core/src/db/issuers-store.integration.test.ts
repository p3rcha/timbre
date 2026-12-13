import { describe, expect, test } from "bun:test";
import { and, asc, eq, inArray } from "drizzle-orm";
import forge from "node-forge";
import { PeculiarSignatureProvider } from "../fiscal/signature/signature-provider";
import { createIssuerService, IssuerServiceError } from "../issuers/service";
import { acceptingAuthClient } from "../testing/offline-auth-client";
import { rejectionOf } from "../testing/expect-rejection";
import { createDatabase } from "./client";
import { createIssuersStore } from "./issuers-store";

import { localMasterKeyProvider } from "../lib/key-provider";import {
  accounts,
  branches,
  issuerActivities,
  issuerBranding,
  issuerEnvironmentCredentials,
  issuerProfiles,
  sequences,
  terminals,
} from "./schema";

const accountId = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaa1";
const raceAccountId = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaa2";
const brandingAccountId = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaa3";

/**
 * A minimal self-signed PKCS#12 with a Costa Rica-style identification RDN
 * (see `issuers/service.ts`'s `IDENTIFICATION_RDN_PATTERN`), just enough to
 * pass `onboardIssuerProfile`'s certificate validation for this integration
 * test. `issuers/service.test.ts` owns the full fixture-generation coverage;
 * this is only here to drive a real onboarding through the real repository.
 */
function generateTestP12(identification: string, password: string): Uint8Array {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 24 * 3_600_000);
  const attrs: forge.pki.CertificateField[] = [
    { name: "commonName", value: "Issuer Store Integration Issuer" },
    { type: "2.5.4.5", value: identification } as forge.pki.CertificateField,
    { name: "countryName", value: "CR" },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, cert, password, {
    algorithm: "3des",
  });
  const der = forge.asn1.toDer(p12Asn1).getBytes();
  return Uint8Array.from(der, (c) => c.charCodeAt(0));
}

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" ? describe : describe.skip;

describeDatabase(
  "issuer repository database integration (requires existing migrations to be applied)",
  () => {
    test("updateIssuerTaxRegime replaces the regime and stamps the change time via real SQL", async () => {
      const databaseUrl = process.env.DATABASE_URL;
      if (!databaseUrl) {
        throw new Error(
          "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
        );
      }

      const database = createDatabase(databaseUrl);
      const store = createIssuersStore(database.db);
      const accountId = crypto.randomUUID();

      try {
        await database.db
          .insert(accounts)
          .values({ id: accountId, name: "Regime Update IT Account" });
        const onboarded = await store.insertIssuerProfile({
          accountId,
          identification: "3101123456",
          tradeName: "Regime Update IT",
          certificateP12: new Uint8Array([1]),
          certificatePassword: new Uint8Array([2]),
        });

        await Bun.sleep(5);
        const updated = await store.updateIssuerTaxRegime(
          onboarded.id,
          "simplificado",
        );

        expect(updated?.taxRegime).toBe("simplificado");
        expect(updated?.taxRegimeUpdatedAt.getTime()).toBeGreaterThan(
          onboarded.taxRegimeUpdatedAt.getTime(),
        );
      } finally {
        await database.db
          .delete(issuerProfiles)
          .where(eq(issuerProfiles.accountId, accountId));
        await database.close();
      }
    });

    test("round-trips text-column secrets and enforces environment-credential isolation via a real Postgres upsert", async () => {
      const databaseUrl = process.env.DATABASE_URL;
      if (!databaseUrl) {
        throw new Error(
          "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
        );
      }

      const database = createDatabase(databaseUrl);
      const store = createIssuersStore(database.db);

      // Cleanup is keyed off `accountId` (fixed) rather than the issuer's own
      // id, which is server-generated (`defaultRandom()`) and only known
      // after insertion.
      const cleanup = async () => {
        const [existingIssuer] = await database.db
          .select({ id: issuerProfiles.id })
          .from(issuerProfiles)
          .where(eq(issuerProfiles.accountId, accountId))
          .limit(1);
        if (existingIssuer) {
          const issuerBranches = await database.db
            .select({ id: branches.id })
            .from(branches)
            .where(eq(branches.issuerId, existingIssuer.id));
          const branchIds = issuerBranches.map((row) => row.id);
          if (branchIds.length > 0) {
            await database.db
              .delete(terminals)
              .where(inArray(terminals.branchId, branchIds));
          }
          await database.db
            .delete(branches)
            .where(eq(branches.issuerId, existingIssuer.id));
          await database.db
            .delete(issuerEnvironmentCredentials)
            .where(eq(issuerEnvironmentCredentials.issuerId, existingIssuer.id));
          await database.db
            .delete(issuerActivities)
            .where(eq(issuerActivities.issuerId, existingIssuer.id));
        }
        await database.db
          .delete(issuerProfiles)
          .where(eq(issuerProfiles.accountId, accountId));
        await database.db
          .delete(accounts)
          .where(inArray(accounts.id, [accountId]));
      };

      try {
        await cleanup();
        await database.db
          .insert(accounts)
          .values({ id: accountId, name: "Issuer Store Integration Account" });

        // 1. `certificate_password` is a `text` column; the encrypted envelope
        // bytes must survive a real Postgres round trip through the base64
        // boundary encoding, not just an in-memory fake.
        const certificateP12 = crypto.getRandomValues(new Uint8Array(32));
        const certificatePassword = crypto.getRandomValues(new Uint8Array(16));
        const inserted = await store.insertIssuerProfile({
          accountId,
          identification: "3101999999",
          tradeName: "Issuer Store Integration Issuer",
          certificateP12,
          certificatePassword,
        });
        expect(inserted.id).toBeTruthy();

        const found = await store.findIssuerProfileByAccountId(accountId);
        expect(found?.certificateP12).toEqual(certificateP12);
        expect(found?.certificatePassword).toEqual(certificatePassword);

        // 2. Environment credentials are unique per (issuerId, environment);
        // upserting the same environment twice updates in place rather than
        // creating a second row, and each environment stores independently.
        const sandboxPassword = new TextEncoder().encode("sandbox-secret");
        const productionPassword = new TextEncoder().encode("production-secret");

        const firstSandbox = await store.upsertEnvironmentCredential(
          inserted.id,
          {
            environment: "sandbox",
            haciendaUsername: "sandbox-user",
            haciendaPassword: sandboxPassword,
          },
        );
        const updatedSandbox = await store.upsertEnvironmentCredential(
          inserted.id,
          {
            environment: "sandbox",
            haciendaUsername: "sandbox-user-renamed",
            haciendaPassword: sandboxPassword,
          },
        );
        const production = await store.upsertEnvironmentCredential(
          inserted.id,
          {
            environment: "production",
            haciendaUsername: "production-user",
            haciendaPassword: productionPassword,
          },
        );

        // Same row updated in place (same id), not a duplicate.
        expect(updatedSandbox.id).toBe(firstSandbox.id);
        expect(updatedSandbox.haciendaUsername).toBe("sandbox-user-renamed");
        // Production is a distinct row from sandbox.
        expect(production.id).not.toBe(updatedSandbox.id);

        // 2b. A verdict must not outlive the secret it described. This rule
        // lives entirely in the real `onConflictDoUpdate.set` clause, so it
        // is asserted against real SQL: a rename of `verified_at` /
        // `verification_error`, or an edit that drops them from the `set`,
        // would leave every service test passing against the in-memory fake
        // while production quietly kept serving a green "accepted" for a
        // password nobody has ever verified.
        await store.recordCredentialVerification(inserted.id, "sandbox", {
          verifiedAt: new Date("2026-08-29T10:00:00.000Z"),
          error: null,
        });
        const accepted = await store.findEnvironmentCredentialState(
          inserted.id,
          "sandbox",
        );
        expect(accepted).toMatchObject({
          verificationError: null,
        });
        expect(accepted?.verifiedAt).toBeInstanceOf(Date);

        await store.upsertEnvironmentCredential(inserted.id, {
          environment: "sandbox",
          haciendaUsername: "sandbox-user-renamed",
          // A different password: the row's verdict describes the old one.
          haciendaPassword: new TextEncoder().encode("a-new-sandbox-secret"),
        });
        const afterReplacement = await store.findEnvironmentCredentialState(
          inserted.id,
          "sandbox",
        );
        expect(afterReplacement).toEqual({
          haciendaUsername: "sandbox-user-renamed",
          verifiedAt: null,
          verificationError: null,
        });

        // 2c. Verdicts are monotonic. Two writers reach this row and nothing
        // orders them: the fiscal worker's refused token request at T, the
        // taxpayer's repair and the save's `accepted` at T+2s, the worker's
        // write landing at T+3s. A blind last-write-wins UPDATE would restore
        // `rejected` for a password that no longer exists -- and since only
        // the save path writes an acceptance, the row would stay red until
        // the taxpayer saved again. The guard lives in real SQL, so it is
        // asserted against real SQL.
        const newer = new Date("2026-08-29T11:00:00.000Z");
        const older = new Date("2026-08-29T10:59:00.000Z");
        await store.recordCredentialVerification(inserted.id, "sandbox", {
          verifiedAt: newer,
          error: null,
        });
        await store.recordCredentialVerification(inserted.id, "sandbox", {
          verifiedAt: older,
          error: "a refusal observed before the acceptance above",
        });
        expect(
          await store.findEnvironmentCredentialState(inserted.id, "sandbox"),
        ).toMatchObject({ verifiedAt: newer, verificationError: null });

        // 2d. A rejection can be withdrawn, and withdrawing it is a no-op on
        // a row that is not accusing anybody -- which is what lets the worker
        // call it on the accepting path of every filing. Without this the
        // engine could make a durable claim about a customer and never take
        // it back: only a credential save writes an acceptance.
        await store.recordCredentialVerification(inserted.id, "sandbox", {
          verifiedAt: new Date("2026-08-29T12:00:00.000Z"),
          error: "Hacienda token request failed with status 401 (invalid_grant)",
        });
        const clearedAt = new Date("2026-08-29T12:05:00.000Z");
        await store.clearCredentialRejection(inserted.id, "sandbox", clearedAt);
        expect(
          await store.findEnvironmentCredentialState(inserted.id, "sandbox"),
        ).toMatchObject({ verifiedAt: clearedAt, verificationError: null });

        // Now that nothing is stored against the taxpayer, a second
        // withdrawal must not move `verified_at` at all.
        await store.clearCredentialRejection(
          inserted.id,
          "sandbox",
          new Date("2026-08-29T12:10:00.000Z"),
        );
        expect(
          await store.findEnvironmentCredentialState(inserted.id, "sandbox"),
        ).toMatchObject({ verifiedAt: clearedAt });

        // And a stale withdrawal cannot undo a fresher rejection.
        const freshRejection = new Date("2026-08-29T13:00:00.000Z");
        await store.recordCredentialVerification(inserted.id, "sandbox", {
          verifiedAt: freshRejection,
          error: "Hacienda token request failed with status 401 (invalid_grant)",
        });
        await store.clearCredentialRejection(
          inserted.id,
          "sandbox",
          new Date("2026-08-29T12:59:00.000Z"),
        );
        expect(
          await store.findEnvironmentCredentialState(inserted.id, "sandbox"),
        ).toMatchObject({ verifiedAt: freshRejection });
        expect(
          (await store.findEnvironmentCredentialState(inserted.id, "sandbox"))
            ?.verificationError,
        ).toContain("invalid_grant");

        // Left clean for the assertions further down this test.
        await store.clearCredentialRejection(
          inserted.id,
          "sandbox",
          new Date("2026-08-29T14:00:00.000Z"),
        );

        // 3. Branches/terminals: duplicate branch code for the same issuer is
        // rejected at the database level by the unique index.
        const branch = await store.insertBranch(inserted.id, {
          code: "001",
          name: "Main",
        });
        expect(await store.findBranchByCode(inserted.id, "001")).toBe(true);
        // `rejectionOf` rather than `.rejects.toThrow()`: that matcher never
        // settles against a real `PostgresError` and hangs the whole gated
        // file. See `testing/expect-rejection.ts`.
        expect(
          await rejectionOf(
            database.db.insert(branches).values({
              issuerId: inserted.id,
              code: "001",
              name: "Duplicate",
            }),
          ),
        ).toBeInstanceOf(Error);

        const terminal = await store.insertTerminal(branch.id, {
          code: "01",
          name: "POS 1",
        });
        expect(terminal.code).toBe("01");
        expect(await store.findTerminalByCode(branch.id, "01")).toBe(true);
      } finally {
        await cleanup();
        await database.close();
      }
    });

    test("listIssuerIdsWithTerminal reports only issuers with a real terminal, batched across several issuers in one call", async () => {
      const databaseUrl = process.env.DATABASE_URL;
      if (!databaseUrl) {
        throw new Error(
          "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
        );
      }

      const database = createDatabase(databaseUrl);
      const store = createIssuersStore(database.db);
      const terminalLookupAccountId = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaa4";

      const cleanup = async () => {
        const issuersForAccount = await database.db
          .select({ id: issuerProfiles.id })
          .from(issuerProfiles)
          .where(eq(issuerProfiles.accountId, terminalLookupAccountId));
        const issuerIds = issuersForAccount.map((row) => row.id);
        if (issuerIds.length > 0) {
          const issuerBranches = await database.db
            .select({ id: branches.id })
            .from(branches)
            .where(inArray(branches.issuerId, issuerIds));
          const branchIds = issuerBranches.map((row) => row.id);
          if (branchIds.length > 0) {
            await database.db
              .delete(terminals)
              .where(inArray(terminals.branchId, branchIds));
          }
          await database.db
            .delete(branches)
            .where(inArray(branches.issuerId, issuerIds));
        }
        await database.db
          .delete(issuerProfiles)
          .where(eq(issuerProfiles.accountId, terminalLookupAccountId));
        await database.db
          .delete(accounts)
          .where(inArray(accounts.id, [terminalLookupAccountId]));
      };

      try {
        await cleanup();
        await database.db.insert(accounts).values({
          id: terminalLookupAccountId,
          name: "Terminal Lookup Integration Account",
        });

        // Three issuers, three different states -- the join has to tell them
        // apart, not just report "this account has a terminal somewhere".
        const noBranch = await store.insertIssuerProfile({
          accountId: terminalLookupAccountId,
          identification: "3101444401",
          tradeName: "Sin Sucursal",
          certificateP12: new Uint8Array([1]),
          certificatePassword: new Uint8Array([2]),
        });
        const branchNoTerminal = await store.insertIssuerProfile({
          accountId: terminalLookupAccountId,
          identification: "3101444402",
          tradeName: "Sucursal Sin Terminal",
          certificateP12: new Uint8Array([1]),
          certificatePassword: new Uint8Array([2]),
        });
        const withTerminal = await store.insertIssuerProfile({
          accountId: terminalLookupAccountId,
          identification: "3101444403",
          tradeName: "Con Terminal",
          certificateP12: new Uint8Array([1]),
          certificatePassword: new Uint8Array([2]),
        });

        await store.insertBranch(branchNoTerminal.id, { code: "001", name: "Main" });
        const readyBranch = await store.insertBranch(withTerminal.id, {
          code: "001",
          name: "Main",
        });
        await store.insertTerminal(readyBranch.id, { code: "01", name: "POS 1" });

        // One call, three issuers: the batching itself is what is under test,
        // not merely that a single lookup works.
        const withTerminals = await store.listIssuerIdsWithTerminal([
          noBranch.id,
          branchNoTerminal.id,
          withTerminal.id,
        ]);

        expect(withTerminals).toEqual([withTerminal.id]);

        // An empty input must never reach the database as `IN ()` -- some
        // dialects reject it outright, others silently match nothing for the
        // wrong reason. Either way this must resolve to an empty result, not
        // throw.
        expect(await store.listIssuerIdsWithTerminal([])).toEqual([]);
      } finally {
        await cleanup();
        await database.close();
      }
    });

    test("listCredentialVerdicts answers per environment, so a sandbox-only issuer is absent from the production answer", async () => {
      const databaseUrl = process.env.DATABASE_URL;
      if (!databaseUrl) {
        throw new Error(
          "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
        );
      }

      const database = createDatabase(databaseUrl);
      const store = createIssuersStore(database.db);
      const credentialLookupAccountId = "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaa5";

      const cleanup = async () => {
        const issuersForAccount = await database.db
          .select({ id: issuerProfiles.id })
          .from(issuerProfiles)
          .where(eq(issuerProfiles.accountId, credentialLookupAccountId));
        const issuerIds = issuersForAccount.map((row) => row.id);
        if (issuerIds.length > 0) {
          await database.db
            .delete(issuerEnvironmentCredentials)
            .where(inArray(issuerEnvironmentCredentials.issuerId, issuerIds));
        }
        await database.db
          .delete(issuerProfiles)
          .where(eq(issuerProfiles.accountId, credentialLookupAccountId));
        await database.db
          .delete(accounts)
          .where(inArray(accounts.id, [credentialLookupAccountId]));
      };

      try {
        await cleanup();
        await database.db.insert(accounts).values({
          id: credentialLookupAccountId,
          name: "Credential Lookup Integration Account",
        });

        // Three issuers, three credential states. The middle one is the whole
        // reason this method is environment-scoped: branches and terminals are
        // shared across environments while credentials are not, so a taxpayer
        // configured in sandbox and then activated for production would
        // otherwise read as credentialed in an environment it has never
        // authenticated against.
        const noCredential = await store.insertIssuerProfile({
          accountId: credentialLookupAccountId,
          identification: "3101555501",
          tradeName: "Sin Credenciales",
          certificateP12: new Uint8Array([1]),
          certificatePassword: new Uint8Array([2]),
        });
        const sandboxOnly = await store.insertIssuerProfile({
          accountId: credentialLookupAccountId,
          identification: "3101555502",
          tradeName: "Solo Sandbox",
          certificateP12: new Uint8Array([1]),
          certificatePassword: new Uint8Array([2]),
        });
        const productionReady = await store.insertIssuerProfile({
          accountId: credentialLookupAccountId,
          identification: "3101555503",
          tradeName: "Con Produccion",
          certificateP12: new Uint8Array([1]),
          certificatePassword: new Uint8Array([2]),
        });

        await store.upsertEnvironmentCredential(sandboxOnly.id, {
          environment: "sandbox",
          haciendaUsername: "cpj-3-101-555502@stag.comprobanteselectronicos.go.cr",
          haciendaPassword: new Uint8Array([9, 9, 9]),
        });
        await store.upsertEnvironmentCredential(productionReady.id, {
          environment: "production",
          haciendaUsername: "cpj-3-101-555503@prod.comprobanteselectronicos.go.cr",
          haciendaPassword: new Uint8Array([8, 8, 8]),
        });

        const allIds = [noCredential.id, sandboxOnly.id, productionReady.id];

        // One call, three issuers: the batching itself is under test, not
        // merely that a single lookup works.
        expect(
          (await store.listCredentialVerdicts(allIds, "sandbox")).map(
            (verdict) => verdict.issuerId,
          ),
        ).toEqual([sandboxOnly.id]);
        // The case the whole task exists for: a credential in the OTHER
        // environment must not count here.
        expect(
          (await store.listCredentialVerdicts(allIds, "production")).map(
            (verdict) => verdict.issuerId,
          ),
        ).toEqual([productionReady.id]);

        // The verdict columns ride along on that same query -- a freshly
        // stored credential has never been judged, which is what lets the
        // listing tell "stored" apart from "accepted".
        expect(
          await store.listCredentialVerdicts([sandboxOnly.id], "sandbox"),
        ).toEqual([
          {
            issuerId: sandboxOnly.id,
            verifiedAt: null,
            verificationError: null,
          },
        ]);

        await store.recordCredentialVerification(sandboxOnly.id, "sandbox", {
          verifiedAt: new Date("2026-08-29T10:00:00.000Z"),
          error: "Hacienda token request failed with status 401 (invalid_grant)",
        });
        const [judged] = await store.listCredentialVerdicts(
          [sandboxOnly.id],
          "sandbox",
        );
        expect(judged?.verificationError).toContain("invalid_grant");

        // Same `IN ()` guard as `listIssuerIdsWithTerminal`: an account with no
        // issuers must resolve to an empty result without reaching the database.
        expect(await store.listCredentialVerdicts([], "sandbox")).toEqual([]);
      } finally {
        await cleanup();
        await database.close();
      }
    });

    test("service.createBranch maps a real Postgres unique-violation race to a clean error, not a raw exception", async () => {
      const databaseUrl = process.env.DATABASE_URL;
      if (!databaseUrl) {
        throw new Error(
          "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
        );
      }

      const database = createDatabase(databaseUrl);
      const store = createIssuersStore(database.db);
      const service = createIssuerService({
        repository: store,
        signatureProvider: new PeculiarSignatureProvider(),
        keyProvider: localMasterKeyProvider(
          crypto.getRandomValues(new Uint8Array(32)),
        ),
        // This test is about Postgres, not Hacienda. The shared offline
        // client is the only kind a test may construct the service with --
        // see `testing/offline-auth-client.ts` for why a real one hangs a
        // gated suite that nobody is watching.
        authClient: acceptingAuthClient(),
      });

      const cleanup = async () => {
        const [existingIssuer] = await database.db
          .select({ id: issuerProfiles.id })
          .from(issuerProfiles)
          .where(eq(issuerProfiles.accountId, raceAccountId))
          .limit(1);
        if (existingIssuer) {
          await database.db
            .delete(branches)
            .where(eq(branches.issuerId, existingIssuer.id));
        }
        await database.db
          .delete(issuerProfiles)
          .where(eq(issuerProfiles.accountId, raceAccountId));
        await database.db
          .delete(accounts)
          .where(inArray(accounts.id, [raceAccountId]));
      };

      try {
        await cleanup();
        await database.db.insert(accounts).values({
          id: raceAccountId,
          name: "Issuer Store Race Integration Account",
        });

        const identification = "3101888888";
        await service.onboardIssuerProfile(raceAccountId, {
          identification,
          tradeName: "Issuer Store Race Integration Issuer",
          certificate: generateTestP12(identification, "race-test-password"),
          certificatePassword: "race-test-password",
        });

        // Fire two concurrent `createBranch` calls for the same code without
        // awaiting either first. Against a real network round trip to
        // Postgres, both `findBranchByCode` pre-checks resolve to "no
        // conflict" before either insert lands, so one insert wins and the
        // other collides with the real `branches_issuer_id_code_unique`
        // index -- a genuine TOCTOU race, not a simulated one. The loser must
        // surface a clean `IssuerServiceError`, not a raw Postgres exception.
        const [first, second] = await Promise.allSettled([
          service.createBranch(raceAccountId, { code: "001", name: "Branch A" }),
          service.createBranch(raceAccountId, { code: "001", name: "Branch B" }),
        ]);

        const outcomes = [first, second];
        const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
        const rejected = outcomes.filter((o) => o.status === "rejected");

        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);

        const rejectedResult = rejected[0];
        if (!rejectedResult) {
          throw new Error("Expected exactly one rejected createBranch call");
        }
        expect(rejectedResult.reason).toBeInstanceOf(IssuerServiceError);
        expect((rejectedResult.reason as IssuerServiceError).code).toBe(
          "duplicate_branch_code",
        );
      } finally {
        await cleanup();
        await database.close();
      }
    });

    test("upsertBranding writes real bytea/text columns, never selects the logo back, and a second write updates rather than duplicates", async () => {
      const databaseUrl = process.env.DATABASE_URL;
      if (!databaseUrl) {
        throw new Error(
          "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
        );
      }

      const database = createDatabase(databaseUrl);
      const store = createIssuersStore(database.db);

      const cleanup = async () => {
        await database.db
          .delete(issuerProfiles)
          .where(eq(issuerProfiles.accountId, brandingAccountId));
        await database.db
          .delete(accounts)
          .where(inArray(accounts.id, [brandingAccountId]));
      };

      try {
        await cleanup();
        await database.db.insert(accounts).values({
          id: brandingAccountId,
          name: "Branding Store Integration Account",
        });
        const issuer = await store.insertIssuerProfile({
          accountId: brandingAccountId,
          identification: "3101777777",
          tradeName: "Branding Store Integration Issuer",
          certificateP12: new Uint8Array([1]),
          certificatePassword: new Uint8Array([2]),
        });

        // No branding row exists yet -- getBranding is null, not an error.
        expect(await store.getBranding(issuer.id)).toBeNull();

        const logo = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
        const first = await store.upsertBranding(issuer.id, {
          logo,
          logoContentType: "image/png",
          logoSha256: "deadbeef",
          accentColor: "#1B4D3E",
          contactPhone: "8888-8888",
        });

        // The returned shape has no `logo` key at all -- `brandingSelection`
        // never selects the column, so there is no bytes field to assert is
        // absent; this pins that at the object-shape level too.
        expect(first).not.toHaveProperty("logo");
        expect(first.logoContentType).toBe("image/png");
        expect(first.logoSha256).toBe("deadbeef");
        expect(first.accentColor).toBe("#1B4D3E");
        expect(first.contactPhone).toBe("8888-8888");
        expect(first.contactEmail).toBeNull();

        // A second write that only touches the accent colour must preserve
        // the logo metadata set by the first write (the `ON CONFLICT ... SET
        // column = issuer_branding.column` self-reference for every field
        // left `undefined`), not just leave the row present.
        const second = await store.upsertBranding(issuer.id, {
          accentColor: "#000000",
        });
        expect(second.accentColor).toBe("#000000");
        expect(second.logoContentType).toBe("image/png");
        expect(second.logoSha256).toBe("deadbeef");
        expect(second.contactPhone).toBe("8888-8888");

        // Real bytea round trip: the column holds the exact bytes written,
        // even though `brandingSelection` never reads them back through the
        // repository's own methods.
        const [rawRow] = await database.db
          .select({ logo: issuerBranding.logo })
          .from(issuerBranding)
          .where(eq(issuerBranding.issuerProfileId, issuer.id));
        expect(rawRow?.logo).toEqual(logo);

        // The layout options: a fresh row reads the column defaults (no
        // code column, no QR), and each option survives a write that does
        // not name it -- the same keep/replace/clear contract as the rest.
        expect(second.showLineCodes).toBe(false);
        expect(second.qrEnabled).toBe(false);
        expect(second.headerStyle).toBeNull();

        const third = await store.upsertBranding(issuer.id, {
          headerStyle: "minimal",
          logoPosition: "center",
          footerNote: "Gracias por su compra",
          paymentInstructions: "SINPE Móvil 8888-8888",
          showLineCodes: true,
          qrEnabled: true,
        });
        expect(third).toMatchObject({
          headerStyle: "minimal",
          logoPosition: "center",
          footerNote: "Gracias por su compra",
          paymentInstructions: "SINPE Móvil 8888-8888",
          showLineCodes: true,
          qrEnabled: true,
          accentColor: "#000000",
        });

        const fourth = await store.upsertBranding(issuer.id, {
          footerNote: null,
          qrEnabled: false,
        });
        expect(fourth.footerNote).toBeNull();
        expect(fourth.qrEnabled).toBe(false);
        expect(fourth.paymentInstructions).toBe("SINPE Móvil 8888-8888");
        expect(fourth.showLineCodes).toBe(true);

        // Exactly one row for this issuer -- the second write updated the
        // first rather than inserting alongside it.
        const rows = await database.db
          .select({ issuerProfileId: issuerBranding.issuerProfileId })
          .from(issuerBranding)
          .where(eq(issuerBranding.issuerProfileId, issuer.id));
        expect(rows).toHaveLength(1);
      } finally {
        await cleanup();
        await database.close();
      }
    });

    /**
     * The allowance is enforced twice: optimistically in the service, and
     * definitively inside this conditional insert. Only the second one is
     * true under concurrency, so only the second one is worth proving against
     * a real Postgres -- and if it counted stored rows rather than ACTIVE
     * ones, a vendor whose client left would never get their slot back.
     */
    test("the conditional insert counts active profiles, so a deactivation really frees a slot", async () => {
      const databaseUrl = process.env.DATABASE_URL;
      if (!databaseUrl) {
        throw new Error(
          "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
        );
      }

      const database = createDatabase(databaseUrl);
      const store = createIssuersStore(database.db);
      const account = crypto.randomUUID();

      try {
        // maxIssuers defaults to 1, so this account is at its cap after one.
        await database.db
          .insert(accounts)
          .values({ id: account, name: "Deactivation Allowance IT" });
        const first = await store.insertIssuerProfileWithinAllowance({
          accountId: account,
          identification: "3101123456",
          tradeName: "Cliente que se va",
          certificateP12: new Uint8Array([1]),
          certificatePassword: new Uint8Array([2]),
        });
        expect(first).not.toBeNull();

        const refusedAtCap = await store.insertIssuerProfileWithinAllowance({
          accountId: account,
          identification: "3101987654",
          tradeName: "Cliente nuevo",
          certificateP12: new Uint8Array([1]),
          certificatePassword: new Uint8Array([2]),
        });
        expect(refusedAtCap).toBeNull();

        const deactivated = await store.deactivateIssuerProfile(
          account,
          first!.id,
        );
        expect(deactivated?.active).toBe(false);

        const admitted = await store.insertIssuerProfileWithinAllowance({
          accountId: account,
          identification: "3101987654",
          tradeName: "Cliente nuevo",
          certificateP12: new Uint8Array([1]),
          certificatePassword: new Uint8Array([2]),
        });
        expect(admitted).not.toBeNull();
        expect(admitted!.id).not.toBe(first!.id);

        // Reactivating the first would put the account over its allowance,
        // which is the whole reason reactivation re-checks it.
        expect(
          await store.activateIssuerProfileWithinAllowance(account, first!.id),
        ).toBeNull();

        // And the row is still there, still inactive -- refused, not deleted.
        const held = await store.listIssuerProfilesByAccountId(account);
        expect(held).toHaveLength(2);
        expect(held.find((row) => row.id === first!.id)?.active).toBe(false);
      } finally {
        await database.db
          .delete(issuerProfiles)
          .where(eq(issuerProfiles.accountId, account));
        await database.db.delete(accounts).where(eq(accounts.id, account));
        await database.close();
      }
    });

    /**
     * The one change in this feature that could be a FISCAL defect rather than
     * an inconvenience.
     *
     * `sequences` is keyed on (issuer, environment, branch, terminal,
     * docType) and consecutive numbering is legally gapless. If deactivating a
     * taxpayer removed its sequence rows -- or its branches and terminals,
     * whose codes are half that key -- a reactivated taxpayer would start
     * counting from 1 again over numbers it has already filed.
     * `invoices/repository.integration.test.ts` proves the counter itself
     * survives a real file/deactivate/reactivate/file cycle; this proves the
     * rows do, including the counter's stored value.
     */
    test("deactivating deletes nothing: branches, terminals and sequence counters all survive", async () => {
      const databaseUrl = process.env.DATABASE_URL;
      if (!databaseUrl) {
        throw new Error(
          "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
        );
      }

      const database = createDatabase(databaseUrl);
      const store = createIssuersStore(database.db);
      const account = crypto.randomUUID();
      let issuerId: string | undefined;

      try {
        await database.db
          .insert(accounts)
          .values({ id: account, name: "Deactivation Survival IT" });
        const issuer = await store.insertIssuerProfile({
          accountId: account,
          identification: "3101123456",
          tradeName: "Cliente que vuelve",
          certificateP12: new Uint8Array([1]),
          certificatePassword: new Uint8Array([2]),
        });
        issuerId = issuer.id;
        const branch = await store.insertBranch(issuer.id, {
          code: "001",
          name: "Casa Matriz",
        });
        await store.insertTerminal(branch.id, { code: "00001", name: "POS" });
        await store.ensureSequences({
          issuerId: issuer.id,
          branchCode: "001",
          terminalCode: "00001",
        });

        // Advance one counter, so a row that was silently recreated at its
        // default would be distinguishable from the row that survived.
        await database.db
          .update(sequences)
          .set({ nextConsecutiveNumber: 42 })
          .where(
            and(
              eq(sequences.issuerId, issuer.id),
              eq(sequences.environment, "sandbox"),
              eq(sequences.branchCode, "001"),
              eq(sequences.terminalCode, "00001"),
              eq(sequences.documentType, "FE"),
            ),
          );
        const before = await database.db
          .select({
            environment: sequences.environment,
            documentType: sequences.documentType,
            next: sequences.nextConsecutiveNumber,
          })
          .from(sequences)
          .where(eq(sequences.issuerId, issuer.id))
          .orderBy(
            asc(sequences.environment),
            asc(sequences.documentType),
          );
        expect(before.length).toBeGreaterThan(0);

        await store.deactivateIssuerProfile(account, issuer.id);
        const reactivated = await store.activateIssuerProfileWithinAllowance(
          account,
          issuer.id,
        );
        expect(reactivated?.active).toBe(true);

        const after = await database.db
          .select({
            environment: sequences.environment,
            documentType: sequences.documentType,
            next: sequences.nextConsecutiveNumber,
          })
          .from(sequences)
          .where(eq(sequences.issuerId, issuer.id))
          .orderBy(
            asc(sequences.environment),
            asc(sequences.documentType),
          );
        expect(after).toEqual(before);

        expect(await store.listBranches(issuer.id)).toHaveLength(1);
        expect(await store.listTerminals(branch.id)).toHaveLength(1);
      } finally {
        if (issuerId) {
          await database.db
            .delete(sequences)
            .where(eq(sequences.issuerId, issuerId));
          const issuerBranches = await database.db
            .select({ id: branches.id })
            .from(branches)
            .where(eq(branches.issuerId, issuerId));
          const branchIds = issuerBranches.map((row) => row.id);
          if (branchIds.length > 0) {
            await database.db
              .delete(terminals)
              .where(inArray(terminals.branchId, branchIds));
          }
          await database.db
            .delete(branches)
            .where(eq(branches.issuerId, issuerId));
        }
        await database.db
          .delete(issuerProfiles)
          .where(eq(issuerProfiles.accountId, account));
        await database.db.delete(accounts).where(eq(accounts.id, account));
        await database.close();
      }
    });

    /**
     * Scoping, on the one operation whose misuse silences a company: an
     * issuer id belonging to somebody else must not be reachable just because
     * the caller knows it.
     */
    test("deactivation is scoped by account: another tenant's issuer id reaches nothing", async () => {
      const databaseUrl = process.env.DATABASE_URL;
      if (!databaseUrl) {
        throw new Error(
          "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
        );
      }

      const database = createDatabase(databaseUrl);
      const store = createIssuersStore(database.db);
      const mineAccount = crypto.randomUUID();
      const theirsAccount = crypto.randomUUID();

      try {
        await database.db.insert(accounts).values([
          { id: mineAccount, name: "Deactivation Scope IT (mine)" },
          { id: theirsAccount, name: "Deactivation Scope IT (theirs)" },
        ]);
        const theirs = await store.insertIssuerProfile({
          accountId: theirsAccount,
          identification: "3101987654",
          tradeName: "Ajena S.A.",
          certificateP12: new Uint8Array([1]),
          certificatePassword: new Uint8Array([2]),
        });

        expect(
          await store.deactivateIssuerProfile(mineAccount, theirs.id),
        ).toBeNull();
        expect(
          await store.activateIssuerProfileWithinAllowance(
            mineAccount,
            theirs.id,
          ),
        ).toBeNull();

        const untouched = await store.findIssuerProfileById(theirs.id);
        expect(untouched?.active).toBe(true);
      } finally {
        await database.db
          .delete(issuerProfiles)
          .where(
            inArray(issuerProfiles.accountId, [mineAccount, theirsAccount]),
          );
        await database.db
          .delete(accounts)
          .where(inArray(accounts.id, [mineAccount, theirsAccount]));
        await database.close();
      }
    });

  },
);
