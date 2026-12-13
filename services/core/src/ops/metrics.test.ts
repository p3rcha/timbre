import { describe, expect, test } from "bun:test";

import { renderPrometheusMetrics } from "./metrics";
import type { OpsSummary } from "./store";

/**
 * The Prometheus exposition endpoint (the structured metrics export).
 *
 * Rendered by a pure function and tested here rather than only through the
 * route, because the exposition format is picky in ways an HTTP test will not
 * notice: a missing trailing newline, a `#TYPE` line for a name that is never
 * emitted, or an unescaped label value all produce a scrape that fails or -- far
 * worse -- silently drops a series. A dashboard reading a metric that silently
 * stopped being emitted is the same failure as a metric that lies.
 */

function summary(overrides: Partial<OpsSummary> = {}): OpsSummary {
  return {
    invoices: {
      byStatus: { accepted: 40, rejected: 2, processing: 3 },
      nonTerminalCount: 3,
      oldestNonTerminalAgeMs: 91_000,
      stuckCount: 1,
      stuckOldestAgeMs: 1_800_000,
      stuckIds: ["11111111-1111-4111-8111-111111111111"],
    },
    webhookDeliveries: { pending: 5, failed: 1, oldestPendingAgeMs: 4_000 },
    representations: { pending: 2, failed: 1, oldestPendingAgeSeconds: 30 },
    ...overrides,
  };
}

const PROJECT = "11111111-1111-4111-8111-111111111111";

function lines(text: string): string[] {
  return text.split("\n");
}

