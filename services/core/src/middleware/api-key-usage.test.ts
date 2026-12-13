import { describe, expect, test } from "bun:test";

import { createApiKeyUsageRecorder } from "./api-key-usage";

const HASH = "a".repeat(64);
const MINUTE = 60_000;

function recorder(options: { failTouch?: boolean } = {}) {
  let clock = Date.parse("2026-10-01T12:00:00.000Z");
  const touches: { hash: string; at: Date; staleBefore: Date }[] = [];
  const errors: unknown[] = [];
  const record = createApiKeyUsageRecorder({
    touch: async (hash, at, staleBefore) => {
      if (options.failTouch) throw new Error("database unavailable");
      touches.push({ hash, at, staleBefore });
    },
    intervalMs: 5 * MINUTE,
    now: () => new Date(clock),
    onError: (error) => errors.push(error),
  });
  return {
    record,
    touches,
    errors,
    advance(ms: number) {
      clock += ms;
    },
  };
}

describe("API key usage recording", () => {
  test("the first use of a key is written, with the stale cutoff one interval back", async () => {
    const { record, touches } = recorder();

    await record(HASH);

    expect(touches).toHaveLength(1);
    expect(touches[0]!.at.toISOString()).toBe("2026-10-01T12:00:00.000Z");
    expect(touches[0]!.staleBefore.toISOString()).toBe(
      "2026-10-01T11:55:00.000Z",
    );
  });

  test("repeat uses inside the interval never reach the database", async () => {
    const { record, touches, advance } = recorder();

    await record(HASH);
    advance(4 * MINUTE);
    await record(HASH);
    await record(HASH);

    expect(touches).toHaveLength(1);
  });

  test("a use after the interval is written again", async () => {
    const { record, touches, advance } = recorder();

    await record(HASH);
    advance(5 * MINUTE);
    await record(HASH);

    expect(touches).toHaveLength(2);
  });

  test("different keys are throttled independently", async () => {
    const { record, touches } = recorder();

    await record(HASH);
    await record("b".repeat(64));

    expect(touches.map((touch) => touch.hash)).toEqual([HASH, "b".repeat(64)]);
  });

  test("a failed write is reported, never thrown, and retried on the next use", async () => {
    const { record, errors, advance } = recorder({ failTouch: true });

    await record(HASH);
    advance(1_000);
    await record(HASH);

    expect(errors).toHaveLength(2);
  });
});
