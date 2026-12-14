import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

/**
 * Keeps the published documentation navigable.
 *
 * The pages under `docs/` are read in two places: on GitHub, and on a website
 * that is built from `docs/meta.json`. A page that is missing from the manifest
 * is silently absent from the site; a page without a title or description
 * renders with no heading; a relative link to a file that was renamed is a 404
 * that nothing else would catch. All three fail here instead, with the file
 * named.
 *
 * Anchors (`#fragment`) are not checked: their slugs depend on the renderer, and
 * a wrong one degrades to the top of the page rather than a dead end.
 */

/** Pages that stay in the repository but are not published on the site. */
export const UNPUBLISHED_PAGES = ["manual.md"]

interface DocsManifest {
  pages: string[]
}

function markdownFilesUnder(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry)
    if (statSync(path).isDirectory()) return markdownFilesUnder(path)
    return path.endsWith(".md") ? [path] : []
  })
}

function frontmatterOf(text: string): Record<string, string> | undefined {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text)
  if (!match) return undefined
  const fields: Record<string, string> = {}
  for (const line of (match[1] ?? "").split("\n")) {
    const separator = line.indexOf(":")
    if (separator > 0) {
      fields[line.slice(0, separator).trim()] = line.slice(separator + 1).trim()
    }
  }
  return fields
}

function relativeLinksOf(text: string): string[] {
  const withoutFences = text.replace(/```[\s\S]*?```/g, "")
  const links = [...withoutFences.matchAll(/\]\(([^)\s]+)\)/g)].flatMap(
    (match) => (match[1] ? [match[1]] : []),
  )
  return links.filter(
    (link) => !/^([a-z][a-z0-9+.-]*:|#)/i.test(link) && !link.startsWith("/"),
  )
}

/** Returns one message per problem found; an empty list means the docs hold. */
export function verifyDocs(docsDirectory: string): string[] {
  const problems: string[] = []
  const manifestPath = join(docsDirectory, "meta.json")

  if (!existsSync(manifestPath)) return [`Missing manifest: ${manifestPath}`]

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as DocsManifest
  const published = manifest.pages
    .filter((entry) => !entry.startsWith("---"))
    .map((entry) => `${entry}.md`)

  for (const page of published) {
    if (!existsSync(join(docsDirectory, page))) {
      problems.push(`meta.json lists ${page}, which does not exist`)
    }
  }

  for (const file of markdownFilesUnder(docsDirectory)) {
    const name = relative(docsDirectory, file)
    if (!published.includes(name) && !UNPUBLISHED_PAGES.includes(name)) {
      problems.push(`${name} is not listed in meta.json`)
    }
  }

  for (const page of published) {
    const path = join(docsDirectory, page)
    if (!existsSync(path)) continue
    const text = readFileSync(path, "utf8")
    const fields = frontmatterOf(text)

    if (!fields?.title || !fields.description) {
      problems.push(`${page} needs a title and a description in its frontmatter`)
    } else if (!text.includes(`\n# ${fields.title}\n`)) {
      problems.push(`${page} must open with "# ${fields.title}" after its frontmatter`)
    }

    for (const link of relativeLinksOf(text)) {
      const target = resolve(dirname(path), link.split("#")[0] ?? link)
      if (!existsSync(target)) {
        problems.push(`${page} links to ${link}, which does not exist`)
      }
    }
  }

  return problems
}

if (import.meta.main) {
  const docsDirectory = process.argv[2] ?? join(import.meta.dir, "../../../docs")
  const problems = verifyDocs(docsDirectory)

  if (problems.length > 0) {
    console.error(`Documentation check failed:\n- ${problems.join("\n- ")}`)
    process.exitCode = 1
  } else {
    console.info("Documentation check passed.")
  }
}
