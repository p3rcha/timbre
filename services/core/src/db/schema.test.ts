import { expect, test } from "bun:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import { issuerProfiles, projects } from "./schema";

test("defines the required English database tables", () => {
  expect(getTableConfig(projects).name).toBe("projects");
  expect(getTableConfig(issuerProfiles).name).toBe("issuer_profiles");
});
