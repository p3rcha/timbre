import type { InvariantViolation, LoadSequenceRow } from "./invariants";
import type { LoadSummary } from "./metrics";

/**
 * Rendering for a load or chaos run.
 *
 * An overnight run's output has exactly one reader: somebody the next morning
 * who was not there. So the report leads with the verdict, states the invariant
 * violations before any performance number, and never reports a number it does
 * not have (`null` renders as `-`, not as `0`, because a zero latency reads as
 * "instant" and is the most flattering possible lie about a phase that recorded
 * nothing).
 */

export interface LoadRunReport {
  runId: string;
  startedAt: string;
  finishedAt: string;
  config: Record<string, unknown>;
  sustained: LoadSummary;
  drained: boolean;
  drainWaitedMs: number;
  invoicesPersisted: number;
  acceptedCreates: number;
  refusedCreates: number;
  unexpectedOutcomes: { index: number; status: number; body: unknown }[];
  statusCounts: Record<string, number>;
  sequences: readonly LoadSequenceRow[];
  stubStats: Record<string, number> | null;
  violations: readonly InvariantViolation[];
  expectedAcceptedHint?: number;
  /** Invoices that died terminally. Terminal is not the same as successful. */
  permanentErrors: number;
  pipelineFailureRatio: number;
  pipelineHealthy: boolean;
  maxPermanentErrors: number;
  /** Distinct failure reasons, so a broken run explains itself in the report. */
  lastErrors: { error: string; count: number }[];
  /**
   * How many claves the no-duplicate-filing check actually covered. Zero means
   * it did not run, which the report must say rather than implying it held.
   */
  clavesAdjudicated: number;
  /**
   * Creates the API refused because the project rate limit was reached. The
   * service behaving correctly at its ceiling -- but a phase that shed most of
   * its requests measured the limiter rather than the database.
   */
  shedCreates: number;
  /** The per-project request ceiling these numbers were taken under. */
  rateLimit: { before: number | null; applied: number | null };
  /**
   * Faults this run asked the stub for that the stub never actually produced.
   * A run that claims to have been attacked and was not is worse than a
   * failing one, so any entry here fails the run.
   */
  faultsNotFired: string[];
}

function ms(value: number | null): string {
  return value === null ? "-" : `${value.toFixed(1)} ms`;
}

function rate(value: number | null): string {
  return value === null ? "-" : `${value.toFixed(1)}/s`;
}

