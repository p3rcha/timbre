import { expect, test } from "bun:test";
import { createDataStore } from "./client";

test("exposes the data store contract routes depend on", () => {
  // A minimal fake satisfies the Drizzle query builder surface createDataStore
  // touches without requiring a live database connection.
  const store = createDataStore({} as never);

  expect(typeof store.findIssuerTaxProfile).toBe("function");
  expect(typeof store.findProjectByApiKeyHash).toBe("function");
  expect(typeof store.touchApiKeyUse).toBe("function");
  expect(typeof store.resolveAccountIdForProject).toBe("function");
});
