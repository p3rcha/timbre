import { describe, expect, test } from "bun:test";

import { percentile, summarize } from "./metrics";

/**
 * Percentile arithmetic, tested because an off-by-one here is invisible: the
 * number still looks like a latency, the report still renders, and a sizing
 * decision gets made on it.
 */

describe("percentile", () => {
  test("p0 and p100 are the endpoints", () => {
    const samples = [10, 20, 30, 40, 50];

    expect(percentile(samples, 0)).toBe(10);
    expect(percentile(samples, 100)).toBe(50);
  });

  test("p50 of an odd-length sample is the middle value", () => {
    expect(percentile([10, 20, 30, 40, 50], 50)).toBe(30);
  });

  test("the input order does not matter", () => {
    expect(percentile([50, 10, 40, 20, 30], 50)).toBe(30);
  });

  test("the caller's array is not reordered underneath them", () => {
    // The driver keeps its raw samples for the JSON report; a sort in place
    // would silently destroy their arrival order.
    const samples = [50, 10, 40];

    percentile(samples, 50);

    expect(samples).toEqual([50, 10, 40]);
  });

  test("p99 of a hundred samples is the 99th, not the 100th", () => {
    const samples = Array.from({ length: 100 }, (_, i) => i + 1);

    expect(percentile(samples, 99)).toBe(99);
  });

  test("a single sample is every percentile of itself", () => {
    expect(percentile([7], 50)).toBe(7);
    expect(percentile([7], 99)).toBe(7);
  });

  test("an empty sample has no percentile and says so rather than returning 0", () => {
    // Returning 0 would read as "instantaneous" in a report -- the most
    // flattering possible lie about a phase that recorded nothing.
    expect(percentile([], 50)).toBeNull();
  });
});

describe("summarize", () => {
  test("it reports the counts and the shape of the latency distribution", () => {
    const summary = summarize([
      { latencyMs: 10, ok: true, code: null },
      { latencyMs: 20, ok: true, code: null },
      { latencyMs: 30, ok: false, code: "receptor_required" },
      { latencyMs: 40, ok: false, code: "receptor_required" },
      { latencyMs: 50, ok: false, code: "tax_supplied_by_caller" },
    ]);

    expect(summary.total).toBe(5);
    expect(summary.ok).toBe(2);
    expect(summary.failed).toBe(3);
    expect(summary.p50).toBe(30);
    expect(summary.max).toBe(50);
    expect(summary.min).toBe(10);
  });

  test("failures are broken down by code, so a run says WHICH refusal dominated", () => {
    const summary = summarize([
      { latencyMs: 1, ok: false, code: "receptor_required" },
      { latencyMs: 1, ok: false, code: "receptor_required" },
      { latencyMs: 1, ok: false, code: "rate_limited" },
    ]);

    expect(summary.byCode).toEqual({ receptor_required: 2, rate_limited: 1 });
  });

  test("an empty summary reports zero counts and null percentiles", () => {
    const summary = summarize([]);

    expect(summary.total).toBe(0);
    expect(summary.p50).toBeNull();
    expect(summary.byCode).toEqual({});
  });

  test("throughput is computed from the wall clock the caller supplies", () => {
    const summary = summarize(
      [
        { latencyMs: 10, ok: true, code: null },
        { latencyMs: 10, ok: true, code: null },
      ],
      2_000,
    );

    expect(summary.throughputPerSecond).toBe(1);
  });

  test("throughput over a zero-length window is null, not Infinity", () => {
    const summary = summarize([{ latencyMs: 10, ok: true, code: null }], 0);

    expect(summary.throughputPerSecond).toBeNull();
  });
});
