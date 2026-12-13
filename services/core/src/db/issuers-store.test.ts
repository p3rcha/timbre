import { expect, test } from "bun:test";
import { createIssuersStore } from "./issuers-store";

test("exposes the issuer repository contract the service depends on", () => {
  // A minimal fake satisfies the Drizzle query builder surface
  // createIssuersStore touches without requiring a live database connection.
  const store = createIssuersStore({} as never);

  expect(typeof store.insertIssuerProfile).toBe("function");
  expect(typeof store.findIssuerProfileByAccountId).toBe("function");
  expect(typeof store.updateIssuerCertificate).toBe("function");
  expect(typeof store.findActivityByCode).toBe("function");
  expect(typeof store.insertActivity).toBe("function");
  expect(typeof store.listActivities).toBe("function");
  expect(typeof store.upsertEnvironmentCredential).toBe("function");
  expect(typeof store.findBranchByCode).toBe("function");
  expect(typeof store.insertBranch).toBe("function");
  expect(typeof store.findBranchById).toBe("function");
  expect(typeof store.findTerminalByCode).toBe("function");
  expect(typeof store.insertTerminal).toBe("function");
  expect(typeof store.listIssuerIdsWithTerminal).toBe("function");
  expect(typeof store.listCredentialVerdicts).toBe("function");
});
