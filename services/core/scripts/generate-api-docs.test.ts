import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import {
  buildOpenApiDocument,
  curlOf,
  DOCS_DIRECTORY,
  exampleOf,
  renderApiFiles,
  typeLabel,
  type OpenApiDocument,
} from "./generate-api-docs"

const document: OpenApiDocument = {
  openapi: "3.1.0",
  info: { title: "Fixture", version: "1.0.0" },
  paths: {
    "/core/v1/things/{thingId}/environments/{environment}": {
      put: {
        tags: ["Issuers"],
        summary: "Replace a thing",
        security: [{ BearerAuth: [] }],
        parameters: [
          { name: "thingId", in: "path", required: true, schema: { type: "string", format: "uuid" } },
          { name: "environment", in: "path", required: true, schema: { type: "string", enum: ["sandbox", "production"] } },
          { name: "Idempotency-Key", in: "header", required: true, schema: { type: "string" } },
        ],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/Thing" } } },
        },
        responses: { "200": { description: "Replaced | done" } },
      },
    },
    "/health": {
      get: { tags: ["System"], summary: "Check health", responses: { "200": { description: "Fine" } } },
    },
  },
  components: {
    schemas: {
      Thing: {
        type: "object",
        required: ["name", "kind", "note"],
        properties: {
          name: { type: "string", description: "Display name" },
          kind: { allOf: [{ $ref: "#/components/schemas/Kind" }, { description: "What it is" }] },
          note: { type: "string", example: "it's fine" },
          optional: { type: "integer" },
        },
      },
      Kind: { type: "string", enum: ["a", "b"] },
    },
  },
}

describe("exampleOf", () => {
  test("keeps the required fields, takes the first enum value and prefers a declared example", () => {
    expect(exampleOf(document, { $ref: "#/components/schemas/Thing" })).toEqual({
      name: "string",
      kind: "a",
      note: "it's fine",
    })
  })
})

describe("typeLabel", () => {
  test("names a reference, an enum and a formatted string", () => {
    expect(typeLabel(document, { $ref: "#/components/schemas/Thing" })).toBe("Thing")
    expect(typeLabel(document, { $ref: "#/components/schemas/Kind" })).toBe("Kind")
    expect(typeLabel(document, { type: "string", enum: ["x", "y"] })).toBe('"x" | "y"')
    expect(typeLabel(document, { type: "string", format: "uuid" })).toBe("string (uuid)")
  })
})

describe("curlOf", () => {
  const operation = document.paths["/core/v1/things/{thingId}/environments/{environment}"]!.put!
  const curl = curlOf(
    document,
    "put",
    "/core/v1/things/{thingId}/environments/{environment}",
    operation,
  )

  test("turns a path parameter into a shell variable and an enum into its first value", () => {
    expect(curl.split("\n")[0]).toBe(
      'curl -X PUT "http://127.0.0.1:3000/core/v1/things/$THING_ID/environments/sandbox" \\',
    )
  })

  test("never leaves a brace in the URL, which curl would try to expand", () => {
    expect(curl.split("\n")[0]).not.toMatch(/[{}]/)
  })

  test("sends the project key only where the operation is secured", () => {
    expect(curl).toContain('-H "Authorization: Bearer $TIMBRE_API_KEY"')
    expect(
      curlOf(document, "get", "/health", document.paths["/health"]!.get!),
    ).not.toContain("Authorization")
  })

  test("escapes a single quote so the body survives the shell", () => {
    expect(curl).toContain("it'\\''s fine")
  })
})

describe("renderApiFiles", () => {
  test("writes the document and one page per tag group, escaping pipes in tables", () => {
    const files = renderApiFiles(document)

    expect([...files.keys()].sort()).toEqual([
      "api/emisores.md",
      "api/openapi.json",
      "api/sistema.md",
    ])
    expect(files.get("api/emisores.md")).toContain("Replaced \\| done")
    expect(files.get("api/emisores.md")).toContain("title: Emisores\n")
  })

  test("escapes backslashes before pipes, so a regex or an existing escape survives the table", () => {
    const tricky: OpenApiDocument = {
      ...document,
      paths: {
        "/health": {
          get: {
            tags: ["System"],
            responses: { "200": { description: "Matches ^\\d+\\.\\d+$ and a\\|b" } },
          },
        },
      },
    }

    const page = renderApiFiles(tricky).get("api/sistema.md") ?? ""

    expect(page).toContain("Matches ^\\\\d+\\\\.\\\\d+$ and a\\\\\\|b")
  })

  test("refuses an operation whose tag no page covers, so it cannot go undocumented", () => {
    const orphan: OpenApiDocument = {
      ...document,
      paths: { "/x": { get: { tags: ["Nope"], responses: {} } } },
    }

    expect(() => renderApiFiles(orphan)).toThrow("GET /x")
  })
})

describe("the published API reference", () => {
  test("is what the code generates now", async () => {
    // The container mounts only services/core, so the committed files are absent there.
    if (!existsSync(DOCS_DIRECTORY)) return

    const files = renderApiFiles(await buildOpenApiDocument())
    const stale = [...files].filter(
      ([name, contents]) => readFileSync(join(DOCS_DIRECTORY, name), "utf8") !== contents,
    )

    expect(stale.map(([name]) => name)).toEqual([])
  })
})
