import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  archiveBatch,
  artifactRelativePath,
  filesystemArchiveSink,
  type ArchivableArtifact,
} from "./artifact-archive";

function artifact(overrides: Partial<ArchivableArtifact> = {}): ArchivableArtifact {
  const content = overrides.content ?? new TextEncoder().encode("<xml/>");
  return {
    invoiceId: "11111111-1111-4111-8111-111111111111",
    artifactType: "signed_xml",
    content,
    sha256: new Bun.CryptoHasher("sha256").update(content).digest("hex"),
    ...overrides,
  };
}

function memorySink() {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    exists: async (path: string) => files.has(path),
    save: async (path: string, content: Uint8Array) => {
      files.set(path, content);
    },
    read: async (path: string) => {
      const value = files.get(path);
      if (!value) throw new Error(`missing ${path}`);
      return value;
    },
  };
}

describe("artifact archival", () => {
  test("names artifacts by invoice, type and content hash", () => {
    const path = artifactRelativePath({
      invoiceId: "abc",
      artifactType: "signed_xml",
      sha256: "deadbeef",
    });
    expect(path).toBe("abc/signed_xml-deadbeef.xml");
  });

  /**
   * The archive is the copy that has to be readable in five years by someone
   * with no access to this repository, so the name has to tell the truth about
   * the bytes. Every artifact went out as `.xml` until this test existed.
   */
  test("names a representation with the extension its taxonomy gives it", () => {
    expect(
      artifactRelativePath({
        invoiceId: "abc",
        artifactType: "representation_pdf",
        sha256: "deadbeef",
      }),
    ).toBe("abc/representation_pdf-deadbeef.pdf");
  });

  test("archives a PDF under its own name and verifies the copy", async () => {
    const sink = memorySink();
    // A real PDF header, so a reader of the sink sees a file whose name and
    // whose first bytes agree.
    const content = new TextEncoder().encode("%PDF-1.4\n");
    const pdf = artifact({ artifactType: "representation_pdf", content });

    const { outcome, deletable } = await archiveBatch([pdf], sink);

    expect(outcome.archived).toBe(1);
    expect(deletable).toEqual([pdf]);
    expect([...sink.files.keys()]).toEqual([
      `${pdf.invoiceId}/representation_pdf-${pdf.sha256}.pdf`,
    ]);
  });

  /**
   * A row written by a newer version of the service than this one. Naming it
   * `.xml` -- the old hardcoded default -- would be a lie about bytes nobody
   * here has seen.
   */
  test("falls back to .bin for an artifact type the taxonomy does not know", () => {
    expect(
      artifactRelativePath({
        invoiceId: "abc",
        artifactType: "something_new",
        sha256: "deadbeef",
      }),
    ).toBe("abc/something_new-deadbeef.bin");
  });

  test("archives, verifies the copy, and marks the row deletable", async () => {
    const sink = memorySink();
    const batch = [artifact()];
    const { outcome, deletable } = await archiveBatch(batch, sink);

    expect(outcome.archived).toBe(1);
    expect(deletable).toEqual(batch);
    const written = sink.files.get(
      `${batch[0]!.invoiceId}/signed_xml-${batch[0]!.sha256}.xml`,
    );
    expect(new TextDecoder().decode(written!)).toBe("<xml/>");
  });

  test("skips rewriting an already-verified copy but keeps it deletable", async () => {
    const sink = memorySink();
    await archiveBatch([artifact()], sink);

    const { outcome, deletable } = await archiveBatch([artifact()], sink);
    expect(outcome.archived).toBe(0);
    expect(outcome.alreadyArchived).toBe(1);
    expect(deletable).toHaveLength(1);
  });

  test("refuses to touch a path whose existing bytes differ from the record", async () => {
    const sink = memorySink();
    const first = artifact({ content: new TextEncoder().encode("v1") });
    await archiveBatch([first], sink);

    // Same hash in the name is impossible with different bytes; simulate a
    // corrupted/foreign file by overwriting under the computed path.
    const path = artifactRelativePath(first);
    sink.files.set(path, new TextEncoder().encode("something else"));

    await expect(archiveBatch([first], sink)).rejects.toThrow(
      /unexpected content/,
    );
  });

  describe("real filesystem sink", () => {
    async function withPrivateRoot(run: (root: string) => Promise<void>) {
      // mkdtemp gives an unpredictable, owner-only directory, and it is removed
      // afterwards: a fixed name under /tmp is both guessable and left behind.
      const root = await mkdtemp(join(tmpdir(), "timbre-archive-test-"));
      try {
        await run(root);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }

    test("round-trips", async () => {
      await withPrivateRoot(async (root) => {
        const sink = filesystemArchiveSink(root);
        const batch = [
          artifact({
            invoiceId: "22222222-2222-4222-8222-222222222222",
            artifactType: "hacienda_response_xml",
          }),
        ];

        const { outcome } = await archiveBatch(batch, sink);
        expect(outcome.archived).toBe(1);
        expect(await sink.exists(artifactRelativePath(batch[0]!))).toBe(true);
        expect(await sink.read(artifactRelativePath(batch[0]!))).toEqual(
          batch[0]!.content,
        );
      });
    });

    test("leaves only the final file behind, never a staging copy", async () => {
      await withPrivateRoot(async (root) => {
        const sink = filesystemArchiveSink(root);
        const item = artifact();
        const path = artifactRelativePath(item);

        await sink.save(path, item.content);
        await sink.save(path, item.content);

        const names = await readdir(join(root, item.invoiceId));
        expect(names).toEqual([path.split("/")[1]!]);
        expect(names.some((name) => name.endsWith(".partial"))).toBe(false);
      });
    });

    test("cleans up its staging file when the copy cannot be completed", async () => {
      await withPrivateRoot(async (root) => {
        const sink = filesystemArchiveSink(root);
        const item = artifact();
        const path = artifactRelativePath(item);
        // A directory already sits where the file must go, so the final rename fails.
        await sink.save(`${path}/blocker`, item.content);

        await expect(sink.save(path, item.content)).rejects.toThrow();

        const names = await readdir(join(root, item.invoiceId));
        expect(names.filter((name) => name.endsWith(".partial"))).toEqual([]);
      });
    });
  });
});
