import { describe, expect, test } from "bun:test";

import { loadConfig } from "../config";
import { createHaciendaRegistryHttpClient } from "./registry-client";

/**
 * Contract test against Hacienda's **live** public taxpayer registry.
 *
 * Gated behind `RUN_HACIENDA_REGISTRY_LIVE=true` so the ordinary suite never
 * depends on Hacienda being reachable, and so a developer offline is not told
 * their change broke something. Run it when touching the registry client, or to
 * re-confirm the contract after a Hacienda change:
 *
 * ```sh
 * docker compose run --rm -e RUN_HACIENDA_REGISTRY_LIVE=true api \
 *   bun test src/hacienda/registry-live.test.ts
 * ```
 *
 * No credentials are involved: this endpoint is public. The identifications
 * below are public registry data, not test fixtures — a real, long-registered
 * legal entity and a number with no record.
 */

const describeLive =
  process.env.RUN_HACIENDA_REGISTRY_LIVE === "true" ? describe : describe.skip;

const REGISTERED_LEGAL_ENTITY = "3101123456";
const UNREGISTERED = "3101999999";

describeLive("Hacienda taxpayer registry (live)", () => {
  const client = createHaciendaRegistryHttpClient({
    baseUrl: loadConfig(process.env).haciendaRegistryBaseUrl as string,
  });

  test(
    "a registered legal entity resolves to active",
    async () => {
      expect(await client.lookup(REGISTERED_LEGAL_ENTITY)).toEqual({
        active: true,
      });
    },
    20_000,
  );

  test(
    "an unknown identification resolves to a definitive not-found",
    async () => {
      expect(await client.lookup(UNREGISTERED)).toBeNull();
    },
    20_000,
  );

  test(
    "a malformed identification throws rather than reporting not-found",
    async () => {
      // Hacienda answers 400 here. Reporting that as "not found" would cache an
      // `invalid` verdict for an identification it never actually evaluated.
      await expect(client.lookup("abc")).rejects.toThrow(/400/);
    },
    20_000,
  );
});
