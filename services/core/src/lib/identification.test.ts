import { describe, expect, test } from "bun:test";
import {
  documentIdentification,
  documentIdentificationForType,
  identificationTypeFromCertificateForm,
} from "./identification";

describe("documentIdentification", () => {
  test("drops a physical-person prefix and separators", () => {
    expect(documentIdentification("CPF-01-2345-6789")).toBe("0123456789");
  });

  test("drops a juridical-person prefix and separators", () => {
    expect(documentIdentification("CPJ-3-101-123456")).toBe("3101123456");
  });

  test("leaves an already-bare value unchanged", () => {
    expect(documentIdentification("3101123456")).toBe("3101123456");
  });
});

describe("documentIdentificationForType", () => {
  test("strips a físicas leading zero (tipo 01)", () => {
    expect(documentIdentificationForType("CPF-01-2345-6789", "01")).toBe(
      "123456789",
    );
  });

  test("strips a DIMEX leading zero (tipo 03)", () => {
    expect(documentIdentificationForType("0123456789012", "03")).toBe(
      "123456789012",
    );
  });

  test("keeps a jurídicas leading zero (tipo 02)", () => {
    expect(documentIdentificationForType("CPJ-3-101-123456", "02")).toBe(
      "3101123456",
    );
  });

  test("never strips down to an empty string", () => {
    expect(documentIdentificationForType("0000000000", "01")).toBe(
      "0000000000",
    );
  });
});

describe("identificationTypeFromCertificateForm", () => {
  test("recognizes a físicas prefix", () => {
    expect(identificationTypeFromCertificateForm("CPF-01-2345-6789")).toBe(
      "01",
    );
  });

  test("recognizes a jurídicas prefix", () => {
    expect(identificationTypeFromCertificateForm("CPJ-3-101-123456")).toBe(
      "02",
    );
  });

  test("recognizes a DIMEX prefix", () => {
    expect(identificationTypeFromCertificateForm("DIMEX-123456789012")).toBe(
      "03",
    );
  });

  test("recognizes a NITE prefix", () => {
    expect(identificationTypeFromCertificateForm("NITE-123456789")).toBe(
      "04",
    );
  });

  test("is case-insensitive", () => {
    expect(identificationTypeFromCertificateForm("cpf-01-2345-6789")).toBe(
      "01",
    );
  });

  test("returns null for a bare value with no prefix", () => {
    expect(identificationTypeFromCertificateForm("3101123456")).toBeNull();
  });

  test("returns null for an unrecognized prefix", () => {
    expect(identificationTypeFromCertificateForm("XYZ-123456789")).toBeNull();
  });
});
