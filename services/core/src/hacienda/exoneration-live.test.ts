import { describe, expect, test } from "bun:test";

import { loadConfig } from "../config";
import { createHaciendaExonerationClient } from "./exoneration-client";

/**
 * Contract test against Hacienda's **live** exoneration-authorization lookup.
 *
 * Gated behind `RUN_HACIENDA_EXONERATION_LIVE=true` so the ordinary suite never
 * depends on Hacienda being reachable:
 *
 * ```sh
 * docker compose run --rm -e RUN_HACIENDA_EXONERATION_LIVE=true api \
 *   bun test src/hacienda/exoneration-live.test.ts
 * ```
 *
 * No credentials are involved: the endpoint is public. But an authorization
 * number is not -- it is a piece of a customer's tax affairs, so it is read
 * from `HACIENDA_EXONERATION_TEST_AUTHORIZATION` and **never committed, never
 * fixtured, never logged**. Without it the positive case skips with an explicit
 * message rather than pretending to have run.
 *
 * This test is the whole reason the 200-parsing code in `exoneration-client.ts`
 * is labelled provisional. Only the 404 below is verified against the live
 * service (`docs/fiscal/hacienda-public-apis.md`); the success shape was
 * inferred and is confirmed *here*, the first time a real authorization number
 * exists. When this positive case first runs and fails,
 * that is information, not a regression: whatever Hacienda actually returns
 * wins -- fix the client, the unit-test fixture and the API doc together.
 */

const describeLive =
  process.env.RUN_HACIENDA_EXONERATION_LIVE === "true" ? describe : describe.skip;

/** The documented placeholder form; no such authorization exists. Safe to commit. */
const UNKNOWN_AUTHORIZATION = "AL-00000000-00";

const testAuthorization = process.env.HACIENDA_EXONERATION_TEST_AUTHORIZATION;

describeLive("Hacienda exoneration authorizations (live)", () => {
  const config = loadConfig(process.env);
  const client = createHaciendaExonerationClient({
    baseUrl: config.haciendaExonerationBaseUrl,
    timeoutMs: config.haciendaExonerationTimeoutMs,
  });

  test(
    "an unknown authorization resolves to a definitive not-found",
    async () => {
      expect(await client.lookup(UNKNOWN_AUTHORIZATION)).toBeNull();
    },
    20_000,
  );

  test(
    "a real authorization resolves to a grant matching the documented shape",
    async () => {
      if (!testAuthorization) {
        // Not a silent pass: the run output says exactly what is missing and
        // why no one may invent it.
        console.warn(
          "SKIPPED: set HACIENDA_EXONERATION_TEST_AUTHORIZATION to a real authorization number to confirm the /fe/ex 200 shape. It must never be committed or fixtured.",
        );
        return;
      }

      const grant = await client.lookup(testAuthorization);
      expect(grant).not.toBeNull();
      // Assert on the shape only -- the values belong to a real taxpayer and
      // must not end up in CI output.
      expect(grant!.authorizationNumber).toBe(
        testAuthorization.trim().toUpperCase(),
      );
      expect(grant!.percentage).toMatch(/^\d+\.\d{2}$/);
      expect(Number.isNaN(Date.parse(grant!.fechaEmisionEX))).toBe(false);
      expect(Number.isNaN(Date.parse(grant!.validFrom))).toBe(false);
      expect(Number.isNaN(Date.parse(grant!.validUntil))).toBe(false);
      expect(Array.isArray(grant!.coveredCabys)).toBe(true);
      // NOT merely "is an array". An EMPTY list here is the exact failure this
      // test exists to detect: it means our mapping is wrong -- most likely
      // that Hacienda signals "covers every CAByS" with a flag rather than an
      // explicit list -- and NOT that the grant covers nothing. A real grant
      // always covers at least one code. Left as `Array.isArray` alone, this
      // test passes green against precisely the response that would make
      // `deriveSaleLines` refuse legitimately exonerated documents with
      // `exoneration_cabys_not_covered`.
      expect(grant!.coveredCabys.length).toBeGreaterThan(0);
    },
    20_000,
  );
});
