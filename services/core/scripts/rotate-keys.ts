/**
 * Re-encrypts every stored secret under the current key.
 *
 *   docker compose exec api bun run keys:rotate -- --dry-run
 *   docker compose exec api bun run keys:rotate
 *
 * ## What it moves
 *
 * The three sealed columns in the schema: `issuer_profiles.certificate_p12`,
 * `issuer_profiles.certificate_password` and
 * `issuer_environment_credentials.hacienda_password`. Every one of them goes
 * through `KeyProvider`, so this routine never touches AES directly.
 *
 * ## The rule it will not break
 *
 * **Verify before writing, always.** A signing certificate is not regenerable:
 * the issuer's key exists in exactly one place, and a row overwritten with an
 * envelope that cannot be opened is a certificate destroyed, not a certificate
 * that needs re-running. So each row is sealed, the sealed bytes are opened
 * again, the result is compared to the plaintext that came out, and only then
 * does the UPDATE happen -- inside its own transaction, one row at a time.
 *
 * One row at a time rather than a batch on purpose. A batched failure halfway
 * through leaves a mixed state that is correct but hard to reason about; a
 * per-row failure leaves that row exactly as it was and the report names it.
 *
 * ## It is safe to run twice
 *
 * A row already sealed under the current key id is skipped, not rewritten.
 * That is what makes this resumable after an interruption, and what makes
 * "run it until it reports zero remaining" a sound way to finish a rotation.
 *
 * ## Before you run it
 *
 * The api and worker must ALREADY be running with the new key configured
 * (`TIMBRE_KEY_CURRENT_ID` / `TIMBRE_KEY_CURRENT`), or they will not be able to
 * open what this writes. The script refuses to start otherwise -- rotation
 * without that ordering is an outage, not a migration.
 */

import { eq } from "drizzle-orm";

import { loadConfig, type AppConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import { issuerEnvironmentCredentials, issuerProfiles } from "../src/db/schema";
import {
  createKeyProvider,
  keyIdOf,
  MalformedEnvelopeError,
  type KeyProvider,
} from "../src/lib/key-provider";

const dryRun = process.argv.includes("--dry-run");

/**
 * The key id every row should end up carrying.
 *
 * For a local key that is just its configured id. For an external key manager
 * it has to be ASKED, because the id records the key VERSION -- `vault:{key}:v3`
 * -- and only the key manager knows which version is current. Guessing would
 * make "already current" wrong in the one direction that matters: rows would be
 * skipped as done while still sealed under a version that is about to be
 * retired.
 */
async function resolveTargetKeyId(config: AppConfig): Promise<string | null> {
  if (config.transitUrl !== undefined && config.transitToken !== undefined) {
    const base = config.transitUrl.replace(/\/+$/, "");
    const mount = config.transitMount.replace(/^\/+|\/+$/g, "");
    const response = await fetch(
      `${base}/v1/${mount}/keys/${encodeURIComponent(config.transitKeyName)}`,
      { headers: { "x-vault-token": config.transitToken } },
    );
    if (!response.ok) {
      throw new Error(
        `The key manager would not report the current version of key ` +
          `${JSON.stringify(config.transitKeyName)} (HTTP ${response.status}). Without it ` +
          `this routine cannot tell a current row from a stale one, so it refuses to guess.`,
      );
    }
    const parsed = (await response.json()) as { data?: { latest_version?: number } };
    const version = parsed.data?.latest_version;
    if (typeof version !== "number") {
      throw new Error("The key manager did not report a latest_version for the key.");
    }
    return `vault:${config.transitKeyName}:v${version}`;
  }

  return config.currentKeyId ?? null;
}

function log(message: string, context: Record<string, unknown> = {}): void {
  console.info(JSON.stringify({ at: new Date().toISOString(), message, ...context }));
}

/**
 * `certificate_p12` is a `bytea` column and holds the envelope raw; the two
 * password columns are `text` and hold it base64-encoded (`db/issuers-store.ts`
 * does the same). The asymmetry is pre-existing and not this script's to
 * change -- but getting it wrong here would write a base64 string into a
 * binary column, so it is spelled out rather than inferred.
 */
function decodeSecretColumn(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, "base64"));
}

