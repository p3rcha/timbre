import { describe, expect, test } from "bun:test";

import { loadConfig } from "../config";
import { resolveSandboxGate } from "./sandbox-credentials";

import { localMasterKeyProvider } from "../lib/key-provider";import {
  runSandboxAcceptance,
  SandboxAcceptanceError,
  type SandboxEvidence,
} from "./sandbox-harness";

/**
 * The release gate: submit a complete FE 4.4 document to Hacienda's
 * real sandbox and require an official `aceptado`.
 *
 * Run it with `bun run test:sandbox` inside the API container, with the sandbox
 * certificate and IdP credentials mounted (see `docs/compuerta-sandbox.md`).
 *
 * Two conditions must BOTH hold before anything is sent: the explicit
 * `TIMBRE_SANDBOX_ACCEPTANCE=true` opt-in (which `test:sandbox` sets inline) and
 * the mounted credentials. That is deliberate — a plain `bun test` on a machine
 * that happens to have credentials mounted must not file a document with the tax
 * authority. Otherwise it SKIPS with a message naming what is missing; it never
 * fabricates a pass, and it never prints a credential.
 *
 * Everything downstream of the submission is verified from stored state, not
 * from the in-memory run: the artifacts are re-read through the authorized
 * download path, their recorded hashes are recomputed from the served bytes, and
 * the signed document is re-verified independently.
 */

const gate = await resolveSandboxGate(process.env);

const describeSandbox = gate.enabled ? describe : describe.skip;

if (!gate.enabled) {
  console.info(gate.reason);
}

describeSandbox("Hacienda sandbox acceptance", () => {
  test(
    "a complete FE 4.4 document is accepted by Hacienda sandbox",
    async () => {
      if (!gate.enabled) {
        throw new Error("unreachable: the suite is skipped when the gate is off");
      }
      const config = loadConfig(process.env);

      let evidence: SandboxEvidence;
      try {
        evidence = await runSandboxAcceptance({
          databaseUrl: config.databaseUrl,
          keyProvider: localMasterKeyProvider(config.masterKey),
          config,
          credentials: gate.credentials,
          deadlineMs: 150_000,
          log: (message, context) => console.info(message, context ?? {}),
        });
      } catch (error) {
        if (error instanceof SandboxAcceptanceError && error.evidence) {
          // A rejection is a real, reportable outcome — print the redacted
          // evidence so the failure is diagnosable — but it does not satisfy
          // the release gate.
          console.error(
            "Sandbox acceptance evidence (not accepted)",
            error.evidence,
          );
        }
        throw error;
      }

      console.info("Sandbox acceptance evidence", evidence);

      expect(evidence.environment).toBe("sandbox");
      expect(evidence.accepted).toBe(true);
      expect(evidence.status).toBe("accepted");
      expect(evidence.clave).toMatch(/^\d{50}$/);
      expect(evidence.numeroConsecutivo).toMatch(/^\d{20}$/);

      // The signed document Hacienda accepted is the one Timbre stored, and it
      // independently re-verifies.
      expect(evidence.signedXmlVerified).toBe(true);
      const types = evidence.artifacts.map((artifact) => artifact.type);
      expect(types).toContain("generated_xml");
      expect(types).toContain("signed_xml");
      for (const artifact of evidence.artifacts) {
        expect(artifact.hashMatches).toBe(true);
        expect(artifact.bytes).toBeGreaterThan(0);
      }
    },
    // The bounded deadline inside the harness is the real limit; this is the
    // outer guard so a hung network cannot hang the suite.
    180_000,
  );
});
