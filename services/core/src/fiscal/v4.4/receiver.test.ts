import { describe, expect, test } from "bun:test";
import type { RegistryCheckResult } from "../../hacienda/registry-client";
import {
  hasPlausibleIdentificacionFormat,
  validateReceiver,
  type ReceiverRegistryClient,
  type ReceiverValidationPolicy,
} from "./receiver";

function stubRegistryClient(
  impl: (identification: string) => Promise<RegistryCheckResult>,
): ReceiverRegistryClient {
  return { lookup: impl };
}

function registryResult(
  overrides: Partial<RegistryCheckResult> = {},
): RegistryCheckResult {
  return {
    status: "valid",
    source: "registry",
    checkedAt: "2026-07-22T12:00:00.000Z",
    ...overrides,
  };
}

describe("hasPlausibleIdentificacionFormat", () => {
  test("accepts a 9-digit physical-person-style numero", () => {
    expect(hasPlausibleIdentificacionFormat("112345678")).toBeTrue();
  });

  test("accepts a 10-digit legal-entity-style numero", () => {
    expect(hasPlausibleIdentificacionFormat("3101123456")).toBeTrue();
  });

  test("accepts a 11-12 digit DIMEX-style numero", () => {
    expect(hasPlausibleIdentificacionFormat("155812345678")).toBeTrue();
  });

  test("accepts an alphanumeric legal-entity numero (April-2026 rule)", () => {
    expect(hasPlausibleIdentificacionFormat("AB12345678")).toBeTrue();
  });

  test("rejects an empty numero", () => {
    expect(hasPlausibleIdentificacionFormat("")).toBeFalse();
  });

  test("rejects a numero longer than 20 characters", () => {
    expect(hasPlausibleIdentificacionFormat("1".repeat(21))).toBeFalse();
  });

  test("rejects a numero with non-alphanumeric characters", () => {
    expect(hasPlausibleIdentificacionFormat("310-112-3456")).toBeFalse();
  });
});

describe("validateReceiver", () => {
  const registryClient = stubRegistryClient(async () => registryResult());

  test("rejects a structurally invalid identificacion before ever calling the registry", async () => {
    let called = false;
    const client = stubRegistryClient(async () => {
      called = true;
      return registryResult();
    });

    const result = await validateReceiver(
      { tipo: "01", numero: "not valid!" },
      "required",
      client,
    );

    expect(result.status).toBe("invalid");
    expect(result.source).toBe("local");
    expect(result.warning).toBeString();
    expect(called).toBeFalse();
  });

  test("rejects an unknown Tipo code before calling the registry", async () => {
    const result = await validateReceiver(
      { tipo: "07", numero: "112345678" },
      "required",
      registryClient,
    );

    expect(result.status).toBe("invalid");
    expect(result.source).toBe("local");
  });

  describe("policy: disabled", () => {
    test("never calls the registry and reports 'unknown' from the local path", async () => {
      let called = false;
      const client = stubRegistryClient(async () => {
        called = true;
        return registryResult();
      });

      const result = await validateReceiver(
        { tipo: "02", numero: "3101123456" },
        "disabled",
        client,
      );

      expect(called).toBeFalse();
      expect(result.status).toBe("unknown");
      expect(result.source).toBe("local");
      expect(result.warning).toBeString();
    });
  });

  describe("policy: required", () => {
    const policy: ReceiverValidationPolicy = "required";

    test("passes through a 'valid' registry result", async () => {
      const client = stubRegistryClient(async () =>
        registryResult({ status: "valid", source: "cache" }),
      );

      const result = await validateReceiver(
        { tipo: "02", numero: "3101123456" },
        policy,
        client,
      );

      expect(result.status).toBe("valid");
      expect(result.source).toBe("cache");
      expect(result.warning).toBeUndefined();
    });

    test("passes through a definitive 'invalid' registry result (rejected, no warning needed)", async () => {
      const client = stubRegistryClient(async () =>
        registryResult({ status: "invalid" }),
      );

      const result = await validateReceiver(
        { tipo: "02", numero: "3101123456" },
        policy,
        client,
      );

      expect(result.status).toBe("invalid");
    });

    test("surfaces a registry timeout as 'unknown' -- the caller must treat this as rejected under 'required'", async () => {
      const client = stubRegistryClient(async () =>
        registryResult({ status: "unknown" }),
      );

      const result = await validateReceiver(
        { tipo: "02", numero: "3101123456" },
        policy,
        client,
      );

      expect(result.status).toBe("unknown");
      expect(result.warning).toBeString();
    });
  });

  describe("policy: best_effort", () => {
    const policy: ReceiverValidationPolicy = "best_effort";

    test("passes through a 'valid' registry result", async () => {
      const client = stubRegistryClient(async () =>
        registryResult({ status: "valid" }),
      );

      const result = await validateReceiver(
        { tipo: "02", numero: "3101123456" },
        policy,
        client,
      );

      expect(result.status).toBe("valid");
      expect(result.warning).toBeUndefined();
    });

    test("still reports a definitive 'invalid' registry result (only transient failures are forgiven)", async () => {
      const client = stubRegistryClient(async () =>
        registryResult({ status: "invalid" }),
      );

      const result = await validateReceiver(
        { tipo: "02", numero: "3101123456" },
        policy,
        client,
      );

      expect(result.status).toBe("invalid");
    });

    test("proceeds with a warning (not a rejection) when the registry times out / is unreachable", async () => {
      const client = stubRegistryClient(async () =>
        registryResult({ status: "unknown", source: "registry" }),
      );

      const result = await validateReceiver(
        { tipo: "02", numero: "3101123456" },
        policy,
        client,
      );

      expect(result.status).toBe("unknown");
      expect(result.source).toBe("registry");
      expect(result.warning).toBeString();
      expect(result.warning?.length).toBeGreaterThan(0);
    });
  });

  test("checkedAt is always an ISO timestamp", async () => {
    const result = await validateReceiver(
      { tipo: "02", numero: "3101123456" },
      "disabled",
      registryClient,
    );

    expect(() => new Date(result.checkedAt).toISOString()).not.toThrow();
  });
});
