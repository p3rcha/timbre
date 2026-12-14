import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Local-only XSD validation of the unsigned FE v4.4 document.
 *
 * ## Threat model and hard security requirements
 *
 * This validator will eventually see externally-influenced XML, so it must not
 * be an XXE/SSRF vector:
 *
 *  1. **No DTD / no external entities.** Any document carrying a `<!DOCTYPE …>`
 *     is rejected *before* it ever reaches an XML parser. This single check
 *     neutralises classic XXE (`<!ENTITY xxe SYSTEM "file:///etc/passwd">`),
 *     SSRF-via-entity, and billion-laughs entity expansion regardless of the
 *     underlying parser's default flags — a legitimate Hacienda comprobante
 *     never contains a DTD.
 *  2. **No network.** `xmllint` is invoked with `--nonet`, so it will never
 *     fetch a schema, DTD, or entity over the network.
 *  3. **Self-contained schema.** We validate against a schema *derived* from the
 *     vendored FE XSD with the `xmldsig` `xs:import` removed (see
 *     {@link deriveUnsignedSchema}), so validation resolves entirely from local,
 *     in-repo bytes with zero external references.
 *
 * ## Why a *derived* schema (the Signature question)
 *
 * The vendored `FacturaElectronica_V4.4.xsd` declares the root's last child as
 * `<xs:element ref="ds:Signature" minOccurs="1" maxOccurs="5"/>`, importing the
 * W3C XML-DSig schema from `../../xmldsig-core-schema.xsd` — a file that is NOT
 * vendored in this repo. This task emits the **unsigned** document (signing is
 * the signing stage), so:
 *   - the unsigned document legitimately has no `Signature`, and
 *   - the raw FE XSD cannot even be loaded locally (its `ds` import is
 *     unresolvable) and would demand a `Signature` that does not yet exist.
 *
 * We therefore validate against a "pre-signature" view of the schema: the exact
 * vendored XSD with (a) the `xmldsig` import and (b) the `ds:Signature` element
 * ref removed. This describes precisely the document this generator produces,
 * validates every element up to where the signature would go, in strict XSD
 * order, and needs no external files. The vendored XSD on disk is never
 * modified (its SHA-256 stays intact for `fiscal:verify-artifacts`); the
 * transform is applied to a copy at validation time. the signing stage owns validation of
 * the *signed* document against the full (Signature-bearing) schema rules.
 */

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/** Default path to the vendored FE v4.4 XSD, relative to this module. */
export const DEFAULT_FE_V44_XSD_PATH = join(
  MODULE_DIR,
  "..",
  "..",
  "..",
  "resources",
  "hacienda",
  "v4.4",
  "FacturaElectronica_V4.4.xsd",
);

/**
 * Vendored XSD per issuable document type. Types join this map together with
 * their generator; a type absent here cannot be validated and therefore
 * cannot be issued.
 */
function vendoredXsd(fileName: string): string {
  return join(MODULE_DIR, "..", "..", "..", "resources", "hacienda", "v4.4", fileName);
}

export const DOCUMENT_XSD_PATHS = {
  FE: DEFAULT_FE_V44_XSD_PATH,
  TE: vendoredXsd("TiqueteElectronico_V4.4.xsd"),
  NC: vendoredXsd("NotaCreditoElectronica_V4.4.xsd"),
  ND: vendoredXsd("NotaDebitoElectronica_V4.4.xsd"),
} as const;

export type ValidatableDocumentType = keyof typeof DOCUMENT_XSD_PATHS;

/** Outcome of a validation attempt. */
export interface XsdValidationResult {
  valid: boolean;
  /** Human-readable diagnostics (empty when `valid`). */
  errors: string[];
}

/** Raised when the `xmllint` binary is not available in the environment. */
export class XmllintUnavailableError extends Error {
  readonly code = "XMLLINT_UNAVAILABLE";
  constructor(message: string) {
    super(message);
    this.name = "XmllintUnavailableError";
  }
}

/**
 * Derive the self-contained "pre-signature" schema from the vendored FE XSD
 * text by removing the xmldsig `xs:import` and the required `ds:Signature`
 * element ref. Pure and deterministic; the input string is never mutated.
 *
 * @throws if either expected construct is absent (guards against the vendored
 *   XSD changing shape underneath us without this code being updated).
 */
export function deriveUnsignedSchema(xsdText: string): string {
  const importPattern =
    /<xs:import\s+namespace="http:\/\/www\.w3\.org\/2000\/09\/xmldsig#"[^>]*\/>/;
  const signaturePattern =
    /<xs:element\s+ref="ds:Signature"[^>]*\/>/;

  if (!importPattern.test(xsdText)) {
    throw new Error(
      "deriveUnsignedSchema: expected xmldsig <xs:import> not found in the XSD",
    );
  }
  if (!signaturePattern.test(xsdText)) {
    throw new Error(
      "deriveUnsignedSchema: expected <xs:element ref=\"ds:Signature\"…> not found in the XSD",
    );
  }

  return xsdText
    .replace(importPattern, "")
    .replace(signaturePattern, "");
}

