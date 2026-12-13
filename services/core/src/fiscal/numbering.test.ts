import { describe, expect, test } from "bun:test";
import {
  ConsecutiveOverflowError,
  createSecurityCodeGenerator,
  formatClave,
  formatNumeroConsecutivo,
  InvalidBranchCodeError,
  InvalidConsecutiveError,
  InvalidIdentificationError,
  InvalidNumeroConsecutivoError,
  InvalidSecurityCodeError,
  InvalidTerminalCodeError,
  toCostaRicaDateParts,
} from "./numbering";

/**
 * Synthetic vectors. There is no vendored official example vector in this repo,
 * so every expected string below is hand-derived from the structural rules and
 * the digit math is asserted directly (see the "digit math" test).
 *
 *   NumeroConsecutivo = branchCode(3) + terminalCode(5) + tipoDocumento(2)
 *                       + consecutive(10)                                = 20
 *   Clave = codigoPais(3) + dia(2) + mes(2) + ano(2) + identificacion(12)
 *           + consecutivoFinal(20) + situacion(1) + codigoSeguridad(8)   = 50
 */

describe("digit math (self-check of the structural rules)", () => {
  test("component widths sum to 20 and 50", () => {
    expect(3 + 5 + 2 + 10).toBe(20);
    expect(3 + 2 + 2 + 2 + 12 + 20 + 1 + 8).toBe(50);
  });
});

describe("formatNumeroConsecutivo", () => {
  test("builds a 20-digit consecutive from padded components (FE -> 01)", () => {
    const value = formatNumeroConsecutivo({
      branchCode: "001",
      terminalCode: "00001",
      documentType: "FE",
      consecutive: 1,
    });
    expect(value).toBe("00100001010000000001");
    expect(value).toHaveLength(20);
  });

  test("maps every supported Timbre document type to its Hacienda code", () => {
    const base = {
      branchCode: "001",
      terminalCode: "00001",
      consecutive: 7,
    } as const;
    // FE->01, ND->02, NC->03, TE->04. tipoDocumento occupies chars 8..9 (0-based).
    expect(formatNumeroConsecutivo({ ...base, documentType: "FE" }).slice(8, 10)).toBe("01");
    expect(formatNumeroConsecutivo({ ...base, documentType: "ND" }).slice(8, 10)).toBe("02");
    expect(formatNumeroConsecutivo({ ...base, documentType: "NC" }).slice(8, 10)).toBe("03");
    expect(formatNumeroConsecutivo({ ...base, documentType: "TE" }).slice(8, 10)).toBe("04");
  });

  test("zero-pads short branch and terminal codes", () => {
    const value = formatNumeroConsecutivo({
      branchCode: "7",
      terminalCode: "42",
      documentType: "TE",
      consecutive: 123,
    });
    expect(value).toBe("00700042" + "04" + "0000000123");
    expect(value.slice(0, 3)).toBe("007");
    expect(value.slice(3, 8)).toBe("00042");
  });

  test("accepts the maximum 10-digit consecutive (9999999999)", () => {
    const value = formatNumeroConsecutivo({
      branchCode: "001",
      terminalCode: "00001",
      documentType: "FE",
      consecutive: 9_999_999_999,
    });
    expect(value).toBe("00100001019999999999");
    expect(value).toHaveLength(20);
  });

  test("throws a distinguishable overflow error past 9999999999", () => {
    expect(() =>
      formatNumeroConsecutivo({
        branchCode: "001",
        terminalCode: "00001",
        documentType: "FE",
        consecutive: 10_000_000_000,
      }),
    ).toThrow(ConsecutiveOverflowError);
  });

  test("rejects non-positive or non-integer consecutives", () => {
    expect(() =>
      formatNumeroConsecutivo({
        branchCode: "001",
        terminalCode: "00001",
        documentType: "FE",
        consecutive: 0,
      }),
    ).toThrow(InvalidConsecutiveError);
    expect(() =>
      formatNumeroConsecutivo({
        branchCode: "001",
        terminalCode: "00001",
        documentType: "FE",
        consecutive: 1.5,
      }),
    ).toThrow(InvalidConsecutiveError);
  });

  test("rejects non-numeric or over-wide branch/terminal codes", () => {
    expect(() =>
      formatNumeroConsecutivo({
        branchCode: "00A",
        terminalCode: "00001",
        documentType: "FE",
        consecutive: 1,
      }),
    ).toThrow(InvalidBranchCodeError);
    expect(() =>
      formatNumeroConsecutivo({
        branchCode: "0001",
        terminalCode: "00001",
        documentType: "FE",
        consecutive: 1,
      }),
    ).toThrow(InvalidBranchCodeError);
    expect(() =>
      formatNumeroConsecutivo({
        branchCode: "001",
        terminalCode: "000001",
        documentType: "FE",
        consecutive: 1,
      }),
    ).toThrow(InvalidTerminalCodeError);
    expect(() =>
      formatNumeroConsecutivo({
        branchCode: "001",
        terminalCode: "0-1",
        documentType: "FE",
        consecutive: 1,
      }),
    ).toThrow(InvalidTerminalCodeError);
  });
});