function encodeSecretColumn(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

interface Outcome {
  table: string;
  rowId: string;
  column: string;
  status: "moved" | "already-current" | "would-move" | "failed" | "blocked";
  fromKeyId: string | null;
  detail?: string;
}

/**
 * Seals `plaintext`, proves the result opens back to the same bytes, and only
 * then hands it back. See the module note: this is the step that separates a
 * rotation from a destroyed certificate.
 */
async function resealAndVerify(
  provider: KeyProvider,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  const resealed = await provider.seal(plaintext);
  const reopened = await provider.open(resealed);

  if (reopened.length !== plaintext.length) {
    throw new Error(
      `re-encryption verification failed: ${plaintext.length} bytes in, ${reopened.length} out`,
    );
  }
  for (let index = 0; index < plaintext.length; index += 1) {
    if (reopened[index] !== plaintext[index]) {
      throw new Error(
        `re-encryption verification failed: the re-opened value differs at byte ${index}`,
      );
    }
  }
  return resealed;
}

async function main(): Promise<number> {
  const config = loadConfig(process.env);

  const targetKeyId = await resolveTargetKeyId(config);
  if (targetKeyId === null) {
    console.error(
      JSON.stringify({
        error:
          "Nothing to rotate TO. Configure either an external key manager " +
          "(TIMBRE_TRANSIT_URL/TIMBRE_TRANSIT_TOKEN) or a named local key " +
          "(TIMBRE_KEY_CURRENT_ID/TIMBRE_KEY_CURRENT) on the api and worker FIRST, let them " +
          "restart, and only then run this. Writing envelopes the running services cannot " +
          "open would be an outage.",
      }),
    );
    return 2;
  }

  const provider = createKeyProvider(config);
  const { db, close } = createDatabase(config.databaseUrl);
  const outcomes: Outcome[] = [];

  log(dryRun ? "rotation dry run starting" : "rotation starting", { targetKeyId });

  try {
    // -- issuer_profiles: the certificate and its PIN ----------------------

    const profiles = await db
      .select({
        id: issuerProfiles.id,
        certificateP12: issuerProfiles.certificateP12,
        certificatePassword: issuerProfiles.certificatePassword,
      })
      .from(issuerProfiles);

    for (const row of profiles) {
      const columns: { column: string; value: Uint8Array }[] = [
        { column: "certificate_p12", value: row.certificateP12 },
        {
          column: "certificate_password",
          value: decodeSecretColumn(row.certificatePassword),
        },
      ];

      const updates: Record<string, Uint8Array> = {};
      let rowFailed = false;

      for (const { column, value } of columns) {
        let fromKeyId: string | null;
        try {
          fromKeyId = keyIdOf(value);
        } catch (error) {
          // A corrupt row is reported, never rewritten: re-sealing bytes we
          // cannot open would replace an unreadable value with a different
          // unreadable value and destroy the evidence of what went wrong.
          outcomes.push({
            table: "issuer_profiles",
            rowId: row.id,
            column,
            status: "failed",
            fromKeyId: null,
            detail:
              error instanceof MalformedEnvelopeError
                ? `${error.message} — reported, not rewritten`
                : String(error),
          });
          rowFailed = true;
          continue;
        }

        if (fromKeyId === targetKeyId) {
          outcomes.push({
            table: "issuer_profiles",
            rowId: row.id,
            column,
            status: "already-current",
            fromKeyId,
          });
          continue;
        }

        try {
          const plaintext = await provider.open(value);
          const resealed = await resealAndVerify(provider, plaintext);
          updates[column] = resealed;
          outcomes.push({
            table: "issuer_profiles",
            rowId: row.id,
            column,
            status: dryRun ? "would-move" : "moved",
            fromKeyId,
          });
        } catch (error) {
          outcomes.push({
            table: "issuer_profiles",
            rowId: row.id,
            column,
            status: "failed",
            fromKeyId,
            detail: String(error),
          });
          rowFailed = true;
        }
      }

      // Both columns move together or neither does: a profile holding a
      // certificate under the new key and a PIN under the old one is a state
      // nothing else in the codebase expects to see.
      //
      // So when one column fails, the other one is NOT going to move either,
      // and reporting it as `would-move` would promise work this routine will
      // never do -- which makes "run it until nothing is left" a loop that
      // never ends. Downgrade it to `blocked` instead.
      if (rowFailed) {
        for (const outcome of outcomes) {
          if (
            outcome.table === "issuer_profiles" &&
            outcome.rowId === row.id &&
            (outcome.status === "moved" || outcome.status === "would-move")
          ) {
            outcome.status = "blocked";
            outcome.detail = "a sibling column on this row could not be rotated";
          }
        }
      }

      if (!dryRun && !rowFailed && Object.keys(updates).length > 0) {
        await db.transaction(async (tx) => {
          await tx
            .update(issuerProfiles)
            .set({
              ...(updates.certificate_p12 !== undefined
                ? { certificateP12: updates.certificate_p12 }
                : {}),
              ...(updates.certificate_password !== undefined
                ? { certificatePassword: encodeSecretColumn(updates.certificate_password) }
                : {}),
            })
            .where(eq(issuerProfiles.id, row.id));
        });
      }
    }

    // -- issuer_environment_credentials: the IdP password ------------------

    const credentials = await db
      .select({
        id: issuerEnvironmentCredentials.id,
        haciendaPassword: issuerEnvironmentCredentials.haciendaPassword,
      })
      .from(issuerEnvironmentCredentials);

    for (const row of credentials) {
      let fromKeyId: string | null;
      try {
        fromKeyId = keyIdOf(decodeSecretColumn(row.haciendaPassword));
      } catch (error) {
        outcomes.push({
          table: "issuer_environment_credentials",
          rowId: row.id,
          column: "hacienda_password",
          status: "failed",
          fromKeyId: null,
          detail: String(error),
        });
        continue;
      }

      if (fromKeyId === targetKeyId) {
        outcomes.push({
          table: "issuer_environment_credentials",
          rowId: row.id,
          column: "hacienda_password",
          status: "already-current",
          fromKeyId,
        });
        continue;
      }

      try {
        const plaintext = await provider.open(decodeSecretColumn(row.haciendaPassword));
        const resealed = await resealAndVerify(provider, plaintext);
        if (!dryRun) {
          await db.transaction(async (tx) => {
            await tx
              .update(issuerEnvironmentCredentials)
              .set({ haciendaPassword: encodeSecretColumn(resealed) })
              .where(eq(issuerEnvironmentCredentials.id, row.id));
          });
        }
        outcomes.push({
          table: "issuer_environment_credentials",
          rowId: row.id,
          column: "hacienda_password",
          status: dryRun ? "would-move" : "moved",
          fromKeyId,
        });
      } catch (error) {
        outcomes.push({
          table: "issuer_environment_credentials",
          rowId: row.id,
          column: "hacienda_password",
          status: "failed",
          fromKeyId,
          detail: String(error),
        });
      }
    }

    // -- Report ------------------------------------------------------------

    const counts = {
      moved: 0,
      "already-current": 0,
      "would-move": 0,
      failed: 0,
      blocked: 0,
    };
    for (const outcome of outcomes) counts[outcome.status] += 1;

    log("rotation finished", { targetKeyId, dryRun, ...counts });

    for (const outcome of outcomes) {
      if (outcome.status !== "failed") continue;
      // Never the secret, never the envelope -- the row id and the reason.
      log("secret could not be rotated", {
        table: outcome.table,
        rowId: outcome.rowId,
        column: outcome.column,
        sealedUnder: outcome.fromKeyId,
        detail: outcome.detail,
      });
    }

    const remaining = counts.moved + counts["would-move"] + counts.failed + counts.blocked;
    if (counts.failed > 0 || counts.blocked > 0) {
      log("ROTATION INCOMPLETE", {
        failed: counts.failed,
        blocked: counts.blocked,
        note:
          "Every failed row is exactly as it was, and a `blocked` column belongs to a row " +
          "another column held back. Do NOT retire the old key: something still needs it.",
      });
      return 1;
    }
    if (!dryRun && remaining === 0) {
      log("nothing left to rotate", {
        note: `Every stored secret is sealed under ${targetKeyId}. The previous key can be retired.`,
      });
    }
    return 0;
  } finally {
    await close();
  }
}

process.exit(await main());
