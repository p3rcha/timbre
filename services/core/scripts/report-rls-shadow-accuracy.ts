/**
 * Counts the `rls_shadow_match` / `rls_shadow_mismatch` / `rls_shadow_error`
 * lines `shadow-verify.ts` logs, over whatever log window the caller feeds
 * it — the diligence step the shadow-mode dual-run exists for.
 *
 * `shadowVerify` writes no durable table of verdicts -- it logs to
 * stdout/stderr, the way every other operational log line in this service
 * does -- so there is nothing to SELECT here. Instead this reads plain text: container log output piped in on stdin, or a file
 * path given as an argument (a local `bun run dev` session's own console, or
 * a saved `docker compose logs --since <window> api > shadow.log`
 * capture). A mismatch or error line is JSON after its marker, exactly as
 * `console.error`/`console.info` in `shadow-verify.ts` wrote it.
 *
 * Read-only: parses text, prints a summary, writes nothing.
 */
import { readFileSync } from "node:fs"

type Verdict = "match" | "mismatch" | "error"

interface ParsedLine {
  verdict: Verdict
  accountId: string
  detail: string
}

const MARKERS: Record<string, Verdict> = {
  rls_shadow_match: "match",
  rls_shadow_mismatch: "mismatch",
  rls_shadow_error: "error",
}

/**
 * `shadowVerify` logs each event as `console.error("rls_shadow_mismatch",
 * JSON.stringify({ accountId, ... }))` -- a marker followed by one JSON
 * object, deliberately kept on a single line (an object passed directly to
 * console.error/info pretty-prints across several lines, which a
 * line-oriented reader like this one -- matching how container log output is
 * consumed -- cannot parse back out).
 */
function parseLine(line: string): ParsedLine | null {
  for (const [marker, verdict] of Object.entries(MARKERS)) {
    const at = line.indexOf(marker)
    if (at === -1) continue
    const rest = line.slice(at + marker.length).trim()
    try {
      const parsed = JSON.parse(rest) as { accountId?: string }
      return {
        verdict,
        accountId: parsed.accountId ?? "unknown",
        detail: rest,
      }
    } catch {
      return { verdict, accountId: "unknown", detail: rest }
    }
  }
  return null
}

function readInput(path: string | undefined): string {
  if (path) {
    return readFileSync(path, "utf8")
  }
  if (process.stdin.isTTY) {
    console.error(
      "Usage: bun run scripts/report-rls-shadow-accuracy.ts [log-file]\n" +
        "Pipe container log output in, or pass a saved capture as an argument."
    )
    process.exit(1)
  }
  return readFileSync(0, "utf8")
}

const input = readInput(process.argv[2])
const lines = input.split("\n").map(parseLine).filter((line): line is ParsedLine => line !== null)

if (lines.length === 0) {
  console.info(
    "No rls_shadow_* lines found in the given input -- shadow mode has not " +
      "verified any request yet, or APP_DATABASE_URL was never set on this " +
      "deployment."
  )
  process.exit(0)
}

const matches = lines.filter((line) => line.verdict === "match")
const mismatches = lines.filter((line) => line.verdict === "mismatch")
const errors = lines.filter((line) => line.verdict === "error")

console.info(`\n${lines.length} shadow-mode verdicts found.\n`)
console.info(`  match:    ${matches.length}`)
console.info(`  mismatch: ${mismatches.length}  <- the restricted role disagreed with the bypass role`)
console.info(`  error:    ${errors.length}  <- the shadow query itself failed (e.g. role/policy misconfigured)`)

if (mismatches.length > 0) {
  console.info(`\n${mismatches.length} mismatch(es):`)
  for (const line of mismatches) {
    console.info(`  ${line.accountId}: ${line.detail}`)
  }
}

if (errors.length > 0) {
  console.info(`\n${errors.length} error(s):`)
  for (const line of errors) {
    console.info(`  ${line.accountId}: ${line.detail}`)
  }
}
