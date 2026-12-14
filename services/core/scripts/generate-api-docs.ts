import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { createApp } from "../src/server"
import { createCatalogRoutes } from "../src/routes/catalogs"
import { createInvoiceRoutes } from "../src/routes/invoices"
import { createIssuerRoutes } from "../src/routes/issuers"
import { createOpsRoutes } from "../src/routes/ops"
import { createQuoteRoutes } from "../src/routes/quotes"
import { createReceiverRoutes } from "../src/routes/receivers"
import { createUsageRoutes } from "../src/routes/usage"
import { createWebhookRoutes } from "../src/routes/webhooks"

/**
 * Generates the API reference from the code that validates every request.
 *
 * A reference written by hand drifts without anything failing: an endpoint is
 * renamed, a field becomes required, and the page keeps describing the old
 * shape until somebody integrates against it. Here the reference is derived
 * from the same zod schemas the routes enforce, so the only way for it to be
 * wrong is to not regenerate it, and `generate-api-docs.test.ts` fails when
 * that happens.
 *
 * The OpenAPI document is built without running the engine: the route modules
 * only declare their contracts, and the handlers that would touch a database
 * or a queue are never called, so every dependency is a stub that throws if
 * anything ever calls it.
 *
 * The examples are the shape of each request with placeholder values, not
 * known-good payloads. The guide that walks through a first invoice is the
 * place for values that pass the tax rules.
 */

export interface OpenApiSchema {
  $ref?: string
  type?: string
  format?: string
  description?: string
  enum?: unknown[]
  example?: unknown
  default?: unknown
  properties?: Record<string, OpenApiSchema>
  required?: string[]
  items?: OpenApiSchema
  allOf?: OpenApiSchema[]
  oneOf?: OpenApiSchema[]
  anyOf?: OpenApiSchema[]
  nullable?: boolean
}

interface OpenApiParameter {
  name: string
  in: string
  required?: boolean
  description?: string
  schema?: OpenApiSchema
}

interface OpenApiContent {
  [contentType: string]: { schema?: OpenApiSchema } | undefined
}

interface OpenApiOperation {
  tags?: string[]
  summary?: string
  description?: string
  security?: unknown[]
  parameters?: OpenApiParameter[]
  requestBody?: { required?: boolean; content?: OpenApiContent }
  responses?: Record<string, { description?: string; content?: OpenApiContent }>
}

export interface OpenApiDocument {
  openapi: string
  info: { title: string; version: string; description?: string }
  paths: Record<string, Record<string, OpenApiOperation>>
  components?: { schemas?: Record<string, OpenApiSchema> }
}

/** The page each OpenAPI tag is documented on, in reading order. */
export const API_PAGES = [
  { tags: ["Issuers"], file: "emisores", title: "Emisores" },
  { tags: ["Receivers"], file: "receptores", title: "Receptores" },
  { tags: ["Catalogs"], file: "catalogos", title: "Catálogos" },
  { tags: ["Quotes"], file: "cotizaciones", title: "Cotizaciones" },
  { tags: ["Invoices"], file: "facturas", title: "Facturas" },
  { tags: ["Webhooks"], file: "webhooks", title: "Webhooks" },
  {
    tags: ["System", "Ops", "Usage"],
    file: "sistema",
    title: "Salud, operación y uso",
  },
] as const

const BASE_URL = "http://127.0.0.1:3000"

