/**
 * When each API key was last used, so a customer can tell a dead key from a
 * live one before revoking it.
 *
 * Authentication is the hottest path in the engine, so this must not turn
 * every request into a write. Two layers keep it cheap:
 *
 * - In this process, a key touched within `intervalMs` is skipped without
 *   a database round trip at all.
 * - In the database, `touch` updates only a row whose `last_used_at` is null
 *   or older than `staleBefore`, so several machines each recording the same
 *   key within one interval write it once.
 *
 * The value is therefore accurate to `intervalMs`, which is all a "last used"
 * column needs to answer. A failed write is reported and forgotten: it must
 * never fail or slow the request that triggered it, and the next use retries.
 */

export interface ApiKeyUsageRecorderOptions {
  touch(hash: string, at: Date, staleBefore: Date): Promise<void>;
  intervalMs: number;
  now?: () => Date;
  onError?: (error: unknown) => void;
}

/** Bound on the in-process map, so a flood of distinct keys cannot grow it forever. */
const MAX_TRACKED_KEYS = 10_000;

export function createApiKeyUsageRecorder(
  options: ApiKeyUsageRecorderOptions,
): (hash: string) => Promise<void> {
  const now = options.now ?? (() => new Date());
  const onError =
    options.onError ??
    ((error) => {
      console.error("Unable to record API key use", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    });
  const lastWritten = new Map<string, number>();

  return async function recordUse(hash: string): Promise<void> {
    const at = now();
    const previous = lastWritten.get(hash);
    if (previous !== undefined && at.getTime() - previous < options.intervalMs) {
      return;
    }

    if (lastWritten.size >= MAX_TRACKED_KEYS) {
      lastWritten.clear();
    }
    lastWritten.set(hash, at.getTime());
    try {
      await options.touch(
        hash,
        at,
        new Date(at.getTime() - options.intervalMs),
      );
    } catch (error) {
      // Forget the attempt so the next use retries rather than waiting out
      // a whole interval on a write that never happened.
      lastWritten.delete(hash);
      onError(error);
    }
  };
}
