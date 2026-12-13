import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { verifyFiscalArtifacts } from "./verify-fiscal-artifacts";

const temporaryDirectories: string[] = [];

async function createFixture(contents: string, expectedHash: string) {
  const directory = await mkdtemp(join(tmpdir(), "timbre-fiscal-artifacts-"));
  temporaryDirectories.push(directory);
  await writeFile(join(directory, "official.xsd"), contents);
  await writeFile(
    join(directory, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      artifacts: [
        {
          id: "official-xsd",
          localPath: "official.xsd",
          sha256: expectedHash,
        },
      ],
    }),
  );
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("verifyFiscalArtifacts", () => {
  test("reports the exact success message after hashing every local artifact", async () => {
    const directory = await createFixture(
      "official artifact\n",
      "35cd0d2312fa344837c333588f0882f1015161916a573ee6a4754708d4a69657",
    );

    await expect(
      verifyFiscalArtifacts(join(directory, "manifest.json")),
    ).resolves.toBe("Verified 1 pinned artifact (SHA-256).\n");
  });

  test("rejects a manifest whose local artifact is missing", async () => {
    const directory = await createFixture("official artifact\n", "unused");
    await rm(join(directory, "official.xsd"));

    await expect(
      verifyFiscalArtifacts(join(directory, "manifest.json")),
    ).rejects.toThrow("Missing fiscal artifact: official-xsd (official.xsd)");
  });

  test("rejects a local artifact whose hash does not match", async () => {
    const directory = await createFixture("tampered\n", "0".repeat(64));

    await expect(
      verifyFiscalArtifacts(join(directory, "manifest.json")),
    ).rejects.toThrow(
      "SHA-256 mismatch for fiscal artifact official-xsd (official.xsd)",
    );
  });
});

/**
 * The three tests above verify a fixture this file wrote a moment earlier,
 * which proves the checker works and proves nothing about the bytes that
 * actually ship. Pinning exists so a font or an XSD cannot change under the
 * renderer or the validator without someone noticing, and only running the
 * checker against the REAL manifests can notice it. These two are the whole
 * point of the script.
 */
describe("the manifests that ship", () => {
  test("the vendored fonts match their pinned hashes", async () => {
    await expect(
      verifyFiscalArtifacts(
        join(import.meta.dir, "../resources/fonts/manifest.json"),
      ),
      // Three faces plus the OFL licence text that clause 2 requires to
      // travel with them.
    ).resolves.toBe("Verified 4 pinned artifacts (SHA-256).\n");
  });

  test("the vendored Hacienda artifacts match their pinned hashes", async () => {
    await expect(
      verifyFiscalArtifacts(
        join(import.meta.dir, "../resources/hacienda/v4.4/manifest.json"),
      ),
    ).resolves.toMatch(/^Verified \d+ pinned artifacts? \(SHA-256\)\.\n$/);
  });
});