/** Build the engine's OpenAPI document in memory, with every dependency stubbed. */
export async function buildOpenApiDocument(): Promise<OpenApiDocument> {
  const stub = new Proxy(
    {},
    {
      get: (_target, property) => () => {
        throw new Error(
          `Dependency "${String(property)}" was called while generating the OpenAPI document`,
        )
      },
    },
  ) as never

  const app = createApp({
    authMiddleware: (async (_context: unknown, next: () => Promise<void>) => {
      await next()
    }) as never,
    issuerRoutes: createIssuerRoutes(stub),
    receiverRoutes: createReceiverRoutes(stub),
    catalogRoutes: createCatalogRoutes(stub),
    invoiceRoutes: createInvoiceRoutes(stub),
    quoteRoutes: createQuoteRoutes(stub),
    webhookRoutes: createWebhookRoutes(stub),
    opsRoutes: createOpsRoutes(stub),
    usageRoutes: createUsageRoutes(stub),
    controlRoutes: null,
    controlAuth: null,
    apiDocsEnabled: true,
  } as never)

  const response = await app.request("/openapi.json")
  if (!response.ok) {
    throw new Error(`The engine answered ${response.status} for /openapi.json`)
  }
  return (await response.json()) as OpenApiDocument
}

function refName(schema: OpenApiSchema): string | undefined {
  return schema.$ref?.split("/").at(-1)
}

function resolve(document: OpenApiDocument, schema: OpenApiSchema): OpenApiSchema {
  const name = refName(schema)
  if (name === undefined) return schema
  const target = document.components?.schemas?.[name]
  return target === undefined ? schema : resolve(document, target)
}

/** Merge `allOf` into one object schema so its properties can be listed. */
function flatten(document: OpenApiDocument, schema: OpenApiSchema): OpenApiSchema {
  const resolved = resolve(document, schema)
  if (!resolved.allOf) return resolved

  const parts = resolved.allOf.map((part) => flatten(document, part))
  const { allOf: _merged, ...rest } = resolved
  const merged: OpenApiSchema = {
    ...rest,
    properties: Object.assign({}, ...parts.map((part) => part.properties ?? {})),
    required: parts.flatMap((part) => part.required ?? []),
  }

  const description = resolved.description ?? parts.find((p) => p.description)?.description
  const type = parts.find((part) => part.type)?.type
  const choices = parts.find((part) => part.enum)?.enum
  const format = parts.find((part) => part.format)?.format
  if (description !== undefined) merged.description = description
  if (type !== undefined) merged.type = type
  if (choices !== undefined) merged.enum = choices
  if (format !== undefined) merged.format = format
  return merged
}

/** A short human label for a schema: `string (uuid)`, `InvoiceLine[]`, `"a" | "b"`. */
export function typeLabel(document: OpenApiDocument, schema: OpenApiSchema): string {
  const name = refName(schema)
  if (name !== undefined) return name
  const flat = flatten(document, schema)
  const alternatives = flat.oneOf ?? flat.anyOf
  if (alternatives) return alternatives.map((s) => typeLabel(document, s)).join(" | ")
  if (flat.enum) return flat.enum.map((value) => JSON.stringify(value)).join(" | ")
  if (flat.type === "array" && flat.items) return `${typeLabel(document, flat.items)}[]`
  if (flat.format) return `${flat.type ?? "string"} (${flat.format})`
  return flat.type ?? "object"
}

const PLACEHOLDERS: Record<string, unknown> = {
  uuid: "00000000-0000-4000-8000-000000000000",
  "date-time": "2026-01-01T00:00:00Z",
  date: "2026-01-01",
  uri: "https://example.com",
  email: "user@example.com",
}

/** The shape of a value for a schema, with placeholders where there is no example. */
export function exampleOf(
  document: OpenApiDocument,
  schema: OpenApiSchema,
  depth = 0,
): unknown {
  const flat = flatten(document, schema)
  if (flat.example !== undefined) return flat.example
  if (flat.default !== undefined) return flat.default
  const alternatives = flat.oneOf ?? flat.anyOf
  if (alternatives?.[0]) return exampleOf(document, alternatives[0], depth)
  if (flat.enum) return flat.enum[0]
  if (flat.type === "array") {
    return depth > 4 || !flat.items ? [] : [exampleOf(document, flat.items, depth + 1)]
  }
  if (flat.type === "object" || flat.properties) {
    const required = new Set(flat.required ?? [])
    const result: Record<string, unknown> = {}
    if (depth > 4) return result
    for (const [name, property] of Object.entries(flat.properties ?? {})) {
      if (required.has(name)) result[name] = exampleOf(document, property, depth + 1)
    }
    return result
  }
  if (flat.type === "integer" || flat.type === "number") return 1
  if (flat.type === "boolean") return true
  return PLACEHOLDERS[flat.format ?? ""] ?? "string"
}

