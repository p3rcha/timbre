/**
 * Latency and outcome arithmetic for a load run.
 *
 * Small enough to look obvious, and separated out anyway: an off-by-one in a
 * percentile is invisible in a report (the number still looks like a latency)
 * and a sizing decision gets made on it.
 */

/** One request's outcome, as the driver recorded it. */
export interface LoadSample {
  latencyMs: number;
  ok: boolean;
  /** The API's error code when it refused, or a transport label. Null on success. */
  code: string | null;
}

export interface LoadSummary {
  total: number;
  ok: number;
  failed: number;
  /** Null when nothing was recorded — never 0, which would read as "instant". */
  min: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
  /** Null when the caller supplied no window, or a zero-length one. */
  throughputPerSecond: number | null;
  /** How many failures carried each code, so a run says which refusal dominated. */
  byCode: Record<string, number>;
}

/**
 * Nearest-rank percentile: the smallest value at or above which `p` percent of
 * the sample sits. Chosen over interpolation because a reported latency should
 * be a latency that actually happened.
 */
export function percentile(samples: readonly number[], p: number): number | null {
  if (samples.length === 0) return null;

  // Copied before sorting: the driver keeps its raw samples for the JSON
  // report, and sorting in place would destroy their arrival order.
  const sorted = [...samples].sort((a, b) => a - b);
  if (p <= 0) return sorted[0] ?? null;
  if (p >= 100) return sorted[sorted.length - 1] ?? null;

  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(rank, sorted.length) - 1] ?? null;
}

export function summarize(
  samples: readonly LoadSample[],
  windowMs?: number,
): LoadSummary {
  const latencies = samples.map((sample) => sample.latencyMs);
  const byCode: Record<string, number> = {};
  let ok = 0;

  for (const sample of samples) {
    if (sample.ok) {
      ok += 1;
      continue;
    }
    const code = sample.code ?? "unknown";
    byCode[code] = (byCode[code] ?? 0) + 1;
  }

  return {
    total: samples.length,
    ok,
    failed: samples.length - ok,
    min: percentile(latencies, 0),
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    p99: percentile(latencies, 99),
    max: percentile(latencies, 100),
    throughputPerSecond:
      windowMs === undefined || windowMs <= 0
        ? null
        : (samples.length / windowMs) * 1000,
    byCode,
  };
}
