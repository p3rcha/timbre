/**
 * Run as its own process by `lib/error-reporter.isolation.test.ts`: turns the
 * error reporter on with a DSN nothing listens on, and prints which runtime
 * globals the SDK replaced. A separate process, because a Sentry client is
 * global state that would otherwise outlive the test into every other file.
 */
import { createErrorReporter } from "../lib/error-reporter";

/*
 * `send` mode: point the reporter at a local stand-in for Sentry and report
 * one query failure, to prove events still leave and leave scrubbed.
 */
if (process.argv[2] === "send") {
  const received: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      received.push(await request.text());
      return new Response("{}");
    },
  });
  const reporter = createErrorReporter({
    dsn: `http://public@127.0.0.1:${server.port}/1`,
    environment: "isolation-probe",
    service: "isolation-probe",
  });
  reporter.exception(
    new Error(
      'Failed query: select 1 from "electronic_invoices"\nparams: pagos@elsol.cr',
    ),
    { invoiceId: "inv-1" },
  );
  await reporter.flush();
  server.stop(true);
  const body = received.join("\n");
  console.log(
    JSON.stringify({
      events: received.length,
      carriesSql: body.includes("electronic_invoices"),
      carriesParams: body.includes("pagos@elsol.cr"),
      carriesContext: body.includes("inv-1"),
    }),
  );
  process.exit(0);
}

const before = {
  fetch: globalThis.fetch,
  serve: Bun.serve,
  consoleError: console.error,
  consoleLog: console.log,
  uncaughtException: process.listenerCount("uncaughtException"),
  unhandledRejection: process.listenerCount("unhandledRejection"),
};

createErrorReporter({
  dsn: "http://public@127.0.0.1:9/1",
  environment: "isolation-probe",
  service: "isolation-probe",
});

const replaced = [
  globalThis.fetch !== before.fetch && "fetch",
  Bun.serve !== before.serve && "Bun.serve",
  console.error !== before.consoleError && "console.error",
  console.log !== before.consoleLog && "console.log",
  process.listenerCount("uncaughtException") !== before.uncaughtException &&
    "uncaughtException handler",
  process.listenerCount("unhandledRejection") !== before.unhandledRejection &&
    "unhandledRejection handler",
].filter(Boolean);

console.log(JSON.stringify({ replaced }));
process.exit(0);
