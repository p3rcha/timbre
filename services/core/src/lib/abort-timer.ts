/**
 * An abort handle for outbound Hacienda requests under a timeout.
 *
 * Racing a fetch against `setTimeout` alone rejects the caller but leaves the
 * request itself in flight -- connection, TLS session and unread body stay
 * alive until the server answers. Passing this timer's `signal` into `fetch`
 * makes the timeout actually tear the request down; `timedOut` then tells the
 * caller whether a rejection was caused by the deadline rather than the wire.
 */
export interface AbortTimer {
  readonly signal: AbortSignal;
  /** True once the deadline fired and `signal` was aborted. */
  readonly timedOut: boolean;
  /** Stop the deadline; always call when the attempt finishes either way. */
  clear(): void;
}

export function startAbortTimer(timeoutMs: number): AbortTimer {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    get timedOut() {
      return controller.signal.aborted;
    },
    clear() {
      clearTimeout(timer);
    },
  };
}
