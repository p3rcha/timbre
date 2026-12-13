/**
 * Ingest a normalized CAByS snapshot.
 *
 * An operator action, not a tenant one, so this is a script rather than an
 * endpoint: loading a catalog decides what tax every future invoice derives,
 * and that should require shell access, not an API token.
 *
 *   bun scripts/ingest-cabys.ts <path> --effective-from 2026-06-01 [--activate]
 *
 * Ingestion is idempotent by content: re-running with the same file reports the
 * existing version and writes nothing. Activation is deliberately opt-in so a
 * catalog can be loaded and inspected before it becomes authoritative.
 */

import { createDatabase } from "../src/db/client";
import { loadConfig } from "../src/config";
import { activateCabysVersion, ingestCabysSnapshot } from "../src/cabys/ingest";
import { parseCabysSnapshot } from "../src/cabys/snapshot";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

// Parsed positionally so a flag's value (e.g. the date after
// --effective-from) can never be mistaken for the path, regardless of
// argument order: --effective-from consumes the token right after it,
// --activate is a standalone flag, and whatever positional argument is left
// over is the path.
const rawArgs = process.argv.slice(2);
const positional: string[] = [];
let effectiveFrom: string | undefined;

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i]!;
  if (arg === "--effective-from") {
    effectiveFrom = rawArgs[++i];
  } else if (!arg.startsWith("--")) {
    positional.push(arg);
  }
}

const [path] = positional;
if (!path) fail("usage: ingest-cabys.ts <path> --effective-from YYYY-MM-DD [--activate]");

if (!effectiveFrom || !ISO_DATE.test(effectiveFrom)) {
  fail("--effective-from YYYY-MM-DD is required");
}

const file = Bun.file(path);
if (!(await file.exists())) fail(`no such file: ${path}`);

const bytes = new Uint8Array(await file.arrayBuffer());
const digest = await crypto.subtle.digest("SHA-256", bytes);
const sourceSha256 = Array.from(new Uint8Array(digest))
  .map((byte) => byte.toString(16).padStart(2, "0"))
  .join("");

const rows = parseCabysSnapshot(new TextDecoder().decode(bytes));
console.log(`parsed ${rows.length} codes from ${path}`);
console.log(`sha256 ${sourceSha256}`);

const config = loadConfig(process.env);
const { db, close } = createDatabase(config.databaseUrl);

try {
  const result = await ingestCabysSnapshot(db, {
    sourceUri: path,
    sourceSha256,
    effectiveFrom,
    rows,
  });

  if (result.alreadyIngested) {
    console.log(
      `already ingested as version ${result.versionId} (effective ${result.effectiveFrom}); nothing written`,
    );
  } else {
    console.log(`ingested version ${result.versionId} (${result.codeCount} codes, inactive)`);
  }

  if (process.argv.includes("--activate")) {
    await activateCabysVersion(db, result.versionId);
    // Print the STORED effective date, not the requested one: they are the
    // same for a fresh ingest, but `ingestCabysSnapshot` refuses a mismatch
    // rather than silently keeping the old one, so this is always accurate.
    console.log(`activated version ${result.versionId} effective ${result.effectiveFrom}`);
  } else {
    console.log("not activated -- re-run with --activate once the contents look right");
  }
} finally {
  await close();
}
