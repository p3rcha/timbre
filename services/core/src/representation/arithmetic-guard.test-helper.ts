import { SyntaxKind } from "typescript/unstable/ast";
import { createScanner } from "typescript/unstable/ast/scanner";

/**
 * Tokenizes a source file with the real TypeScript scanner and flags
 * arithmetic on a value: binary and unary operators (`+ - * / % **`),
 * increment/decrement (`++ --`), the APIs that convert a stored decimal
 * string into a lossy floating-point number or a re-rounded one
 * (`Number`, `parseFloat`, `parseInt`, `BigInt`, `Math.*`, `.toFixed(...)`,
 * `.toPrecision(...)`, `.toLocaleString(...)`), and anything that would pull
 * in a decimal library (`import ... from "decimal.js"`).
 *
 * Shared by every module in `src/representation/` that claims to do no
 * arithmetic, so there is exactly one definition of what that claim means.
 * `format.ts` is checked directly. `renderer.tsx` cannot be: JSX
 * desynchronizes this scanner, because `</Text>` is a closing tag and the
 * `/` would be rescanned as the start of a regular expression. Its caller
 * transpiles it to plain JavaScript with a real parser first and hands the
 * result here -- which also erases the comments, so the same
 * prose-is-not-code guarantee holds by a different route.
 *
 * `typescript@7` (the native/Go-ported compiler that this repo's
 * `typescript` devDependency now resolves to) does not expose a classic
 * `ts.createSourceFile` / `ts.forEachChild` parser for standalone use --
 * only its scanner is reachable synchronously, via the `typescript/unstable/
 * ast/scanner` subpath. So this walks tokens rather than AST nodes, and does
 * the two things a full parser would otherwise do for us:
 *
 * 1. Disambiguates `/` between division and a regex literal by tracking the
 *    preceding significant token (the standard technique: a `/` is a regex
 *    start unless the previous token could itself end a value, e.g. an
 *    identifier, a literal, or a closing bracket) and calling
 *    `reScanSlashToken()` when it's a regex start. This is what lets this
 *    tell `fractionPart.replace(/0+$/, "")` (the `+` is a quantifier inside
 *    a RegularExpressionLiteral token, never visited as an operator) apart
 *    from `value - 1` (a real MinusToken).
 * 2. Tracks brace depth inside `${...}` template substitutions so a `}`
 *    that closes a substitution is rescanned as template text
 *    (`reScanTemplateToken`) rather than misread as an ordinary
 *    CloseBraceToken -- otherwise the scanner desyncs at the first template
 *    literal and mis-tokenizes everything after it, including unrelated
 *    code and comments.
 *
 * Comments are lexical trivia: `createScanner(true, ...)` never emits a
 * token for them, so prose in a checked file can name `toFixed`, `Number()`
 * and `decimal.js` without tripping the check -- only real code does.
 */
export function findArithmeticViolations(source: string): string[] {
  const VALUE_END = new Set<number>([
    SyntaxKind.Identifier,
    SyntaxKind.NumericLiteral,
    SyntaxKind.BigIntLiteral,
    SyntaxKind.StringLiteral,
    SyntaxKind.NoSubstitutionTemplateLiteral,
    SyntaxKind.TemplateTail,
    SyntaxKind.RegularExpressionLiteral,
    SyntaxKind.CloseParenToken,
    SyntaxKind.CloseBracketToken,
    SyntaxKind.CloseBraceToken,
    SyntaxKind.PlusPlusToken,
    SyntaxKind.MinusMinusToken,
    SyntaxKind.ThisKeyword,
    SyntaxKind.SuperKeyword,
    SyntaxKind.TrueKeyword,
    SyntaxKind.FalseKeyword,
    SyntaxKind.NullKeyword,
  ]);

  const ARITHMETIC = new Set<number>([
    SyntaxKind.PlusToken,
    SyntaxKind.MinusToken,
    SyntaxKind.AsteriskToken,
    SyntaxKind.SlashToken,
    SyntaxKind.PercentToken,
    SyntaxKind.AsteriskAsteriskToken,
    SyntaxKind.PlusPlusToken,
    SyntaxKind.MinusMinusToken,
  ]);

  /** Globals that turn a stored decimal string into a number. */
  const GLOBAL_NUMERICS = new Set([
    "Number",
    "parseFloat",
    "parseInt",
    "BigInt",
    "Math",
  ]);

  /** Members that re-round or re-render a number's digits. */
  const NUMERIC_METHODS = new Set([
    "toFixed",
    "toPrecision",
    "toExponential",
    "toLocaleString",
  ]);

  const scanner = createScanner(true, undefined, source);
  const violations: string[] = [];
  // One entry per currently-open `${` substitution, counting any braces
  // nested inside it (object literals, blocks) so we know which `}` is the
  // substitution's own closer.
  const templateBraceDepth: number[] = [];

  const locate = () => {
    const start = scanner.getTokenStart();
    const before = source.slice(0, start).split("\n");
    const line = before.length;
    return `line ${line}: ${scanner.getTokenText()}`;
  };

  let prev: number | undefined;
  let kind = scanner.scan();

  while (kind !== SyntaxKind.EndOfFile) {
    if (kind === SyntaxKind.SlashToken && !VALUE_END.has(prev as number)) {
      kind = scanner.reScanSlashToken();
    }

    if (kind === SyntaxKind.TemplateHead) {
      templateBraceDepth.push(0);
    } else if (templateBraceDepth.length > 0) {
      if (kind === SyntaxKind.OpenBraceToken) {
        templateBraceDepth[templateBraceDepth.length - 1]!++;
      } else if (kind === SyntaxKind.CloseBraceToken) {
        if (templateBraceDepth[templateBraceDepth.length - 1]! > 0) {
          templateBraceDepth[templateBraceDepth.length - 1]!--;
        } else {
          kind = scanner.reScanTemplateToken(false);
          if (
            kind === SyntaxKind.TemplateTail ||
            kind === SyntaxKind.NoSubstitutionTemplateLiteral
          ) {
            templateBraceDepth.pop();
          }
        }
      }
    }

    if (ARITHMETIC.has(kind)) {
      const label =
        kind === SyntaxKind.PlusPlusToken || kind === SyntaxKind.MinusMinusToken
          ? "increment/decrement"
          : "arithmetic operator";
      violations.push(`${label} -- ${locate()}`);
    }

    // Bare identifiers: flagged wherever they appear, which also catches
    // `Number.parseFloat(...)` and every `Math.*` without enumerating the
    // members.
    if (
      kind === SyntaxKind.Identifier &&
      GLOBAL_NUMERICS.has(scanner.getTokenText()) &&
      prev !== SyntaxKind.DotToken
    ) {
      violations.push(`forbidden global ${scanner.getTokenText()} -- ${locate()}`);
    }
    // Members: only after a dot, so a local variable happening to be named
    // `toFixed` is not confused for the method.
    if (
      kind === SyntaxKind.Identifier &&
      NUMERIC_METHODS.has(scanner.getTokenText()) &&
      prev === SyntaxKind.DotToken
    ) {
      violations.push(
        `forbidden call .${scanner.getTokenText()}(...) -- ${locate()}`,
      );
    }
    if (
      kind === SyntaxKind.StringLiteral &&
      scanner.getTokenText().includes("decimal.js")
    ) {
      violations.push(`forbidden import decimal.js -- ${locate()}`);
    }

    prev = kind;
    kind = scanner.scan();
  }

  return violations;
}
