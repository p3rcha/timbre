/**
 * Operator CLI: archive fiscal artifacts older than the retention window and
 * remove them from the hot database ONLY after a byte-verified cold copy
 * exists at the sink.
 *
 *   TIMBRE_ARTIFACT_ARCHIVE_DIR=/var/lib/timbre/archive \
 *   TIMBRE_ARTIFACT_RETENTION_DAYS=1825 \
 *   docker compose run --rm api bun run artifacts:archive
 *
 * The archive directory must live on a mounted volume with backup coverage;
 * deletion without a verified copy never happens by construction.
 */

import { loadRuntimeConfig } from "../src/config";
import { createDatabase } from "../src/db/client";
import { createInvoiceRepository } from "../src/invoices/repository";
import {
  archiveBatch,
  filesystemArchiveSink,
} from "../src/invoices/artifact-archive";

const DEFAULT_RETENTION_DAYS = 1_825;
const BATCH_SIZE = 500;

async function main(): Promise<number> {
  const archiveDir = process.env.TIMBRE_ARTIFACT_ARCHIVE_DIR;
  if (!archiveDir) {
    console.error(
      "TIMBRE_ARTIFACT_ARCHIVE_DIR is required -- refusing to guess where fiscal evidence should live",
    );
    return 2;
  }
  // Compose forwards an EMPTY string when the variable is unset in .env;
  // empty must mean "use the default", not zero.
  const retentionRaw = process.env.TIMBRE_ARTIFACT_RETENTION_DAYS?.trim();
  const retentionDays = retentionRaw ? Number(retentionRaw) : DEFAULT_RETENTION_DAYS;
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    console.error("TIMBRE_ARTIFACT_RETENTION_DAYS must be a positive number");
    return 2;
  }

  const config = loadRuntimeConfig();
  const database = createDatabase(config.databaseUrl);
  const repository = createInvoiceRepository(database.db);
  const sink = filesystemArchiveSink(archiveDir);
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000);

  let archived = 0;
  let alreadyArchived = 0;
  let deleted = 0;

  try {
    // Loop until a batch returns nothing: every deleted row shrinks the next
    // candidate set, so this terminates even on a first-ever full run.
    for (;;) {
      const candidates = await repository.listArchivableArtifacts(
        cutoff,
        BATCH_SIZE,
      );
      if (candidates.length === 0) break;

      const { outcome, deletable } = await archiveBatch(candidates, sink);

      let batchDeleted = 0;
      for (const artifact of deletable) {
        const removed = await repository.deleteArtifactByHash(
          artifact.invoiceId,
          artifact.artifactType,
          artifact.sha256,
        );
        if (removed) batchDeleted += 1;
      }

      archived += outcome.archived;
      alreadyArchived += outcome.alreadyArchived;
      deleted += batchDeleted;
      console.info("archive batch", {
        candidates: candidates.length,
        archived: outcome.archived,
        alreadyArchived: outcome.alreadyArchived,
        deleted: batchDeleted,
      });

      if (batchDeleted === 0 && outcome.archived === 0) {
        // Everything in the batch was already-archived-but-not-deleted rows
        // whose hashes moved; stopping avoids an infinite loop.
        break;
      }
    }
  } finally {
    await database.close();
  }

  console.info("artifact archival complete", {
    cutoff: cutoff.toISOString(),
    retentionDays,
    archived,
    alreadyArchived,
    deleted,
  });
  return 0;
}

process.exitCode = await main();