describe("toCostaRicaDateParts", () => {
  test("extracts day/month/2-digit-year in Costa Rica local time (UTC-6)", () => {
    // Noon UTC on 2026-07-22 is 06:00 in Costa Rica: same calendar day.
    expect(toCostaRicaDateParts(new Date("2026-07-22T12:00:00Z"))).toEqual({
      day: "22",
      month: "07",
      year: "26",
    });
  });

  test("rolls back across midnight for early-UTC instants", () => {
    // 04:00 UTC on 2026-07-22 is 22:00 on 2026-07-21 in Costa Rica.
    expect(toCostaRicaDateParts(new Date("2026-07-22T04:00:00Z"))).toEqual({
      day: "21",
      month: "07",
      year: "26",
    });
  });

  test("zero-pads single-digit day and month", () => {
    expect(toCostaRicaDateParts(new Date("2026-03-05T12:00:00Z"))).toEqual({
      day: "05",
      month: "03",
      year: "26",
    });
  });
});

describe("formatClave", () => {
  const numeroConsecutivo = "00100001010000000001";

  test("builds the full 50-character key from every component", () => {
    const clave = formatClave({
      emissionDate: new Date("2026-07-22T12:00:00Z"),
      identification: "3101123456",
      numeroConsecutivo,
      situacion: "normal",
      securityCode: "12345678",
    });
    // 506 | 22 | 07 | 26 | 003101123456 | 00100001010000000001 | 1 | 12345678
    expect(clave).toBe(
      "50622072600310112345600100001010000000001112345678",
    );
    expect(clave).toHaveLength(50);
  });

  test("zero-pads the issuer identification to 12 digits", () => {
    const clave = formatClave({
      emissionDate: new Date("2026-07-22T12:00:00Z"),
      identification: "123456789",
      numeroConsecutivo,
      securityCode: "00000000",
    });
    // identificacion occupies chars 9..20 (0-based).
    expect(clave.slice(9, 21)).toBe("000123456789");
  });

  test("defaults situacion to normal (1) and countryCode to 506", () => {
    const clave = formatClave({
      emissionDate: new Date("2026-07-22T12:00:00Z"),
      identification: "3101123456",
      numeroConsecutivo,
      securityCode: "12345678",
    });
    expect(clave.slice(0, 3)).toBe("506");
    // situacion is char 41 (0-based): 3+2+2+2+12+20 = 41.
    expect(clave.slice(41, 42)).toBe("1");
  });

  test("places the injected security code deterministically in the last 8 chars", () => {
    const clave = formatClave({
      emissionDate: new Date("2026-07-22T12:00:00Z"),
      identification: "3101123456",
      numeroConsecutivo,
      securityCode: "87654321",
    });
    expect(clave.slice(42)).toBe("87654321");
  });

  test("throws when the issuer identification contains any non-digit", () => {
    expect(() =>
      formatClave({
        emissionDate: new Date("2026-07-22T12:00:00Z"),
        identification: "3-101-123456",
        numeroConsecutivo,
        securityCode: "12345678",
      }),
    ).toThrow(InvalidIdentificationError);
  });

  test("throws when identification exceeds 12 digits", () => {
    expect(() =>
      formatClave({
        emissionDate: new Date("2026-07-22T12:00:00Z"),
        identification: "1234567890123",
        numeroConsecutivo,
        securityCode: "12345678",
      }),
    ).toThrow(InvalidIdentificationError);
  });

  test("rejects a malformed numeroConsecutivo (not 20 digits)", () => {
    expect(() =>
      formatClave({
        emissionDate: new Date("2026-07-22T12:00:00Z"),
        identification: "3101123456",
        numeroConsecutivo: "123",
        securityCode: "12345678",
      }),
    ).toThrow(InvalidNumeroConsecutivoError);
  });

  test("rejects a security code that is not exactly 8 digits", () => {
    expect(() =>
      formatClave({
        emissionDate: new Date("2026-07-22T12:00:00Z"),
        identification: "3101123456",
        numeroConsecutivo,
        securityCode: "1234567",
      }),
    ).toThrow(InvalidSecurityCodeError);
    expect(() =>
      formatClave({
        emissionDate: new Date("2026-07-22T12:00:00Z"),
        identification: "3101123456",
        numeroConsecutivo,
        securityCode: "1234567a",
      }),
    ).toThrow(InvalidSecurityCodeError);
  });
});

describe("createSecurityCodeGenerator", () => {
  test("produces 8-digit numeric strings from an injected random source", () => {
    // Deterministic fake: first word yields the rejection path, second is used.
    const words = [4_200_000_005, 123]; // first is >= reject threshold, retried
    let i = 0;
    const generate = createSecurityCodeGenerator((out) => {
      out[0] = words[i] ?? 0;
      i += 1;
    });
    expect(generate()).toBe("00000123");
    expect(i).toBe(2); // proves the rejection-sampling retry ran
  });

  test("default generator returns well-formed 8-digit codes", () => {
    const generate = createSecurityCodeGenerator();
    for (let n = 0; n < 200; n += 1) {
      const code = generate();
      expect(code).toMatch(/^\d{8}$/);
    }
  });
});
