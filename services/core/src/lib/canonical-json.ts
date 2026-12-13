/**
 * Canonical JSON: stable bytes for a value, with recursively sorted object keys
 * (arrays keep their order) and `undefined`-valued properties dropped.
 *
 * Two callers depend on it for different reasons, which is why it lives here
 * rather than inside either of them:
 *
 * - `invoices/service.ts` fingerprints a create request, so a semantically
 *   identical body must hash identically regardless of key order;
 * - `webhooks/outbox.ts` builds the exact bytes an HMAC covers, so a consumer
 *   recomputing the signature over the received body must arrive at the same
 *   string we signed.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(",")}}`;
}