describe("renderPrometheusMetrics - format", () => {
  test("it ends with exactly one newline, which the exposition format requires", () => {
    const text = renderPrometheusMetrics(summary(), { projectId: PROJECT });

    expect(text.endsWith("\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
  });

  test("every metric it emits is preceded by its own HELP and TYPE", () => {
    const text = renderPrometheusMetrics(summary(), { projectId: PROJECT });

    const emitted = new Set(
      lines(text)
        .filter((line) => line !== "" && !line.startsWith("#"))
        .map((line) => line.split(/[{ ]/)[0] ?? ""),
    );

    for (const name of emitted) {
      expect(text).toContain(`# HELP ${name} `);
      expect(text).toContain(`# TYPE ${name} `);
    }
    expect(emitted.size).toBeGreaterThan(0);
  });

  test("it declares no metric it does not then emit", () => {
    // A TYPE line with no samples under it is how a dashboard ends up showing
    // a permanently empty panel that looks like "zero" rather than "absent".
    const text = renderPrometheusMetrics(summary(), { projectId: PROJECT });

    const declared = lines(text)
      .filter((line) => line.startsWith("# TYPE "))
      .map((line) => line.split(" ")[2] ?? "");
    const emitted = lines(text)
      .filter((line) => line !== "" && !line.startsWith("#"))
      .map((line) => line.split(/[{ ]/)[0] ?? "");

    for (const name of declared) {
      expect(emitted).toContain(name);
    }
  });

  test("every sample carries the project label, so one scrape target is unambiguous", () => {
    const text = renderPrometheusMetrics(summary(), { projectId: PROJECT });

    for (const line of lines(text)) {
      if (line === "" || line.startsWith("#")) continue;
      expect(line).toContain(`project="${PROJECT}"`);
    }
  });
});

describe("renderPrometheusMetrics - values", () => {
  test("invoice counts are emitted per status", () => {
    const text = renderPrometheusMetrics(summary(), { projectId: PROJECT });

    expect(text).toContain(`timbre_invoices{project="${PROJECT}",status="accepted"} 40`);
    expect(text).toContain(`timbre_invoices{project="${PROJECT}",status="rejected"} 2`);
  });

  test("the stuck count and the backlog are exported, since those are what get alerted on", () => {
    const text = renderPrometheusMetrics(summary(), { projectId: PROJECT });

    expect(text).toContain(`timbre_invoices_stuck{project="${PROJECT}"} 1`);
    expect(text).toContain(`timbre_invoices_non_terminal{project="${PROJECT}"} 3`);
    expect(text).toContain(`timbre_webhook_deliveries_pending{project="${PROJECT}"} 5`);
    expect(text).toContain(`timbre_webhook_deliveries_failed{project="${PROJECT}"} 1`);
  });

  test("ages are exported in SECONDS, which is the convention every dashboard assumes", () => {
    // Emitting milliseconds under a name Prometheus convention reads as seconds
    // is a silent factor-of-1000 error in every alert threshold built on it.
    const text = renderPrometheusMetrics(summary(), { projectId: PROJECT });

    expect(text).toContain(`timbre_invoices_oldest_non_terminal_age_seconds{project="${PROJECT}"} 91`);
    expect(text).toContain(`timbre_invoices_stuck_oldest_age_seconds{project="${PROJECT}"} 1800`);
    expect(text).toContain(`timbre_webhook_deliveries_oldest_pending_age_seconds{project="${PROJECT}"} 4`);
  });

  test("representation render counts and backlog age are exported", () => {
    const text = renderPrometheusMetrics(summary(), { projectId: PROJECT });

    expect(text).toContain(`timbre_representation_renders_pending{project="${PROJECT}"} 2`);
    expect(text).toContain(`timbre_representation_renders_failed{project="${PROJECT}"} 1`);
    // The store already hands this out in seconds, so it must show up
    // unscaled -- unlike the other `*_age_seconds` metrics above, which are
    // converted here from a `*Ms` field.
    expect(text).toContain(`timbre_representation_renders_oldest_pending_age_seconds{project="${PROJECT}"} 30`);
  });

  test("an absent representation render age emits NO sample rather than a zero", () => {
    // Same reasoning as the invoice and webhook ages above: zero would read
    // as "the oldest pending render is brand new" instead of "there is none".
    const text = renderPrometheusMetrics(
      summary({
        representations: { pending: 0, failed: 0, oldestPendingAgeSeconds: null },
      }),
      { projectId: PROJECT },
    );

    expect(text).not.toContain("timbre_representation_renders_oldest_pending_age_seconds{");
    // The counts are still emitted: zero pending renders is a real, useful zero.
    expect(text).toContain(`timbre_representation_renders_pending{project="${PROJECT}"} 0`);
    expect(text).toContain(`timbre_representation_renders_failed{project="${PROJECT}"} 0`);
  });

  test("an absent age emits NO sample rather than a zero", () => {
    // Zero means "the oldest item is brand new", which is the opposite of
    // "there are no items". An alert on `> 300` would never fire either way,
    // but a dashboard would show a healthy flat line for an empty queue and an
    // operator would learn to trust it.
    const text = renderPrometheusMetrics(
      summary({
        invoices: {
          byStatus: { accepted: 1 },
          nonTerminalCount: 0,
          oldestNonTerminalAgeMs: null,
          stuckCount: 0,
          stuckOldestAgeMs: null,
          stuckIds: [],
        },
        webhookDeliveries: { pending: 0, failed: 0, oldestPendingAgeMs: null },
      }),
      { projectId: PROJECT },
    );

    expect(text).not.toContain("timbre_invoices_oldest_non_terminal_age_seconds{");
    expect(text).not.toContain("timbre_invoices_stuck_oldest_age_seconds{");
    expect(text).not.toContain("timbre_webhook_deliveries_oldest_pending_age_seconds{");
    // The counts are still emitted: zero invoices stuck is a real, useful zero.
    expect(text).toContain(`timbre_invoices_stuck{project="${PROJECT}"} 0`);
  });

  test("a project with no invoices still emits its zero counts", () => {
    const text = renderPrometheusMetrics(
      summary({
        invoices: {
          byStatus: {},
          nonTerminalCount: 0,
          oldestNonTerminalAgeMs: null,
          stuckCount: 0,
          stuckOldestAgeMs: null,
          stuckIds: [],
        },
      }),
      { projectId: PROJECT },
    );

    expect(text).toContain(`timbre_invoices_stuck{project="${PROJECT}"} 0`);
    expect(text).toContain(`timbre_invoices_non_terminal{project="${PROJECT}"} 0`);
  });
});

describe("renderPrometheusMetrics - it never exports a secret or an identifier", () => {
  test("stuck invoice IDS are not exported, only their count", () => {
    // The summary endpoint names them because it is an authenticated read for
    // one project. A metrics endpoint is scraped, stored and often shipped to a
    // third-party dashboard, so per-document identifiers do not belong in it --
    // and a label whose values are UUIDs is an unbounded cardinality explosion
    // besides.
    //
    // The stuck id here is deliberately DIFFERENT from the project id, so the
    // assertion is about the invoice leaking and not about the project label,
    // which legitimately carries a UUID.
    const stuckId = "99999999-9999-4999-8999-999999999999";
    const text = renderPrometheusMetrics(
      summary({
        invoices: {
          byStatus: { processing: 1 },
          nonTerminalCount: 1,
          oldestNonTerminalAgeMs: 60_000,
          stuckCount: 1,
          stuckOldestAgeMs: 60_000,
          stuckIds: [stuckId],
        },
      }),
      { projectId: PROJECT },
    );

    expect(text).not.toContain(stuckId);
    expect(text).toContain(`timbre_invoices_stuck{project="${PROJECT}"} 1`);
  });

  test("a status name with awkward characters is escaped rather than breaking the scrape", () => {
    const text = renderPrometheusMetrics(
      summary({
        invoices: {
          byStatus: { 'weird"status\\here': 1 },
          nonTerminalCount: 0,
          oldestNonTerminalAgeMs: null,
          stuckCount: 0,
          stuckOldestAgeMs: null,
          stuckIds: [],
        },
      }),
      { projectId: PROJECT },
    );

    expect(text).toContain('status="weird\\"status\\\\here"');
  });
});
