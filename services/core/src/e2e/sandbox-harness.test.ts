import { describe, expect, test } from "bun:test";

import { electronicInvoiceV44InputSchema } from "../fiscal/v4.4/invoice-schema";
import { deriveSaleLines } from "../invoices/quote-service";
import { assembleSaleDocument } from "../invoices/service";
import {
  REQUIRED_SANDBOX_VARIABLES,
  describeMissingCredentials,
  documentIdentification,
  documentIdentificationForType,
  isSandboxAcceptanceEnabled,
  resolveSandboxCredentials,
  resolveSandboxGate,
  type SandboxCredentials,
  type SandboxFileReader,
} from "./sandbox-credentials";
import {
  ACCEPTANCE_CABYS_CODES,
  personalizeSandboxInvoice,
  responseExcerpt,
} from "./sandbox-harness";

/**
 * The parts of the acceptance gate that are testable WITHOUT real credentials:
 * credential resolution, the skip report, and fixture personalization. The
 * remaining behaviour is, by definition, the live sandbox run itself.
 *
 * The property these tests exist to pin down is that no code path here can leak
 * a secret: the skip report names variables and paths only, and the personalized
 * document carries the issuer's public identity and nothing else.
 */

const CERTIFICATE_PIN = "super-secret-pin";
const CATALOG_VERSION = "f0f0f0f0-0000-4000-8000-000000000003";
const HACIENDA_PASSWORD = "super-secret-password";

function reader(files: Record<string, string | Uint8Array>): SandboxFileReader {
  return {
    async exists(path) {
      return path in files;
    },
    async readBytes(path) {
      const value = files[path];
      return typeof value === "string" ? new TextEncoder().encode(value) : value!;
    },
    async readText(path) {
      const value = files[path];
      return typeof value === "string"
        ? value.trim()
        : new TextDecoder().decode(value!).trim();
    },
  };
}

const FILES = {
  "/secrets/cert.p12": new Uint8Array([1, 2, 3, 4]),
  // Trailing newlines are what a mounted file actually looks like.
  "/secrets/pin": `${CERTIFICATE_PIN}\n`,
  "/secrets/username": "3101123456\n",
  "/secrets/password": `${HACIENDA_PASSWORD}\n`,
};

function environment(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    TIMBRE_SANDBOX_CERTIFICATE_PATH: "/secrets/cert.p12",
    TIMBRE_SANDBOX_CERTIFICATE_PIN_PATH: "/secrets/pin",
    TIMBRE_SANDBOX_USERNAME_PATH: "/secrets/username",
    TIMBRE_SANDBOX_PASSWORD_PATH: "/secrets/password",
    TIMBRE_SANDBOX_ISSUER_IDENTIFICATION: "3101123456",
    TIMBRE_SANDBOX_ACTIVITY_CODE: "620100",
    ...overrides,
  };
}

async function credentials(
  overrides: Record<string, string | undefined> = {},
): Promise<SandboxCredentials> {
  const resolution = await resolveSandboxCredentials(
    environment(overrides),
    reader(FILES),
  );
  if (!resolution.available) {
    throw new Error(`expected credentials: ${resolution.missing.join(", ")}`);
  }
  return resolution.credentials;
}

