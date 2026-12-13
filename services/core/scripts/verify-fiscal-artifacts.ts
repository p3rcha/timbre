import { dirname, join } from "node:path";

interface FiscalArtifact {
  id: string;
  localPath?: string;
  sha256: string;
}

interface FiscalArtifactManifest {
  schemaVersion: number;
  artifacts: FiscalArtifact[];
}

function pluralizeArtifacts(count: number): string {
  return count === 1 ? "artifact" : "artifacts";
}

export async function verifyFiscalArtifacts(manifestPath: string): Promise<string> {
  const manifest = (await Bun.file(manifestPath).json()) as FiscalArtifactManifest;
  const manifestDirectory = dirname(manifestPath);
  let verifiedCount = 0;

  for (const artifact of manifest.artifacts) {
    if (artifact.localPath === undefined) continue;

    const artifactPath = join(manifestDirectory, artifact.localPath);
    const file = Bun.file(artifactPath);
    if (!(await file.exists())) {
      throw new Error(
        `Missing fiscal artifact: ${artifact.id} (${artifact.localPath})`,
      );
    }

    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(await file.arrayBuffer());
    const actualHash = hasher.digest("hex");
    if (actualHash !== artifact.sha256.toLowerCase()) {
      throw new Error(
        `SHA-256 mismatch for fiscal artifact ${artifact.id} (${artifact.localPath}): expected ${artifact.sha256}, received ${actualHash}`,
      );
    }
    verifiedCount += 1;
  }

  // "pinned", not "Hacienda fiscal": this same script verifies
  // `resources/fonts/manifest.json`, whose bytes come from IBM and have
  // nothing to do with Hacienda. What the two manifests share is the
  // discipline -- vendored bytes, checksummed, so the same input produces the
  // same output in three years.
  return `Verified ${verifiedCount} pinned ${pluralizeArtifacts(verifiedCount)} (SHA-256).\n`;
}

if (import.meta.main) {
  const manifestPath =
    process.argv[2] ??
    join(import.meta.dir, "../resources/hacienda/v4.4/manifest.json");

  try {
    process.stdout.write(await verifyFiscalArtifacts(manifestPath));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Fiscal artifact verification failed: ${message}`);
    process.exitCode = 1;
  }
}
