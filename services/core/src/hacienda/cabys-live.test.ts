import { describe, expect, test } from "bun:test";
import { loadConfig } from "../config";
import { createHaciendaCabysHttpClient } from "./cabys-client";

/**
 * Contract test against Hacienda's **live** public CAByS catalog.
 *
 * Gated behind `RUN_HACIENDA_CABYS_LIVE=true` so the ordinary suite never
 * depends on Hacienda being reachable:
 *
 * ```sh
 * docker compose run --rm -e RUN_HACIENDA_CABYS_LIVE=true api \
 *   bun test src/hacienda/cabys-live.test.ts
 * ```
 *
 * No credentials are involved: this endpoint is public. The code below is real
 * catalog data, not a fixture. If these assertions start failing, Hacienda
 * changed the contract -- update docs/fiscal/hacienda-public-apis.md too.
 */

const describeLive =
  process.env.RUN_HACIENDA_CABYS_LIVE === "true" ? describe : describe.skip;

const KNOWN_CODE = "2312000000300";
const UNKNOWN_CODE = "9999999999999";

describeLive("Hacienda CAByS catalog (live)", () => {
  const config = loadConfig(process.env);
  const client = createHaciendaCabysHttpClient({
    baseUrl: config.haciendaCabysBaseUrl,
    timeoutMs: config.haciendaCabysTimeoutMs,
  });

  test("resolves a known code with a rate", async () => {
    const result = await client.lookup(KNOWN_CODE);
    expect(result).not.toBeNull();
    expect(result!.code).toBe(KNOWN_CODE);
    expect(result!.description.length).toBeGreaterThan(0);
    expect(result!.rate).toMatch(/^\d+\.\d{2}$/);
  });

  test("returns null for an unknown code", async () => {
    expect(await client.lookup(UNKNOWN_CODE)).toBeNull();
  });
});
