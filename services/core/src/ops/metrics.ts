import type { OpsSummary } from "./store";

/**
 * Prometheus text exposition for one project (the structured metrics export).
 *
 * ## Why it is project-scoped
 *
 * The API's only authentication is a project key, so a scrape is authenticated
 * as one project and carries that project as a label. A single endpoint
 * aggregating every account is the "cross-account operator view" item 7 also
 * left out, and it wants real operator auth before it wants a renderer -- so it
 * is deliberately still absent rather than approximated here.
 *
 * ## Two rules that are easy to get wrong and expensive to notice
 *
 * **Ages are seconds.** Prometheus convention reads a `_seconds` suffix as
 * seconds, and every dashboard and alert threshold is written on that
 * assumption. Emitting milliseconds under such a name is a silent
 * factor-of-1000 error in every alert built on it.
 *
 * **An absent age emits no sample at all**, rather than zero. Zero means "the
 * oldest item is brand new", which is the opposite of "there are no items". A
 * queue that is empty would otherwise render as a healthy flat line indefinitely
 * and teach an operator to trust a number that means nothing. Counts are
 * different: zero invoices stuck is a real and useful zero, and is emitted.
 *
 * ## What it will not export
 *
 * Individual invoice ids. The summary endpoint names stuck documents because it
 * is an authenticated read for one project; metrics are scraped, retained, and
 * frequently shipped to a third-party dashboard. A per-document identifier does
 * not belong in that pipeline, and a label whose values are UUIDs is an
 * unbounded-cardinality problem besides.
 */

export interface MetricsContext {
  projectId: string;
}

/** Prometheus label values escape backslash, double quote and newline. Nothing else. */
function escapeLabelValue(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n");
}

function labels(pairs: Record<string, string>): string {
  const rendered = Object.entries(pairs)
    .map(([key, value]) => `${key}="${escapeLabelValue(value)}"`)
    .join(",");
  return `{${rendered}}`;
}

/** Milliseconds to seconds, the unit the metric name promises. */
function seconds(ms: number): number {
  return Math.round(ms / 1000);
}

interface Metric {
  name: string;
  help: string;
  type: "gauge" | "counter";
  samples: { labels: Record<string, string>; value: number }[];
}

export function renderPrometheusMetrics(
  summary: OpsSummary,
  context: MetricsContext,
): string {
  const project = { project: context.projectId };

  const metrics: Metric[] = [
    {
      name: "timbre_invoices",
      help: "Invoices held by this project, by lifecycle status.",
      type: "gauge",
      samples: Object.entries(summary.invoices.byStatus).map(([status, count]) => ({
        labels: { ...project, status },
        value: count,
      })),
    },
    {
      name: "timbre_invoices_non_terminal",
      help: "Invoices that have not reached a terminal status. A stuck document is an unfiled document.",
      type: "gauge",
      samples: [{ labels: project, value: summary.invoices.nonTerminalCount }],
    },
    {
      name: "timbre_invoices_stuck",
      help: "Non-terminal invoices older than the configured stuck threshold.",
      type: "gauge",
      samples: [{ labels: project, value: summary.invoices.stuckCount }],
    },
    {
      name: "timbre_invoices_oldest_non_terminal_age_seconds",
      help: "Age of the oldest non-terminal invoice. Absent when there are none.",
      type: "gauge",
      samples:
        summary.invoices.oldestNonTerminalAgeMs === null
          ? []
          : [{ labels: project, value: seconds(summary.invoices.oldestNonTerminalAgeMs) }],
    },
    {
      name: "timbre_invoices_stuck_oldest_age_seconds",
      help: "Age of the oldest stuck invoice. Absent when none are stuck.",
      type: "gauge",
      samples:
        summary.invoices.stuckOldestAgeMs === null
          ? []
          : [{ labels: project, value: seconds(summary.invoices.stuckOldestAgeMs) }],
    },
    {
      name: "timbre_webhook_deliveries_pending",
      help: "Webhook deliveries waiting to be attempted.",
      type: "gauge",
      samples: [{ labels: project, value: summary.webhookDeliveries.pending }],
    },
    {
      name: "timbre_webhook_deliveries_failed",
      help: "Webhook deliveries that exhausted their attempt budget.",
      type: "gauge",
      samples: [{ labels: project, value: summary.webhookDeliveries.failed }],
    },
    {
      name: "timbre_webhook_deliveries_oldest_pending_age_seconds",
      help: "Age of the oldest pending webhook delivery. Absent when none are pending.",
      type: "gauge",
      samples:
        summary.webhookDeliveries.oldestPendingAgeMs === null
          ? []
          : [
              {
                labels: project,
                value: seconds(summary.webhookDeliveries.oldestPendingAgeMs),
              },
            ],
    },
    {
      name: "timbre_representation_renders_pending",
      help: "PDF renders owed to accepted invoices, not yet produced.",
      type: "gauge",
      samples: [{ labels: project, value: summary.representations.pending }],
    },
    {
      name: "timbre_representation_renders_failed",
      help: "PDF renders that exhausted their attempt budget. The invoice stays accepted; only its fourth artifact is missing.",
      type: "gauge",
      samples: [{ labels: project, value: summary.representations.failed }],
    },
    {
      name: "timbre_representation_renders_oldest_pending_age_seconds",
      help: "Age of the oldest pending PDF render. Absent when none are pending.",
      type: "gauge",
      // Already seconds coming out of the store -- no `seconds()` conversion
      // here, unlike the other age metrics above, because there is no `*Ms`
      // twin of this field to convert from.
      samples:
        summary.representations.oldestPendingAgeSeconds === null
          ? []
          : [
              {
                labels: project,
                value: summary.representations.oldestPendingAgeSeconds,
              },
            ],
    },
  ];

  const out: string[] = [];
  for (const metric of metrics) {
    // A TYPE line with no samples under it renders as a permanently empty
    // panel that reads as "zero" rather than "absent", so a metric with nothing
    // to say says nothing at all.
    if (metric.samples.length === 0) continue;

    out.push(`# HELP ${metric.name} ${metric.help}`);
    out.push(`# TYPE ${metric.name} ${metric.type}`);
    for (const sample of metric.samples) {
      out.push(`${metric.name}${labels(sample.labels)} ${sample.value}`);
    }
  }

  // Exactly one trailing newline: the exposition format requires the final
  // line to be terminated, and a blank line at the end is not valid.
  return `${out.join("\n")}\n`;
}
