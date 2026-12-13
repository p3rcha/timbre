import { loadRuntimeConfig } from "../src/config";
import { localMasterKeyProvider } from "../src/lib/key-provider";
import { resolveSandboxGate } from "../src/e2e/sandbox-credentials";
import {
  runSandboxAcceptance,
  SandboxAcceptanceError,
} from "../src/e2e/sandbox-harness";

/**
 * Operator-facing wrapper around the sandbox acceptance harness — the same code
 * `bun run test:sandbox` exercises, runnable outside the test runner when you
 * want a one-shot check against Hacienda's sandbox with readable output.
 *
 * It obeys the same two-part gate as the test — the explicit
 * `TIMBRE_SANDBOX_ACCEPTANCE=true` opt-in (which `bun run sandbox:smoke` sets
 * inline) plus mounted credentials — so there is exactly one rule for "may this
 * submit a real document", not one per entry point.
 *
 * Exit codes: 0 accepted, 1 anything else (rejected, timed out, misconfigured),
 * 2 gate closed. It prints the redacted evidence record and never a credential.
 */

export const EXIT_ACCEPTED = 0;
export const EXIT_FAILED = 1;
/** The opt-in flag or the credentials are absent; nothing was submitted. */
export const EXIT_GATE_CLOSED = 2;

export async function runSandboxSmoke(): Promise<number> {
  const gate = await resolveSandboxGate(process.env);
  if (!gate.enabled) {
    console.error(gate.reason);
    return EXIT_GATE_CLOSED;
  }

  const config = loadRuntimeConfig();
  try {
    const evidence = await runSandboxAcceptance({
      databaseUrl: config.databaseUrl,
      keyProvider: localMasterKeyProvider(config.masterKey),
      config,
      credentials: gate.credentials,
      log: (message, context) => console.info(message, context ?? {}),
    });
    console.info("Hacienda sandbox acceptance PASSED");
    console.info(JSON.stringify(evidence, null, 2));
    return EXIT_ACCEPTED;
  } catch (error) {
    if (error instanceof SandboxAcceptanceError) {
      console.error(`Hacienda sandbox acceptance FAILED: ${error.message}`);
      if (error.evidence) {
        console.error(JSON.stringify(error.evidence, null, 2));
      }
      return EXIT_FAILED;
    }
    console.error("Hacienda sandbox acceptance FAILED", {
      // The message may quote a request; only the error's shape is printed.
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
    throw error;
  }
}

if (import.meta.main) {
  process.exitCode = await runSandboxSmoke();
}
