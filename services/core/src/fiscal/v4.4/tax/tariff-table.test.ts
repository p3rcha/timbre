import { describe, expect, test } from "bun:test";
import {
  resolveTariff,
  TARIFF_RULES,
  TariffAmbiguousError,
} from "./tariff-table";

describe("resolveTariff", () => {
  // One case per rule. The confidence is asserted, not just the code, so a
  // rule cannot be promoted to or demoted from "confirmed" without this test
  // changing.
  const cases = [
    { rate: "13.00", code: "08", rule: "R-RATE-13", confidence: "confirmed" },
    { rate: "4.00", code: "04", rule: "R-RATE-4", confidence: "confirmed" },
    { rate: "2.00", code: "03", rule: "R-RATE-2", confidence: "confirmed" },
    { rate: "1.00", code: "02", rule: "R-RATE-1", confidence: "confirmed" },
    { rate: "0.50", code: "09", rule: "R-RATE-050", confidence: "confirmed" },
    { rate: "0.00", code: "01", rule: "R-RATE-0", confidence: "provisional" },
  ] as const;

  for (const expected of cases) {
    test(`${expected.rate}% resolves to ${expected.code} under ${expected.rule}`, () => {
      const result = resolveTariff(expected.rate);
      expect(result.codigoTarifaIVA).toBe(expected.code);
      expect(result.rule).toBe(expected.rule);
      expect(result.confidence).toBe(expected.confidence);
      expect(result.tarifa).toBe(expected.rate);
    });
  }

  test("accepts equivalent decimal spellings of the same rate", () => {
    expect(resolveTariff("13").codigoTarifaIVA).toBe("08");
    expect(resolveTariff("13.0").codigoTarifaIVA).toBe("08");
    expect(resolveTariff("0").codigoTarifaIVA).toBe("01");
    expect(resolveTariff("0.5").codigoTarifaIVA).toBe("09");
  });

  test("normalises tarifa to two fraction digits regardless of input spelling", () => {
    expect(resolveTariff("13").tarifa).toBe("13.00");
    expect(resolveTariff("0.5").tarifa).toBe("0.50");
  });

  // The case where guessing would be indefensible: a rate no rule models.
  test("refuses a rate no rule models, naming it and the modelled rates", () => {
    try {
      resolveTariff("7.00");
      throw new Error("expected resolveTariff to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(TariffAmbiguousError);
      const ambiguous = error as TariffAmbiguousError;
      expect(ambiguous.code).toBe("tariff_ambiguous");
      expect(ambiguous.rate).toBe("7.00");
      expect(ambiguous.knownRates).toContain("13.00");
      expect(ambiguous.message).toContain("7.00");
    }
  });

  // Nota 8.1 footnote 32 restricts code 07 (transitory 8%) to NC/ND. NC and
  // ND are issuable as of 2026-08-23, but `resolveTariff` still takes only a
  // rate -- it cannot know which type it is resolving for, and it is shared
  // with the quote path, which has no type at all. So the refusal stands on
  // every type. This test pins that, so lifting it is a deliberate change
  // with a source behind it rather than a silent drift.
  test("refuses 8% on every type: resolveTariff cannot know it is a note", () => {
    try {
      resolveTariff("8.00");
      throw new Error("expected resolveTariff to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(TariffAmbiguousError);
      const ambiguous = error as TariffAmbiguousError;
      expect(ambiguous.code).toBe("tariff_ambiguous");
      expect(ambiguous.rate).toBe("8.00");
      expect(ambiguous.knownRates).not.toContain("8.00");
      expect(ambiguous.message).toContain("8.00");
    }
  });

  test("refuses a non-numeric rate", () => {
    expect(() => resolveTariff("thirteen")).toThrow(TariffAmbiguousError);
  });

  test("only R-RATE-0 remains provisional", () => {
    // Everything but the zero-rate choice is settled by nota 8.1 (verified
    // 2026-08-22 against the hash-pinned Apr-2026 annex); R-RATE-0 stays
    // provisional because footnotes 29/33/34 define three legal zero-rate
    // codes the catalog percentage cannot distinguish, and this assertion is
    // what stops a rule being quietly promoted or demoted.
    const confirmed = TARIFF_RULES.filter((r) => r.confidence === "confirmed");
    expect(confirmed.map((r) => r.rule)).toEqual([
      "R-RATE-13",
      "R-RATE-4",
      "R-RATE-2",
      "R-RATE-1",
      "R-RATE-050",
    ]);
    const provisional = TARIFF_RULES.filter((r) => r.confidence === "provisional");
    expect(provisional.map((r) => r.rule)).toEqual(["R-RATE-0"]);
  });

  test("every rule id is unique", () => {
    const ids = TARIFF_RULES.map((r) => r.rule);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
