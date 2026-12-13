/**
 * Serves `src/testing/hacienda-stub.ts` over HTTP for the load and chaos runs.
 *
 * This is a thin shell on purpose: every behaviour lives in the stub, which is
 * unit-tested, and this file only binds a port and reads the starting policy
 * from the environment. It is wired in by `compose.load.yaml` and by nothing
 * else — the default `docker compose up` topology talks to the real Hacienda,
 * and keeping the stub out of it is what stops a stubbed stack from being
 * started by accident.
 */

import {
  createHaciendaStub,
  DEFAULT_STUB_POLICY,
  type HaciendaStubPolicy,
} from "../src/testing/hacienda-stub";

function numberFrom(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${name} must be a finite number, received ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function optionalNumberFrom(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  return numberFrom(name, 0);
}

const policy: HaciendaStubPolicy = {
  latencyMs: numberFrom("STUB_LATENCY_MS", DEFAULT_STUB_POLICY.latencyMs),
  submitThrottleRate: numberFrom(
    "STUB_SUBMIT_THROTTLE_RATE",
    DEFAULT_STUB_POLICY.submitThrottleRate,
  ),
  submitLostRate: numberFrom("STUB_SUBMIT_LOST_RATE", DEFAULT_STUB_POLICY.submitLostRate),
  submitErrorRate: numberFrom("STUB_SUBMIT_ERROR_RATE", DEFAULT_STUB_POLICY.submitErrorRate),
  retryAfterSeconds: optionalNumberFrom("STUB_RETRY_AFTER_SECONDS"),
  queryErrorRate: numberFrom("STUB_QUERY_ERROR_RATE", DEFAULT_STUB_POLICY.queryErrorRate),
  registryUnknownRate: numberFrom(
    "STUB_REGISTRY_UNKNOWN_RATE",
    DEFAULT_STUB_POLICY.registryUnknownRate,
  ),
  registryErrorRate: numberFrom(
    "STUB_REGISTRY_ERROR_RATE",
    DEFAULT_STUB_POLICY.registryErrorRate,
  ),
  processingQueries: numberFrom("STUB_PROCESSING_QUERIES", DEFAULT_STUB_POLICY.processingQueries),
  rejectRate: numberFrom("STUB_REJECT_RATE", DEFAULT_STUB_POLICY.rejectRate),
};

const seed = numberFrom("STUB_SEED", 1);
const port = numberFrom("STUB_PORT", 4000);

const stub = createHaciendaStub({ policy, seed });

Bun.serve({
  port,
  // A submission carrying a large signed document must not be truncated into a
  // parse failure that would read, in the report, as a Timbre defect.
  maxRequestBodySize: 32 * 1024 * 1024,
  fetch: (request) => stub.handle(request),
});

console.info(
  JSON.stringify({
    message: "Hacienda stub listening",
    port,
    seed,
    policy,
    warning: "NOT Hacienda. Never point a production issuer at this.",
  }),
);