describe("resolveSandboxCredentials", () => {
  test("loads every mounted secret and trims the file contents", async () => {
    const resolved = await credentials();

    expect(resolved.certificate).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(resolved.certificatePin).toBe(CERTIFICATE_PIN);
    expect(resolved.haciendaUsername).toBe("3101123456");
    expect(resolved.haciendaPassword).toBe(HACIENDA_PASSWORD);
    expect(resolved.activityCode).toBe("620100");
  });

  test("defaults the receiver to the issuer, so the gate needs no second taxpayer", async () => {
    const resolved = await credentials();

    expect(resolved.receiverIdentification).toBe("3101123456");
    expect(resolved.receiverIdentificationType).toBe("02");
    expect(resolved.issuerName).toBe("Timbre Sandbox Acceptance");
  });

  test("honours explicit issuer, receiver and email overrides", async () => {
    const resolved = await credentials({
      TIMBRE_SANDBOX_ISSUER_IDENTIFICATION_TYPE: "01",
      TIMBRE_SANDBOX_ISSUER_NAME: "Real Issuer SA",
      TIMBRE_SANDBOX_RECEIVER_IDENTIFICATION: "3101987654",
      TIMBRE_SANDBOX_EMAIL: "fiscal@issuer.test",
    });

    expect(resolved.issuerIdentificationType).toBe("01");
    expect(resolved.issuerName).toBe("Real Issuer SA");
    expect(resolved.receiverIdentification).toBe("3101987654");
    // The receiver type falls back to the issuer's when only one is given.
    expect(resolved.receiverIdentificationType).toBe("01");
    expect(resolved.email).toBe("fiscal@issuer.test");
  });

  test("reports every unset variable rather than failing on the first", async () => {
    const resolution = await resolveSandboxCredentials({}, reader(FILES));

    expect(resolution.available).toBe(false);
    if (resolution.available) {
      throw new Error("unreachable");
    }
    expect(resolution.missing).toHaveLength(REQUIRED_SANDBOX_VARIABLES.length);
    for (const variable of REQUIRED_SANDBOX_VARIABLES) {
      expect(resolution.missing.join("\n")).toContain(variable);
    }
  });

  test("treats a blank variable as unset", async () => {
    const resolution = await resolveSandboxCredentials(
      environment({ TIMBRE_SANDBOX_ACTIVITY_CODE: "   " }),
      reader(FILES),
    );

    expect(resolution.available).toBe(false);
  });

  test("names an unreadable secret path without touching its contents", async () => {
    const resolution = await resolveSandboxCredentials(
      environment({ TIMBRE_SANDBOX_PASSWORD_PATH: "/secrets/absent" }),
      reader(FILES),
    );

    expect(resolution.available).toBe(false);
    if (resolution.available) {
      throw new Error("unreachable");
    }
    expect(resolution.missing).toEqual([
      "TIMBRE_SANDBOX_PASSWORD_PATH points at a missing file: /secrets/absent",
    ]);
  });

  test("the skip report never contains a secret value", async () => {
    const resolution = await resolveSandboxCredentials(
      environment({ TIMBRE_SANDBOX_CERTIFICATE_PIN_PATH: "/secrets/absent" }),
      reader(FILES),
    );
    if (resolution.available) {
      throw new Error("unreachable");
    }

    const report = describeMissingCredentials(resolution.missing);
    expect(report).toContain("TIMBRE_SANDBOX_CERTIFICATE_PIN_PATH");
    expect(report).not.toContain(CERTIFICATE_PIN);
    expect(report).not.toContain(HACIENDA_PASSWORD);
  });
});

describe("resolveSandboxGate", () => {
  test("stays off without the explicit flag, even with every credential mounted", async () => {
    // The property that matters: a developer who leaves credentials mounted can
    // still run `bun test` without filing a document with the tax authority.
    const gate = await resolveSandboxGate(environment(), reader(FILES));

    expect(gate.enabled).toBe(false);
    if (gate.enabled) {
      throw new Error("unreachable");
    }
    expect(gate.reason).toContain("TIMBRE_SANDBOX_ACCEPTANCE");
    expect(gate.reason).toContain("test:sandbox");
  });

  test("opens only for a strict 'true'", async () => {
    for (const value of ["true", "TRUE", " True "]) {
      const gate = await resolveSandboxGate(
        environment({ TIMBRE_SANDBOX_ACCEPTANCE: value }),
        reader(FILES),
      );
      expect(gate.enabled).toBe(true);
    }
    // A value that merely looks affirmative is not evidence of intent.
    for (const value of ["1", "yes", "on", "", "false"]) {
      const gate = await resolveSandboxGate(
        environment({ TIMBRE_SANDBOX_ACCEPTANCE: value }),
        reader(FILES),
      );
      expect(gate.enabled).toBe(false);
    }
  });

  test("with the flag set but credentials absent, reports the credentials", async () => {
    const gate = await resolveSandboxGate(
      { TIMBRE_SANDBOX_ACCEPTANCE: "true" },
      reader(FILES),
    );

    expect(gate.enabled).toBe(false);
    if (gate.enabled) {
      throw new Error("unreachable");
    }
    expect(gate.reason).toContain("TIMBRE_SANDBOX_CERTIFICATE_PATH");
  });

  test("never reads a secret file when the flag is absent", async () => {
    const readPaths: string[] = [];
    const watchful = reader(FILES);

    await resolveSandboxGate(environment(), {
      exists: async (path) => {
        readPaths.push(path);
        return watchful.exists(path);
      },
      readBytes: async (path) => {
        readPaths.push(path);
        return watchful.readBytes(path);
      },
      readText: async (path) => {
        readPaths.push(path);
        return watchful.readText(path);
      },
    });

    expect(readPaths).toEqual([]);
  });

  test("hands the resolved credentials through when both conditions hold", async () => {
    const gate = await resolveSandboxGate(
      environment({ TIMBRE_SANDBOX_ACCEPTANCE: "true" }),
      reader(FILES),
    );

    expect(gate.enabled).toBe(true);
    if (!gate.enabled) {
      throw new Error("unreachable");
    }
    expect(gate.credentials.certificatePin).toBe(CERTIFICATE_PIN);
  });
});

