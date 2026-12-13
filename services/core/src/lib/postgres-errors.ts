/** Postgres `unique_violation`. */
const UNIQUE_VIOLATION = "23505";

/**
 * Whether an error is (or wraps) a Postgres unique-constraint violation.
 *
 * The cause chain matters: Drizzle wraps driver errors in a `DrizzleQueryError`
 * whose own message is the failed SQL and which carries no `code`, so a check
 * that only inspects the top-level error misses real conflicts — and a caller
 * relying on it (idempotent replay, duplicate-endpoint mapping) would surface a
 * 500 instead of its intended outcome.
 */
export function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  while (current !== null && current !== undefined) {
    if (
      typeof current === "object" &&
      "code" in current &&
      (current as { code: unknown }).code === UNIQUE_VIOLATION
    ) {
      return true;
    }
    current =
      typeof current === "object" && "cause" in current
        ? (current as { cause: unknown }).cause
        : null;
  }
  return false;
}