/** The constructs whose content is opaque to markup, and what closes them. */
const OPAQUE_CONSTRUCTS = [
  { open: "<!--", close: "-->" },
  { open: "<![CDATA[", close: "]]>" },
  { open: "<?", close: "?>" },
] as const;

/**
 * Detect a DTD / DOCTYPE declaration in raw XML, ignoring any literal
 * `<!DOCTYPE` that sits inside a comment, a CDATA section or a processing
 * instruction (including the leading `<?xml … ?>`).
 *
 * This is the XXE guard, so it must not be foolable. It walks the document once
 * from the start, so each construct is closed by its own terminator. The earlier
 * approach stripped comments and then CDATA with two regexes, and a processing
 * instruction such as `<?p <!-- ?><!DOCTYPE …>` made the comment regex swallow a
 * real DOCTYPE up to some later `-->`, so the document passed the guard.
 *
 * A construct that never closes makes the document malformed, which the parser
 * rejects anyway; the remainder is still checked, so a DOCTYPE after an
 * unterminated opener is reported rather than assumed to be hidden.
 */
export function containsDoctype(xml: string): boolean {
  let position = 0;
  while (position < xml.length) {
    const open = xml.indexOf("<", position);
    if (open === -1) return false;

    const construct = OPAQUE_CONSTRUCTS.find(({ open: opener }) =>
      xml.startsWith(opener, open),
    );
    if (construct === undefined) {
      if (xml.slice(open, open + 9).toUpperCase() === "<!DOCTYPE") return true;
      position = open + 1;
      continue;
    }

    const close = xml.indexOf(construct.close, open + construct.open.length);
    if (close === -1) return /<!DOCTYPE/i.test(xml.slice(open));
    position = close + construct.close.length;
  }
  return false;
}

interface ValidateOptions {
  /** Override the path to the vendored FE XSD (tests). */
  xsdPath?: string;
}

/** Run `xmllint`, returning its exit code and captured stderr. */
async function runXmllint(args: string[]): Promise<{ code: number; stderr: string }> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(["xmllint", ...args], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
  } catch (error) {
    throw new XmllintUnavailableError(
      `Failed to launch xmllint (is libxml2-utils installed?): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  // stderr is a ReadableStream because we requested `stderr: "pipe"` above.
  const stderrStream = proc.stderr as ReadableStream<Uint8Array>;
  const [stderr, code] = await Promise.all([
    new Response(stderrStream).text(),
    proc.exited,
  ]);

  if (code === 127) {
    throw new XmllintUnavailableError(
      "xmllint not found on PATH (install libxml2-utils in the container).",
    );
  }

  return { code, stderr };
}

/**
 * Validate an unsigned FE v4.4 XML document against the local, self-contained
 * pre-signature schema. Rejects any DTD-bearing document outright (XXE guard)
 * and never resolves anything over the network.
 */
export async function validateUnsignedDocumentXml(
  documentType: ValidatableDocumentType | string,
  xml: string,
  options: Omit<ValidateOptions, "xsdPath"> = {},
): Promise<XsdValidationResult> {
  const xsdPath =
    DOCUMENT_XSD_PATHS[documentType as ValidatableDocumentType] ?? undefined;
  if (xsdPath === undefined) {
    // Defence in depth: assertIssuable keeps ungeneratable types from ever
    // reaching the worker, so landing here means a bug -- fail loudly rather
    // than validate against the wrong schema.
    throw new Error(
      `no vendored XSD maps document type '${documentType}'; it cannot be validated yet`,
    );
  }
  return validateUnsignedFacturaXml(xml, { ...options, xsdPath });
}

export async function validateUnsignedFacturaXml(
  xml: string,
  options: ValidateOptions = {},
): Promise<XsdValidationResult> {
  // 1. Security guard: no DTDs. This runs before any XML parser touches the
  //    bytes, so entity-based attacks cannot execute even in principle.
  if (containsDoctype(xml)) {
    return {
      valid: false,
      errors: [
        "Document rejected: a DOCTYPE/DTD declaration is present. DTDs and " +
          "external entities are not permitted (XXE protection).",
      ],
    };
  }

  const xsdPath = options.xsdPath ?? DEFAULT_FE_V44_XSD_PATH;
  const xsdText = await readFile(xsdPath, "utf8");
  const derivedSchema = deriveUnsignedSchema(xsdText);

  const workDir = await mkdtemp(join(tmpdir(), "fe-v44-xsd-"));
  const schemaFile = join(workDir, "FacturaElectronica_V4.4.unsigned.xsd");
  const xmlFile = join(workDir, "document.xml");

  try {
    await writeFile(schemaFile, derivedSchema, "utf8");
    await writeFile(xmlFile, xml, "utf8");

    // --nonet : never touch the network (no schema/DTD/entity fetch).
    // --noout : we only care about the diagnostics, not a reserialised tree.
    // NOTE: --noent is deliberately NOT passed; it would *enable* entity
    // substitution, the opposite of what we want.
    const { code, stderr } = await runXmllint([
      "--nonet",
      "--noout",
      "--schema",
      schemaFile,
      xmlFile,
    ]);

    if (code === 0) {
      return { valid: true, errors: [] };
    }

    const errors = stderr
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    return {
      valid: false,
      errors: errors.length > 0 ? errors : [`xmllint exited with code ${code}`],
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
