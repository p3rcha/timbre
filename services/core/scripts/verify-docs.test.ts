import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { verifyDocs } from "./verify-docs"

const temporaryDirectories: string[] = []

async function createDocs(files: Record<string, string>) {
  const directory = await mkdtemp(join(tmpdir(), "timbre-docs-"))
  temporaryDirectories.push(directory)
  for (const [name, contents] of Object.entries(files)) {
    await mkdir(dirname(join(directory, name)), { recursive: true })
    await writeFile(join(directory, name), contents)
  }
  return directory
}

const page = (title: string, body = "") =>
  `---\ntitle: ${title}\ndescription: About ${title}\n---\n\n# ${title}\n\n${body}\n`

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe("verifyDocs", () => {
  test("accepts a manifest whose pages exist, have frontmatter and link to real files", async () => {
    const directory = await createDocs({
      "meta.json": JSON.stringify({ pages: ["index", "---Group---", "sub/page"] }),
      "index.md": page("Index", "See [the page](sub/page.md#section)."),
      "sub/page.md": page("Page", "Back to [index](../index.md)."),
      "manual.md": "# Manual\n",
    })

    expect(verifyDocs(directory)).toEqual([])
  })

  test("reports a page the manifest lists but the disk lacks", async () => {
    const directory = await createDocs({
      "meta.json": JSON.stringify({ pages: ["index", "gone"] }),
      "index.md": page("Index"),
    })

    expect(verifyDocs(directory)).toEqual(["meta.json lists gone.md, which does not exist"])
  })

  test("reports a page that would be silently absent from the site", async () => {
    const directory = await createDocs({
      "meta.json": JSON.stringify({ pages: ["index"] }),
      "index.md": page("Index"),
      "orphan.md": page("Orphan"),
    })

    expect(verifyDocs(directory)).toEqual(["orphan.md is not listed in meta.json"])
  })

  test("reports missing frontmatter and a heading that disagrees with the title", async () => {
    const directory = await createDocs({
      "meta.json": JSON.stringify({ pages: ["a", "b"] }),
      "a.md": "# No frontmatter\n",
      "b.md": "---\ntitle: One\ndescription: Two\n---\n\n# Other\n",
    })

    expect(verifyDocs(directory)).toEqual([
      "a.md needs a title and a description in its frontmatter",
      'b.md must open with "# One" after its frontmatter',
    ])
  })

  test("reports a relative link to a file that does not exist, and ignores code fences", async () => {
    const directory = await createDocs({
      "meta.json": JSON.stringify({ pages: ["index"] }),
      "index.md": page(
        "Index",
        "[dead](missing.md) [web](https://example.com) [anchor](#here)\n\n```md\n[ignored](nowhere.md)\n```",
      ),
    })

    expect(verifyDocs(directory)).toEqual(["index.md links to missing.md, which does not exist"])
  })

  test("the repository's own documentation holds", () => {
    const docsDirectory = join(import.meta.dir, "../../../docs")
    // Links that leave docs/ (CONTRIBUTING.md) only resolve with the whole
    // repository present; the container mounts docs/ alone, so skip there.
    if (!existsSync(join(docsDirectory, "../CONTRIBUTING.md"))) return

    expect(verifyDocs(docsDirectory)).toEqual([])
  })
})
