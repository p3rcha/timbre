import { describe, expect, test } from "bun:test";
import { toCostaRicaDateString, toCostaRicaXsdDateTime,
  startOfCostaRicaMonth,
} from "./costa-rica-time";

describe("toCostaRicaDateString", () => {
  // The property the whole fix exists for: Costa Rica is UTC-6, so from
  // 18:00 to 23:59 local the UTC calendar date is already tomorrow.
  test("resolves to yesterday's date in Costa Rica when UTC has already rolled over", () => {
    expect(toCostaRicaDateString(new Date("2026-06-01T04:00:00Z"))).toBe(
      "2026-05-31",
    );
  });

  test("agrees with UTC when the instant is well inside the Costa Rica day", () => {
    expect(toCostaRicaDateString(new Date("2026-06-01T18:00:00Z"))).toBe(
      "2026-06-01",
    );
  });

  test("never disagrees with toCostaRicaXsdDateTime's own date component", () => {
    for (const iso of [
      "2026-01-01T00:00:00Z",
      "2026-01-01T05:59:59Z",
      "2026-01-01T06:00:00Z",
      "2026-12-31T23:59:59Z",
    ]) {
      const instant = new Date(iso);
      expect(toCostaRicaDateString(instant)).toBe(
        toCostaRicaXsdDateTime(instant).slice(0, 10),
      );
    }
  });
});

describe("startOfCostaRicaMonth", () => {
  test("the month begins at Costa Rican midnight, not UTC midnight", () => {
    // 06:00Z on the 1st IS 00:00 in Costa Rica. A month boundary taken in UTC
    // would start six hours early and count the last evening of the previous
    // month into this one.
    expect(
      startOfCostaRicaMonth(new Date("2026-08-15T12:00:00Z")).toISOString(),
    ).toBe("2026-08-01T06:00:00.000Z");
  });

  test("an instant in the last Costa Rican evening of a month belongs to that month", () => {
    /*
     * 2026-09-01T02:00Z is 2026-08-31T20:00 in Costa Rica -- still August for
     * the vendor filing it. Reading the month in UTC would move that
     * document into September and, on the last night of a month, could refuse
     * a filing the customer's allowance plainly covered.
     */
    expect(
      startOfCostaRicaMonth(new Date("2026-09-01T02:00:00Z")).toISOString(),
    ).toBe("2026-08-01T06:00:00.000Z");
  });

  test("an instant just past Costa Rican midnight begins the new month", () => {
    expect(
      startOfCostaRicaMonth(new Date("2026-09-01T06:00:01Z")).toISOString(),
    ).toBe("2026-09-01T06:00:00.000Z");
  });

  test("January rolls the year back, not the month to zero", () => {
    expect(
      startOfCostaRicaMonth(new Date("2027-01-10T12:00:00Z")).toISOString(),
    ).toBe("2027-01-01T06:00:00.000Z");
  });
});
