import { expect, test } from "bun:test";
import { redisConnectionOptions } from "./client";

test("uses fail-fast Redis retries for the gateway and persistent retries for workers", () => {
  expect(redisConnectionOptions("gateway").maxRetriesPerRequest).toBe(1);
  expect(redisConnectionOptions("worker").maxRetriesPerRequest).toBeNull();
});
