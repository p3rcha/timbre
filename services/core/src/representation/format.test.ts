import { describe, expect, test } from "bun:test";

import { findArithmeticViolations } from "./arithmetic-guard.test-helper";
import {
  formatClave,
  formatDate,
  formatMoneyForDisplay,
  formatQuantityForDisplay,
} from "./format";

describe("formatMoneyForDisplay", () => {
  test("groups thousands and keeps exactly two decimals", () => {
    expect(formatMoneyForDisplay("1234567.89", "CRC")).toBe("1 234 567,89");
  });

  test("does not round a stored value -- it truncates the display only", () => {
    // The snapshot is authoritative. A five-decimal stored value is shown to
    // two, but the digits shown must be the stored digits, never a rounding
    // of them: a PDF that rounds where the XML did not is a PDF that lies.
    expect(formatMoneyForDisplay("100.00500", "CRC")).toBe("100,00");
  });

  test("refuses a number -- callers must pass the stored string", () => {
    // @ts-expect-error the signature takes a string on purpose
    expect(() => formatMoneyForDisplay(100.5, "CRC")).toThrow();
  });

  test("pads a value with no fractional part to two decimals", () => {
    expect(formatMoneyForDisplay("100", "CRC")).toBe("100,00");
  });

  test("pads a value with a single fractional digit", () => {
    expect(formatMoneyForDisplay("100.5", "CRC")).toBe("100,50");
  });

  test("preserves a negative sign without grouping it as a digit", () => {
    expect(formatMoneyForDisplay("-1234567.89", "CRC")).toBe("-1 234 567,89");
  });

  test("does not group amounts under a thousand", () => {
    expect(formatMoneyForDisplay("42.00", "CRC")).toBe("42,00");
  });

  test("refuses a non-string currency", () => {
    // @ts-expect-error the signature takes a string on purpose
    expect(() => formatMoneyForDisplay("100.00", 840)).toThrow(TypeError);
  });
});

describe("formatQuantityForDisplay", () => {
  test("keeps the stored precision", () => {
    expect(formatQuantityForDisplay("2.500")).toBe("2,5");
  });

  test("drops a fraction that is entirely zeros, and its separator", () => {
    expect(formatQuantityForDisplay("3.000")).toBe("3");
  });

  test("leaves a value with no fractional part untouched", () => {
    expect(formatQuantityForDisplay("7")).toBe("7");
  });

  test("refuses a number -- callers must pass the stored string", () => {
    // @ts-expect-error the signature takes a string on purpose
    expect(() => formatQuantityForDisplay(2.5)).toThrow(TypeError);
  });
});

describe("formatClave", () => {
  test("groups a 50-character clave for legibility without altering it", () => {
    const clave = "5".repeat(50);
    const formatted = formatClave(clave);
    expect(formatted.replace(/\s/g, "")).toBe(clave);
    expect(formatted).toContain(" ");
  });

  test("refuses a non-string clave", () => {
    // @ts-expect-error the signature takes a string on purpose
    expect(() => formatClave(5)).toThrow(TypeError);
  });
});

describe("formatDate", () => {
  test("renders an ISO date as day/month/year", () => {
    expect(formatDate("2026-08-26")).toBe("26/08/2026");
  });

  test("renders an ISO timestamp as day/month/year", () => {
    expect(formatDate("2026-08-26T14:05:00-06:00")).toBe("26/08/2026");
  });

  test("refuses a non-string date", () => {
    // @ts-expect-error the signature takes a string on purpose
    expect(() => formatDate(new Date())).toThrow(TypeError);
  });
});

describe("findArithmeticViolations (the checker itself)", () => {
  test("does not flag a regex quantifier that merely looks like a plus operator", () => {
    expect(
      findArithmeticViolations(
        `const trimmed = fractionPart.replace(/0+$/, "");`,
      ),
    ).toEqual([]);
  });

  test("flags a real binary arithmetic operator", () => {
    const violations = findArithmeticViolations(`const next = value - 1;`);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("arithmetic operator");
  });

  test("flags Number(), parseFloat() and .toFixed() as calls, not as text", () => {
    const violations = findArithmeticViolations(
      `Number(value); parseFloat(value); value.toFixed(2);`,
    );
    expect(violations).toHaveLength(3);
  });

  test("flags the numeric globals reached through a namespace", () => {
    // `Number.parseFloat` is the same conversion wearing a different hat,
    // and a regex looking for a bare `parseFloat(` would miss it.
    expect(
      findArithmeticViolations(`Number.parseFloat(value);`),
    ).toHaveLength(1);
    expect(findArithmeticViolations(`Math.round(value);`)).toHaveLength(1);
    expect(findArithmeticViolations(`parseInt(value, 10);`)).toHaveLength(1);
    expect(findArithmeticViolations(`BigInt(value);`)).toHaveLength(1);
  });

  test("flags the members that re-round or re-render a number's digits", () => {
    const violations = findArithmeticViolations(
      `v.toPrecision(4); v.toExponential(2); v.toLocaleString("es-CR");`,
    );
    expect(violations).toHaveLength(3);
  });

  test("flags a unary plus, which is a conversion in disguise", () => {
    expect(findArithmeticViolations(`const n = +value;`)).toHaveLength(1);
  });

  test("does not flag a property that merely shares a forbidden name", () => {
    // `prev !== DotToken` keeps `payload.Number` from being read as the
    // global; only a bare `Number` is a conversion.
    expect(findArithmeticViolations(`const x = payload.Number;`)).toEqual([]);
  });

  test("flags an increment/decrement operator", () => {
    const violations = findArithmeticViolations(`let i = 0; i++;`);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("increment/decrement");
  });

  test("flags an import of decimal.js", () => {
    const violations = findArithmeticViolations(
      `import Decimal from "decimal.js";`,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("decimal.js");
  });

  test("does not flag prose in a comment that names the forbidden APIs", () => {
    expect(
      findArithmeticViolations(
        `// a toFixed() rounds, a Number() loses precision, decimal.js is heavy`,
      ),
    ).toEqual([]);
  });
});

test("the module contains no arithmetic on money", async () => {
  const source = await Bun.file(
    new URL("./format.ts", import.meta.url),
  ).text();
  expect(findArithmeticViolations(source)).toEqual([]);
});
