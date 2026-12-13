/**
 * Sustained-load memory measurement for the representation renderer.
 *
 * The isolate exists to bound the cost of a render that will not finish (see
 * `src/representation/render-worker.ts`). Which isolate it is was decided by
 * this script rather than by argument: `@react-pdf/renderer` grows native,
 * off-heap memory on every render under Bun, so "the isolate is thrown away"
 * is only true if throwing it away actually returns the memory. A worker
 * thread does not; a process does.
 *
 * Usage, inside the rebuilt image (which carries React and the renderer):
 *
 *   docker compose run --rm --no-deps api \
 *     bun scripts/measure-render-memory.ts [renders] [mode]
 *
 * `mode` is `isolate` (the production path) or `inprocess` (the baseline that
 * shows the library's own leak). RSS is sampled after a forced `Bun.gc(true)`
 * so what is reported is retained memory, not allocator slack.
 */
import { join } from "node:path";

import { calculateInvoice } from "../src/fiscal/v4.4/calculator";
import type { CalculatedInvoiceSnapshot } from "../src/fiscal/v4.4/calculator";
import { electronicInvoiceV44InputSchema } from "../src/fiscal/v4.4/invoice-schema";
import type { RepresentationInput } from "../src/representation/renderer";
import { renderInIsolate } from "../src/representation/runner";

const renders = Number(process.argv[2] ?? "200");
const mode = process.argv[3] ?? "isolate";

const fixture = (await Bun.file(
  join(import.meta.dir, "../test/fixtures/fiscal/fe-complete.json"),
).json()) as unknown;

const document = electronicInvoiceV44InputSchema.parse(fixture);
const snapshot: CalculatedInvoiceSnapshot = {
  ...calculateInvoice(document),
  provenance: [],
};
const input: RepresentationInput = {
  documentType: "FE",
  document,
  snapshot,
  clave: document.clave,
  numeroConsecutivo: document.numeroConsecutivo,
  branding: null,
};

const inProcess =
  mode === "inprocess"
    ? (await import("../src/representation/renderer")).renderRepresentation
    : null;

function rssMb(): number {
  Bun.gc(true);
  return process.memoryUsage.rss() / 1024 / 1024;
}

/** Never aborted: this measures the ordinary path, not the timeout path. */
const forever = new AbortController().signal;

const started = Bun.nanoseconds();
const before = rssMb();
let bytes = 0;

for (let index = 1; index <= renders; index += 1) {
  const pdf = inProcess
    ? await inProcess(input)
    : await renderInIsolate(input, forever);
  bytes += pdf.byteLength;

  if (index % 25 === 0 || index === renders) {
    process.stdout.write(
      `${String(index).padStart(4)} renders  rss ${rssMb().toFixed(1)} MB\n`,
    );
  }
}

const after = rssMb();
const seconds = (Bun.nanoseconds() - started) / 1e9;

process.stdout.write(
  `\nmode=${mode} renders=${String(renders)} bytes/pdf=${String(
    Math.round(bytes / renders),
  )}\n` +
    `throughput ${(renders / seconds).toFixed(2)} renders/s\n` +
    `rss ${before.toFixed(1)} -> ${after.toFixed(1)} MB ` +
    `(${(((after - before) * 1024) / renders).toFixed(1)} KB per render)\n`,
);