/**
 * Backslashes are escaped before pipes: otherwise a description that already
 * contains `\|` or a regex such as `\.` would be read by Markdown as an escape
 * and the table cell would render wrong or split in two.
 */
function cell(text: unknown): string {
  return String(text ?? "")
    .replace(/\s*\n\s*/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .trim()
}

function table(headers: string[], rows: string[][]): string {
  const lines = [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(cell).join(" | ")} |`),
  ]
  return lines.join("\n")
}

function shellVariable(name: string): string {
  return `$${name.replace(/([a-z])([A-Z])/g, "$1_$2").replace(/-/g, "_").toUpperCase()}`
}

/** A `curl` that calls the operation against a local engine. */
export function curlOf(
  document: OpenApiDocument,
  method: string,
  path: string,
  operation: OpenApiOperation,
): string {
  const parameters = operation.parameters ?? []
  let url = path
  for (const parameter of parameters.filter((p) => p.in === "path")) {
    const choices = parameter.schema ? flatten(document, parameter.schema).enum : undefined
    url = url.replace(
      `{${parameter.name}}`,
      choices ? String(choices[0]) : shellVariable(parameter.name),
    )
  }
  const query = parameters
    .filter((p) => p.in === "query" && p.required)
    .map((p) => `${p.name}=${p.schema ? String(exampleOf(document, p.schema)) : "value"}`)
  if (query.length > 0) url += `?${query.join("&")}`

  const lines = [`curl -X ${method.toUpperCase()} "${BASE_URL}${url}"`]
  if (operation.security && operation.security.length > 0) {
    lines.push(`  -H "Authorization: Bearer $TIMBRE_API_KEY"`)
  }
  for (const header of parameters.filter((p) => p.in === "header" && p.required)) {
    lines.push(`  -H "${header.name}: ${shellVariable(header.name)}"`)
  }

  const content = operation.requestBody?.content
  const json = content?.["application/json"]?.schema
  if (json) {
    const body = JSON.stringify(exampleOf(document, json), null, 2).replace(/'/g, "'\\''")
    lines.push(`  -H "Content-Type: application/json"`)
    lines.push(`  -d '${body}'`)
  } else if (content) {
    lines.push(`  -H "Content-Type: ${Object.keys(content)[0]}"`)
  }

  return lines.join(" \\\n")
}

function renderOperation(
  document: OpenApiDocument,
  method: string,
  path: string,
  operation: OpenApiOperation,
): string {
  const parts: string[] = [`## ${method.toUpperCase()} ${path}`, ""]
  if (operation.summary) parts.push(operation.summary, "")
  if (operation.description) parts.push(operation.description.trim(), "")

  const parameters = operation.parameters ?? []
  if (parameters.length > 0) {
    parts.push(
      "### Parámetros",
      "",
      table(
        ["Nombre", "En", "Requerido", "Tipo", "Descripción"],
        parameters.map((p) => [
          `\`${p.name}\``,
          p.in,
          p.required ? "sí" : "no",
          p.schema ? typeLabel(document, p.schema) : "",
          p.description ?? p.schema?.description ?? "",
        ]),
      ),
      "",
    )
  }

  const content = operation.requestBody?.content
  const json = content?.["application/json"]?.schema
  if (json) {
    const flat = flatten(document, json)
    const required = new Set(flat.required ?? [])
    const name = refName(json)
    parts.push("### Cuerpo", "")
    parts.push(
      name ? `Esquema \`${name}\`, \`application/json\`.` : "`application/json`.",
      "",
    )
    const fields = Object.entries(flat.properties ?? {})
    if (fields.length > 0) {
      parts.push(
        table(
          ["Campo", "Tipo", "Requerido", "Descripción"],
          fields.map(([field, schema]) => [
            `\`${field}\``,
            typeLabel(document, schema),
            required.has(field) ? "sí" : "no",
            flatten(document, schema).description ?? schema.description ?? "",
          ]),
        ),
        "",
      )
    }
  } else if (content) {
    parts.push("### Cuerpo", "", `\`${Object.keys(content)[0]}\`.`, "")
  }

  const responses = Object.entries(operation.responses ?? {})
  if (responses.length > 0) {
    parts.push(
      "### Respuestas",
      "",
      table(
        ["Código", "Descripción", "Esquema"],
        responses.map(([status, response]) => {
          const media = Object.entries(response.content ?? {})[0]
          const schema = media?.[1]?.schema
          return [
            status,
            response.description ?? "",
            schema ? `\`${typeLabel(document, schema)}\`` : media ? `\`${media[0]}\`` : "",
          ]
        }),
      ),
      "",
    )
  }

  parts.push("### Ejemplo", "", "```bash", curlOf(document, method, path, operation), "```", "")
  return parts.join("\n")
}

const INTRODUCTION =
  "Los ejemplos asumen un motor local en `http://127.0.0.1:3000` y una llave en `TIMBRE_API_KEY` (en desarrollo, `export TIMBRE_API_KEY=timbre-local-development-key`). Los cuerpos muestran la forma de la solicitud con valores de relleno: reemplazalos por los de tu venta."

/**
 * Every generated file, keyed by its path inside `docs/`.
 *
 * Returned rather than written so the generator and its drift test share one
 * definition of "current".
 */
export function renderApiFiles(document: OpenApiDocument): Map<string, string> {
  const files = new Map<string, string>()
  files.set("api/openapi.json", `${JSON.stringify(document, null, 2)}\n`)

  const documented = new Set<string>()

  for (const page of API_PAGES) {
    const sections: string[] = []
    for (const [path, operations] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        const tag = operation.tags?.[0] ?? ""
        if ((page.tags as readonly string[]).includes(tag)) {
          documented.add(`${method} ${path}`)
          sections.push(renderOperation(document, method, path, operation))
        }
      }
    }
    if (sections.length === 0) continue

    files.set(
      `api/${page.file}.md`,
      `---\ntitle: ${page.title}\ndescription: Referencia de los endpoints de ${page.title.toLowerCase()} del motor, con un ejemplo en curl para cada uno.\n---\n\n# ${page.title}\n\n${INTRODUCTION}\n\n${sections.join("\n")}`.trimEnd() + "\n",
    )
  }

  const missing = Object.entries(document.paths).flatMap(([path, operations]) =>
    Object.keys(operations)
      .filter((method) => !documented.has(`${method} ${path}`))
      .map((method) => `${method.toUpperCase()} ${path}`),
  )
  if (missing.length > 0) {
    throw new Error(
      `These operations belong to a tag no API page covers: ${missing.join(", ")}`,
    )
  }

  return files
}

export const DOCS_DIRECTORY = join(import.meta.dir, "../../../docs")

if (import.meta.main) {
  const files = renderApiFiles(await buildOpenApiDocument())
  const check = process.argv.includes("--check")
  const stale: string[] = []

  for (const [name, contents] of files) {
    const path = join(DOCS_DIRECTORY, name)
    if (check) {
      if (!existsSync(path) || readFileSync(path, "utf8") !== contents) stale.push(name)
      continue
    }
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, contents)
  }

  if (check && stale.length > 0) {
    console.error(`Out of date, run \`bun run docs:api\`:\n- ${stale.join("\n- ")}`)
    process.exitCode = 1
  } else {
    console.info(check ? "API reference is current." : `Wrote ${files.size} files to docs/api/`)
  }
}