function table(headers: string[], rows: string[][]): string {
  const head = `| ${headers.join(" | ")} |`;
  const rule = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${row.join(" | ")} |`).join("\n");
  return rows.length === 0 ? `${head}\n${rule}` : `${head}\n${rule}\n${body}`;
}

export function renderMarkdownReport(report: LoadRunReport): string {
  const passed =
    report.violations.length === 0 &&
    report.unexpectedOutcomes.length === 0 &&
    report.drained &&
    report.pipelineHealthy &&
    report.faultsNotFired.length === 0;

  const sections: string[] = [];

  sections.push(`# Load run ${report.runId}`);
  sections.push(
    passed
      ? `**PASSED.** No fiscal invariant was violated, every request settled the way it was built to, and the queue drained.`
      : `**FAILED.** See the verdict below before reading any performance number.`,
  );

  // -- The verdict, first --------------------------------------------------

  if (report.violations.length > 0) {
    sections.push(`## Fiscal invariants violated (${report.violations.length})`);
    sections.push(
      `Each of these is a defect in issuance, not a performance observation.`,
    );
    for (const violation of report.violations) {
      sections.push(
        `### ${violation.invariant}\n\n${violation.detail}\n\n` +
          "```json\n" +
          `${JSON.stringify(violation.evidence, null, 2)}\n` +
          "```",
      );
    }
  } else {
    sections.push(
      `## Fiscal invariants\n\nAll held: no duplicate consecutive, no duplicate clave, no gap ` +
        `in the consumed range, no consecutive consumed by a refusal, and every ` +
        `NumeroConsecutivo agrees with the number its sequence handed out.\n\n` +
        (report.clavesAdjudicated > 0
          ? `The no-duplicate-filing check was adjudicated over ${report.clavesAdjudicated} ` +
            `clave(s) against the stub's own POST/loss ledger.`
          : `**The no-duplicate-filing check was NOT evaluated** — no submission ledger was ` +
            `available, so this run says nothing about whether a document was filed twice.`),
    );
  }

  if (report.faultsNotFired.length > 0) {
    sections.push(
      `## A requested fault never fired\n\n` +
        `This run asked the stub to misbehave and it did not. Everything below therefore ` +
        `measures a Hacienda that behaved perfectly while the run claimed to be attacking it.\n\n` +
        report.faultsNotFired.map((failure) => `- ${failure}`).join("\n"),
    );
  }

  if (!report.pipelineHealthy) {
    sections.push(
      `## The pipeline failed wholesale (${report.permanentErrors} of ${report.invoicesPersisted}, ` +
        `${(report.pipelineFailureRatio * 100).toFixed(1)}%)\n\n` +
        `\`permanent_error\` is a TERMINAL status, so every fiscal invariant above can hold over a ` +
        `run in which nothing was ever filed. Read the numbers below as measurements of a broken ` +
        `pipeline, not of a working one. The tolerance is \`LOAD_MAX_PERMANENT_ERRORS\` ` +
        `(${report.maxPermanentErrors}).` +
        (report.lastErrors.length === 0
          ? ""
          : `\n\n` +
            table(
              ["failure", "count"],
              report.lastErrors.map((row) => [`\`${row.error}\``, String(row.count)]),
            )),
    );
  }

  if (report.unexpectedOutcomes.length > 0) {
    sections.push(
      `## Requests that settled the wrong way (${report.unexpectedOutcomes.length})\n\n` +
        `A request built to be refused that succeeded means a fiscal refusal did not fire; ` +
        `a request built to succeed that was refused means the run's own payloads are wrong. ` +
        `Either way the run's numbers cannot be trusted until this is explained.\n\n` +
        "```json\n" +
        `${JSON.stringify(report.unexpectedOutcomes.slice(0, 20), null, 2)}\n` +
        "```",
    );
  }

  if (!report.drained) {
    sections.push(
      `## The queue did not drain\n\nWaited ${report.drainWaitedMs} ms and invoices were still ` +
        `non-terminal. Terminal-state invariants were NOT evaluated, because a run stopped at its ` +
        `deadline has a legitimate reason for stragglers.`,
    );
  }

  // -- Then the numbers ----------------------------------------------------

  sections.push(
    `## Issuance latency (sustained phase)\n\n` +
      table(
        ["requests", "accepted", "refused", "min", "p50", "p95", "p99", "max", "throughput"],
        [
          [
            String(report.sustained.total),
            String(report.sustained.ok),
            String(report.sustained.failed),
            ms(report.sustained.min),
            ms(report.sustained.p50),
            ms(report.sustained.p95),
            ms(report.sustained.p99),
            ms(report.sustained.max),
            rate(report.sustained.throughputPerSecond),
          ],
        ],
      ) +
      `\n\nLatency is the full \`POST /core/v1/invoices\` round trip with \`finalize: true\` — ` +
      `derivation, numbering under the row lock, the frozen snapshot and the enqueue. It does NOT ` +
      `include signing or submission, which are the worker's and are measured by the drain below.`,
  );

  if (report.shedCreates > 0) {
    const share = (report.shedCreates / Math.max(report.sustained.total, 1)) * 100;
    sections.push(
      `### Load shed by the rate limiter (${report.shedCreates}, ${share.toFixed(1)}%)\n\n` +
        `The API refused these with \`rate_limit_exceeded\`. That is the project's rate limit ` +
        `doing its job, not a defect — but it means this phase's ceiling is the LIMITER, not ` +
        `the database or the row lock. The accepted requests below still contended for the same ` +
        `sequence row, so the fiscal invariants are as meaningful as ever; the throughput number ` +
        `is not a capacity measurement. Raise the project's \`rate_limit\` to measure past it.`,
    );
  }

  const codes = Object.entries(report.sustained.byCode).sort((a, b) => b[1] - a[1]);
  if (codes.length > 0) {
    sections.push(
      `### Refusals by code\n\n` +
        table(["code", "count"], codes.map(([code, count]) => [code, String(count)])),
    );
  }

  sections.push(
    `## Pipeline\n\n` +
      table(
        ["persisted invoices", "drained", "drain wait"],
        [
          [
            String(report.invoicesPersisted),
            report.drained ? "yes" : "no",
            `${report.drainWaitedMs} ms`,
          ],
        ],
      ),
  );

  const statuses = Object.entries(report.statusCounts).sort((a, b) => b[1] - a[1]);
  if (statuses.length > 0) {
    sections.push(
      `### Final statuses\n\n` +
        table(["status", "count"], statuses.map(([status, count]) => [status, String(count)])),
    );
  }

  if (report.sequences.length > 0) {
    sections.push(
      `### Sequences after the run\n\n` +
        table(
          ["environment", "branch", "terminal", "type", "next consecutive"],
          report.sequences.map((row) => [
            row.environment,
            row.branchCode,
            row.terminalCode,
            row.documentType,
            String(row.nextConsecutiveNumber),
          ]),
        ),
    );
  }

  if (report.stubStats !== null) {
    const entries = Object.entries(report.stubStats).sort((a, b) => a[0].localeCompare(b[0]));
    sections.push(
      `## What the Hacienda stub served\n\n` +
        table(["metric", "count"], entries.map(([key, value]) => [key, String(value)])) +
        `\n\nThis is a STUB, not Hacienda. Nothing in this run was filed with the tax authority.`,
    );
  }

  sections.push(
    `## Run configuration\n\n` +
      `Project request ceiling during this run: **${report.rateLimit.applied ?? report.rateLimit.before ?? "unknown"}** ` +
      `per rate-limit window` +
      (report.rateLimit.applied === null
        ? ` (the configured value, unchanged).`
        : `, RAISED from ${report.rateLimit.before ?? "unknown"} by \`LOAD_RAISE_RATE_LIMIT\`. These ` +
          `numbers are therefore not the ones a default deployment would produce.`) +
      `\n\n` +
      "```json\n" +
      `${JSON.stringify(report.config, null, 2)}\n` +
      "```",
  );

  sections.push(
    `---\n\nStarted ${report.startedAt}, finished ${report.finishedAt}.`,
  );

  return sections.join("\n\n");
}
