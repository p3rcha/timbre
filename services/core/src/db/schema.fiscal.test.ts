import { describe, expect, test } from "bun:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import * as schema from "./schema";

function indexColumnNames(index: ReturnType<typeof getTableConfig>["indexes"][number]) {
  return index.config.columns.map((column) =>
    "name" in column ? column.name : undefined,
  );
}

function hasUniqueIndexOn(
  table: Parameters<typeof getTableConfig>[0],
  columnNames: string[],
) {
  const config = getTableConfig(table);
  return config.indexes.some(
    (index) =>
      index.config.unique &&
      indexColumnNames(index).join(",") === columnNames.join(","),
  );
}

function columnNames(table: Parameters<typeof getTableConfig>[0]) {
  return getTableConfig(table).columns.map((column) => column.name);
}

function foreignKeyTargets(table: Parameters<typeof getTableConfig>[0]) {
  return getTableConfig(table).foreignKeys.map((fk) => {
    const reference = fk.reference();
    return {
      columns: reference.columns.map((column) => column.name),
      foreignTable: getTableConfig(reference.foreignTable).name,
      foreignColumns: reference.foreignColumns.map((column) => column.name),
    };
  });
}

describe("fiscal account and issuer schema", () => {
  test("removes the 'both' allowed-environment option", () => {
    expect(Object.keys(schema)).not.toContain("allowedEnvironmentEnum");
    expect(schema.environmentEnum.enumValues).toEqual([
      "sandbox",
      "production",
    ]);
  });

  test("an account owns as many issuer profiles as its allowance permits", () => {
    expect(getTableConfig(schema.accounts).name).toBe("accounts");
    expect(getTableConfig(schema.issuerProfiles).name).toBe(
      "issuer_profiles",
    );
    expect(columnNames(schema.issuerProfiles)).toEqual(
      expect.arrayContaining([
        "account_id",
        "identification",
        "trade_name",
        "certificate_p12",
        "certificate_password",
        "active",
      ]),
    );
    // NOT unique any more: an account may hold several taxpayers -- a gestoría
    // or an ERP issuing for its clients. The bound is `accounts.max_issuers`,
    // enforced by the service and by a row-locked insert, not by the schema.
    //
    // This is safe because `findIssuerTaxProfile` joins an issuer to the
    // calling project THROUGH the account, so a project still cannot name an
    // issuer that is not its own.
    expect(hasUniqueIndexOn(schema.issuerProfiles, ["account_id"])).toBe(false);
    expect(columnNames(schema.accounts)).toEqual(
      expect.arrayContaining(["max_issuers"]),
    );
    expect(foreignKeyTargets(schema.issuerProfiles)).toEqual(
      expect.arrayContaining([
        {
          columns: ["account_id"],
          foreignTable: "accounts",
          foreignColumns: ["id"],
        },
      ]),
    );
  });

  test("projects are pinned to exactly one fixed environment", () => {
    const projectColumns = columnNames(schema.projects);
    expect(projectColumns).toContain("environment");
    expect(projectColumns).not.toContain("allowed_environment");
    expect(projectColumns).not.toContain("api_key_hash");
    expect(projectColumns).toContain("account_id");

    expect(foreignKeyTargets(schema.projects)).toEqual(
      expect.arrayContaining([
        {
          columns: ["account_id"],
          foreignTable: "accounts",
          foreignColumns: ["id"],
        },
      ]),
    );
  });

  test("API keys are separately revocable entities", () => {
    expect(getTableConfig(schema.apiKeys).name).toBe("api_keys");
    expect(columnNames(schema.apiKeys)).toEqual(
      expect.arrayContaining(["project_id", "key_hash", "revoked_at"]),
    );
    expect(hasUniqueIndexOn(schema.apiKeys, ["key_hash"])).toBe(true);
    expect(foreignKeyTargets(schema.apiKeys)).toEqual(
      expect.arrayContaining([
        {
          columns: ["project_id"],
          foreignTable: "projects",
          foreignColumns: ["id"],
        },
      ]),
    );
  });

  test("issuer environment credentials are isolated per environment", () => {
    expect(getTableConfig(schema.issuerEnvironmentCredentials).name).toBe(
      "issuer_environment_credentials",
    );
    expect(columnNames(schema.issuerEnvironmentCredentials)).toEqual(
      expect.arrayContaining([
        "issuer_id",
        "environment",
        "hacienda_username",
        "hacienda_password",
      ]),
    );
    expect(
      hasUniqueIndexOn(schema.issuerEnvironmentCredentials, [
        "issuer_id",
        "environment",
      ]),
    ).toBe(true);
    expect(foreignKeyTargets(schema.issuerEnvironmentCredentials)).toEqual(
      expect.arrayContaining([
        {
          columns: ["issuer_id"],
          foreignTable: "issuer_profiles",
          foreignColumns: ["id"],
        },
      ]),
    );
  });

  test("issuer activities are first-class and unique per issuer", () => {
    expect(getTableConfig(schema.issuerActivities).name).toBe(
      "issuer_activities",
    );
    expect(columnNames(schema.issuerActivities)).toEqual(
      expect.arrayContaining(["issuer_id", "code", "name"]),
    );
    expect(
      hasUniqueIndexOn(schema.issuerActivities, ["issuer_id", "code"]),
    ).toBe(true);
  });

  test("branches are first-class and unique per issuer", () => {
    expect(getTableConfig(schema.branches).name).toBe("branches");
    expect(columnNames(schema.branches)).toEqual(
      expect.arrayContaining(["issuer_id", "code", "name"]),
    );
    expect(hasUniqueIndexOn(schema.branches, ["issuer_id", "code"])).toBe(
      true,
    );
  });

  test("terminals are first-class and unique per branch", () => {
    expect(getTableConfig(schema.terminals).name).toBe("terminals");
    expect(columnNames(schema.terminals)).toEqual(
      expect.arrayContaining(["branch_id", "code", "name"]),
    );
    expect(hasUniqueIndexOn(schema.terminals, ["branch_id", "code"])).toBe(
      true,
    );
    expect(foreignKeyTargets(schema.terminals)).toEqual(
      expect.arrayContaining([
        {
          columns: ["branch_id"],
          foreignTable: "branches",
          foreignColumns: ["id"],
        },
      ]),
    );
  });

  test("sequences enforce uniqueness per issuer, environment, branch, terminal, and document type", () => {
    expect(getTableConfig(schema.sequences).name).toBe("sequences");
    expect(columnNames(schema.sequences)).toEqual(
      expect.arrayContaining([
        "issuer_id",
        "environment",
        "branch_code",
        "terminal_code",
        "document_type",
        "next_consecutive_number",
      ]),
    );
    expect(
      hasUniqueIndexOn(schema.sequences, [
        "issuer_id",
        "environment",
        "branch_code",
        "terminal_code",
        "document_type",
      ]),
    ).toBe(true);
    expect(foreignKeyTargets(schema.sequences)).toEqual(
      expect.arrayContaining([
        {
          columns: ["issuer_id"],
          foreignTable: "issuer_profiles",
          foreignColumns: ["id"],
        },
      ]),
    );
  });
});
