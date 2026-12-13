/**
 * Artifact retention/archival.
 *
 * The signed XML and Hacienda's response are fiscal evidence that CANNOT be
 * regenerated later (the signing key rotates; Hacienda re-serves nothing), so
 * "retention" means verified cold copy first, deletion second. The archive
 * sink is a filesystem directory by default -- mount a volume -- and the same
 * seam accepts any future object store.
 *
 * Every deletion is guarded by the SHA-256 recorded when the artifact was
 * written: the row is only removed after a byte-identical copy exists at the
 * sink, and only if the row still carries that same hash.
 *
 * The printable representation is archived on the same terms even though it is
 * not fiscal evidence, because it is not regenerable either: the branding, the
 * fonts and the renderer that produced it all move on.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  INVOICE_ARTIFACT_TYPES,
  artifactExtension,
  type InvoiceArtifactType,
} from "./artifacts";

export interface ArchivableArtifact {
  invoiceId: string;
  artifactType: string;
  content: Uint8Array;
  sha256: string;
}

export interface ArchiveSink {
  exists(relativePath: string): Promise<boolean>;
  save(relativePath: string, content: Uint8Array): Promise<void>;
}

/** A sink whose existing copies can be read back for byte-verification. */
export interface StrictArchiveSink extends ArchiveSink {
  read(relativePath: string): Promise<Uint8Array>;
}

export function filesystemArchiveSink(rootDir: string): StrictArchiveSink {
  const pathFor = (relativePath: string) => join(rootDir, relativePath);
  return {
    async exists(relativePath) {
      try {
        await readFile(pathFor(relativePath));
        return true;
      } catch {
        return false;
      }
    },
    async save(relativePath, content) {
      const absolute = pathFor(relativePath);
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, content);
    },
    async read(relativePath) {
      return new Uint8Array(await readFile(pathFor(relativePath)));
    },
  };
}

/**
 * The extension the taxonomy gives this type, or `bin` for a type the
 * taxonomy does not know.
 *
 * `artifactType` is a plain `string` here because the column is, and this
 * module archives whatever rows exist -- including, one day, rows written by
 * a version of the service newer than this one. Guessing `xml` for an unknown
 * type is how every PDF ended up in cold storage as `.xml`; `bin` at least
 * does not claim to be something it is not.
 */
function extensionFor(artifactType: string): string {
  return (INVOICE_ARTIFACT_TYPES as readonly string[]).includes(artifactType)
    ? artifactExtension(artifactType as InvoiceArtifactType)
    : "bin";
}

/**
 * Where one artifact's bytes live at the sink. The extension comes from the
 * artifact taxonomy, not from a constant: the archive is what has to be
 * readable in five years by someone with no access to this repository, and a
 * PDF named `.xml` is a file nobody will open.
 */
export function artifactRelativePath(
  artifact: Pick<ArchivableArtifact, "invoiceId" | "artifactType" | "sha256">,
): string {
  return join(
    artifact.invoiceId,
    `${artifact.artifactType}-${artifact.sha256}.${extensionFor(artifact.artifactType)}`,
  );
}

function sha256Of(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export interface ArchiveOutcome {
  /** Copied to the sink now. */
  archived: number;
  /** A verified copy already existed; nothing was rewritten. */
  alreadyArchived: number;
  /** DB rows removed after verification. */
  deleted: number;
}

/**
 * Archive one batch of artifacts and report which of them are safe to delete.
 * Deletion itself is left to the caller's store so this module stays pure.
 */
export async function archiveBatch(
  artifacts: readonly ArchivableArtifact[],
  sink: StrictArchiveSink,
): Promise<{ outcome: ArchiveOutcome; deletable: ArchivableArtifact[] }> {
  const outcome: ArchiveOutcome = { archived: 0, alreadyArchived: 0, deleted: 0 };
  const deletable: ArchivableArtifact[] = [];

  for (const artifact of artifacts) {
    const path = artifactRelativePath(artifact);

    if (await sink.exists(path)) {
      const existing = await sink.read(path);
      if (
        existing.length === artifact.content.length &&
        sha256Of(existing) === sha256Of(artifact.content)
      ) {
        outcome.alreadyArchived += 1;
        deletable.push(artifact);
        continue;
      }
      // Same path but different bytes: the hash in the filename makes this
      // unreachable unless something wrote outside this module. Refuse rather
      // than overwrite fiscal evidence.
      throw new Error(`archive sink has unexpected content at ${path}`);
    }

    await sink.save(path, artifact.content);
    const written = await sink.read(path);
    if (
      written.length !== artifact.content.length ||
      sha256Of(written) !== sha256Of(artifact.content)
    ) {
      throw new Error(`archive copy verification failed for ${path}`);
    }
    outcome.archived += 1;
    deletable.push(artifact);
  }

  return { outcome, deletable };
}
