import { expect, test } from "bun:test";
import { join } from "node:path";

/**
 * Turning error reporting on must change nothing else about the process.
 *
 * `Sentry.init` installs default integrations that wrap `Bun.serve`,
 * the global `fetch`, `console` and the process's crash handlers. None of
 * that runs without a DSN, so every test passed while the first production
 * deploy with a DSN broke the API behind its proxy. This
 * turns the reporter on with a DSN, in a separate process, and requires every
 * one of those globals to be exactly the object it was before.
 */
const probe = join(import.meta.dir, "../testing/error-reporter-isolation-probe.ts");

function runProbe(...args: string[]): unknown {
  const run = Bun.spawnSync(["bun", probe, ...args], { env: { ...process.env } });
  expect(run.exitCode).toBe(0);
  return JSON.parse(run.stdout.toString().trim().split("\n").at(-1) ?? "");
}

test("a configured reporter replaces no runtime global", () => {
  expect(runProbe()).toEqual({ replaced: [] });
});

test("with no default integrations, an event still leaves, scrubbed", () => {
  expect(runProbe("send")).toEqual({
    events: 1,
    carriesSql: true,
    carriesParams: false,
    carriesContext: true,
  });
});