describe("isSandboxAcceptanceEnabled", () => {
  test("is false for an unset flag", () => {
    expect(isSandboxAcceptanceEnabled({})).toBe(false);
  });
});

describe("documentIdentification", () => {
  test("strips a certificate type prefix and separators", () => {
    expect(documentIdentification("CPF-07-0270-0339")).toBe("0702700339");
    expect(documentIdentification("CPJ-3-101-123456")).toBe("3101123456");
  });

  test("leaves a bare alphanumeric identification unchanged apart from separators", () => {
    expect(documentIdentification("3101123456")).toBe("3101123456");
    expect(documentIdentification(" 3-101-123456 ")).toBe("3101123456");
  });

  test("drops leading zeros for cédulas físicas (Anexos note 4: 9 digits, no leading zero)", () => {
    expect(documentIdentificationForType("CPF-07-0270-0339", "01")).toBe(
      "702700339",
    );
  });

  test("keeps all digits for jurídicas (note 4: exactly 10)", () => {
    expect(documentIdentificationForType("CPJ-3-101-123456", "02")).toBe(
      "3101123456",
    );
  });
});

describe("personalizeSandboxInvoice", () => {
  test("carries the prefixed certificate identification as the bare document number", async () => {
    const resolved = await credentials({
      TIMBRE_SANDBOX_ISSUER_IDENTIFICATION: "CPF-07-0270-0339",
      TIMBRE_SANDBOX_ISSUER_IDENTIFICATION_TYPE: "01",
    });

    const invoice = personalizeSandboxInvoice({
      credentials: resolved,
      runLabel: "abc123",
    });

    // Onboarding still compares against the certificate's SERIALNUMBER with
    // its prefix; the document itself must carry only alphanumerics.
    expect(resolved.issuerIdentification).toBe("CPF-07-0270-0339");
    expect(invoice.emisor.identificacion).toEqual({
      tipo: "01",
      numero: "702700339",
    });
    expect(invoice.receptor?.identificacion).toEqual({
      tipo: "01",
      numero: "702700339",
    });
  });

  test("rewrites the issuer identity onto the vendored complete fixture", async () => {
    const resolved = await credentials({
      TIMBRE_SANDBOX_ISSUER_NAME: "Real Issuer SA",
      TIMBRE_SANDBOX_EMAIL: "fiscal@issuer.test",
    });

    const invoice = personalizeSandboxInvoice({
      credentials: resolved,
      runLabel: "abc123",
    });

    expect(invoice.emisor.identificacion).toEqual({
      tipo: "02",
      numero: "3101123456",
    });
    expect(invoice.emisor.nombre).toBe("Real Issuer SA");
    expect(invoice.emisor.correoElectronico).toEqual(["fiscal@issuer.test"]);
    expect(invoice.codigoActividadEmisor).toBe("620100");
    expect(invoice.receptor?.identificacion).toEqual({
      tipo: "02",
      numero: "3101123456",
    });
  });

  test("sells two boring, live-CAByS-verified lines with no fiscal exotica", async () => {
    const invoice = personalizeSandboxInvoice({
      credentials: await credentials(),
      runLabel: "abc123",
    });

    // Both codes verified against api.hacienda.go.cr/fe/cabys on 2026-08-23;
    // the fixture's vehicle code was rejected by Hacienda (-400) as unknown.
    expect(invoice.lines.map((line) => line.lineNumber)).toEqual([1, 2]);
    expect(invoice.lines.map((line) => line.cabys)).toEqual([
      "8314300000000",
      "2312000000300",
    ]);
    // The catalog the run seeds covers exactly those codes, so a line can
    // never reach Hacienda derived against a code the gate forgot to seed.
    expect(ACCEPTANCE_CABYS_CODES.map((entry) => entry.code)).toEqual(
      invoice.lines.map((line) => line.cabys),
    );
    // Everything the contract still carries is carried.
    expect(invoice.condicionVenta).toBe("02");
    expect(invoice.plazoCredito).toBe(30);
    expect(invoice.otherCharges).toHaveLength(2);
    // No InformacionReferencia: the fixture's references point at claves that
    // do not exist in Hacienda's database (-29 on the first real run).
    expect(invoice.informacionReferencia).toBeUndefined();
    // Regalías-style discounts demand 100% MontoTotal plus factory-level tax
    // treatment — rejected by Hacienda on the first real run (-518/-476/-45).
    for (const line of invoice.lines) {
      expect(line.discounts).toBeUndefined();
    }
  });

  test("supplies no tax of its own: the server derives all of it", async () => {
    const invoice = personalizeSandboxInvoice({
      credentials: await credentials(),
      runLabel: "abc123",
    });

    // The gate is the last place a hand-written tax could survive, and a gate
    // that supplied its own would be grading the fixture, not the engine.
    const serialized = JSON.stringify(invoice);
    for (const derived of [
      "impuesto",
      "esServicio",
      "baseImponible",
      "impuestoNeto",
      "montoTotalLinea",
      "resumenFactura",
      "exoneracion",
    ]) {
      expect(serialized).not.toContain(derived);
    }
  });

  test("carries a per-run marker so a sandbox document is traceable", async () => {
    const invoice = personalizeSandboxInvoice({
      credentials: await credentials(),
      runLabel: "runlabel42",
    });

    expect(JSON.stringify(invoice.otros)).toContain("runlabel42");
  });

  test("derives and assembles into a document that satisfies the FE 4.4 input contract", async () => {
    const invoice = personalizeSandboxInvoice({
      credentials: await credentials(),
      runLabel: "abc123",
    });

    // The catalog the live run seeds, in memory: same rates, same codes, same
    // goods/services split. If the gate's sale cannot derive against it and
    // assemble into a legal FE 4.4 input, the live run would fail against
    // Hacienda for a reason that has nothing to do with Hacienda.
    const facts = new Map(
      ACCEPTANCE_CABYS_CODES.map((entry) => [
        entry.code,
        { ...entry, status: "", catalogVersionId: CATALOG_VERSION },
      ]),
    );
    const derived = await deriveSaleLines({
      lines: invoice.lines,
      issuer: { regime: "normal" },
      asOf: "2026-07-22",
      cabysStore: { lookup: async (code) => facts.get(code) ?? null },
    });
    const assembled = assembleSaleDocument(
      invoice,
      derived.lines,
      new Date("2026-07-22T20:30:00Z"),
    );

    expect(() => electronicInvoiceV44InputSchema.parse(assembled)).not.toThrow();
    // Derived from the catalog, never from the fixture's own hand-written
    // flag: the 8-prefixed code is a service under the first-digit rule
    // even though the fixture calls it merchandise.
    expect(assembled.detalleServicio?.lineaDetalle[0]?.esServicio).toBe(true);
    expect(derived.provenance.map((entry) => entry.rule)).toEqual([
      "R-RATE-13",
      "R-RATE-13",
    ]);
  });

  test("never embeds a credential secret in the document", async () => {
    const serialized = JSON.stringify(
      personalizeSandboxInvoice({
        credentials: await credentials(),
        runLabel: "abc123",
      }),
    );

    expect(serialized).not.toContain(CERTIFICATE_PIN);
    expect(serialized).not.toContain(HACIENDA_PASSWORD);
  });
});

describe("responseExcerpt", () => {
  test("collapses whitespace and bounds the excerpt", () => {
    expect(responseExcerpt("  <a>\n  b  </a>\n")).toBe("<a> b </a>");

    const long = responseExcerpt(`<a>${"x".repeat(5_000)}</a>`);
    expect(long.length).toBeLessThanOrEqual(820);
    expect(long.endsWith("...[truncated]")).toBe(true);
  });
});
