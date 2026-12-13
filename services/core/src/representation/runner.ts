import { fileURLToPath } from "node:url";

import { REPRESENTATION_PDF_ARTIFACT } from "../invoices/artifacts";
import { encodeRenderRequest, type WireFailure } from "./render-ipc";
import type { RepresentationInput } from "./renderer";
import type {
  DueRender,
  RenderRepository,
  RenderStore,
  RenderableInvoice,
} from "./store";

/**
 * The render outbox's worker: claim a batch, draw each document, store the PDF,
 * record the outcome. Modelled on `webhooks/delivery.ts`'s
 * `createWebhookDeliveryRunner`, because it is the same kind of thing — a
 * bounded, at-least-once drain of a Postgres queue whose `FOR UPDATE SKIP
 * LOCKED` claim is the concurrency control.
 *
 * The rule this file exists to honour is that **a render failure can never move
 * fiscal state**. It is enforced structurally rather than by care: the only
 * writes reachable from here are `RenderRepository.saveArtifact`, its
 * append-only `recordExhaustion`, and the three outbox writes on `RenderStore`
 * (see their docstrings on what is deliberately absent). There is no
 * `transition` in this module's reach, so the worst outcome available is an
 * accepted invoice with three artifacts instead of four, its render row
 * `failed`, its `last_error` saying why, and a `representation_failed` event
 * saying so on the document itself.
 */

// ---------------------------------------------------------------------------
// Timeout, enforced by killing something
// ---------------------------------------------------------------------------

/** Raised when a render outlives `policy.timeoutMs`; recorded as the attempt's error. */
export class RenderTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`the render did not finish within ${timeoutMs}ms and was abandoned`);
    this.name = "RenderTimeoutError";
  }
}

/**
 * Raised when a render was aborted but the platform did not preserve WHY.
 *
 * Bun does not reliably carry `abort(reason)` through to `signal.reason` when
 * the abort comes from a timer callback: measured on 1.3.14, `aborted` is true
 * and `reason` is `undefined`. Throwing that raw wrote the literal string
 * `"undefined"` into `representation_renders.last_error` -- the single field
 * that explains why a document never got its PDF. So a lost reason becomes
 * this, and `renderFailure` below trades it for the deadline the runner held.
 */
export class RenderAbortedError extends Error {
  constructor() {
    super("the render was aborted before it produced a document");
    this.name = "RenderAbortedError";
  }
}

/** The reason an abort carries, or a truthful stand-in when it carries none. */
function abortFailure(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  if (reason !== undefined) return new Error(String(reason));
  return new RenderAbortedError();
}

/**
 * A render running somewhere it can be killed, plus the kill switch.
 *
 * The seam is `kill`, and it is the whole point. A timeout that only stops
 * waiting is nominal: the abandoned `renderToBuffer` keeps its memory and its
 * pending handle, and the slot it occupies is never returned. `kill` returns
 * it -- and because the isolate is an OS process, "returns it" includes the
 * native memory react-pdf leaked while drawing. See `render-worker.ts` for the
 * measurement that ruled out the thread this used to be.
 */
export interface RenderIsolate {
  /** Settles with the PDF bytes, or rejects with why the isolate could not produce them. */
  readonly result: Promise<Uint8Array>;
  /** Frees the isolate whether or not `result` has settled. Safe to call twice. */
  kill(): Promise<void>;
}

export type StartRenderIsolate = (input: RepresentationInput) => RenderIsolate;

/**
 * Resolved relative to this module rather than to the process's cwd, so the
 * render entry is found however the service was started. Both supported ways
 * of starting it run from source (`compose.yaml` and `start:worker` both do
 * `bun src/worker.ts`); a bundled `dist/` would need `render-worker.ts` added
 * to the build as its own entry point, and would fail loudly on the first
 * render if it were not.
 */
const RENDER_WORKER_PATH = fileURLToPath(
  new URL("./render-worker.ts", import.meta.url),
);

/**
 * Claim the rejection of a `FileSink` write nobody is going to await.
 *
 * `FileSink.write` and `FileSink.end` return a number when the bytes fit the
 * OS pipe buffer and a **promise** when they do not -- and a render request
 * carrying a logo always outgrows the 64 KB buffer, so the common production
 * case is the promise. That flush is still in the air when the already-aborted
 * branch of `renderInIsolate` kills the child, or when the child dies during
 * its own `import("./renderer")`, and the read end closing rejects it with
 * `EOF ... syscall: "write"`. Nobody awaits it, and an unhandled rejection is
 * process-fatal under Bun: measured on 1.3.14, the parent's exit code becomes
 * 1 -- which in the worker means the invoice pipeline and the webhook outbox
 * dying because a render was abandoned. Exactly the hazard the rest of this
 * module is built to prevent, on the path every logo-carrying render takes.
 *
 * Swallowing is the whole handling this needs. A write that failed means the
 * child is already gone, and `result` below turns its exit into the attempt's
 * recorded error -- reporting it twice would say nothing new.
 */
function claimWriteFailure(result: number | Promise<number>): void {
  if (typeof result !== "number") result.catch(() => {});
}

/** What the child says when it exits without having written an answer. */
function exitFailure(code: number | null, stderr: string): Error {
  const tail = stderr.trim().split("\n").slice(-5).join("\n");
  const why =
    `the render isolate exited with code ${String(code)} ` +
    `before producing a document`;
  return new Error(tail === "" ? why : `${why}: ${tail}`);
}

/**
 * The production isolate: one short-lived child process per render, killed on
 * the way out.
 *
 * A process rather than a thread because only a process exit gives the native
 * memory back -- `render-worker.ts`'s header carries the measurement. The cost
 * is a cold `bun` start per render; the outbox drains sequentially on a poll
 * interval and issuance never waits on it, so throughput here was never the
 * scarce thing.
 */
export const startRenderWorker: StartRenderIsolate = (input) => {
  const child = Bun.spawn([process.execPath, RENDER_WORKER_PATH], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  // Feeding stdin can fail on its own (a child killed before it read, a broken
  // pipe). That is not a reason to reject twice: the child is about to exit,
  // and the exit path below is what says so. Both halves have their rejection
  // CLAIMED -- see `claimWriteFailure`; this is the one write in this file
  // nobody awaits.
  try {
    claimWriteFailure(child.stdin.write(encodeRenderRequest(input)));
    claimWriteFailure(child.stdin.end());
  } catch {
    child.kill();
  }

  const result = (async (): Promise<Uint8Array> => {
    // Both pipes are drained unconditionally: a child blocked writing into a
    // full pipe nobody reads would sit there until the deadline killed it,
    // which would look exactly like the hang this isolate exists to bound.
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).bytes(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    if (code === 0) return stdout;
    if (stdout.byteLength === 0) throw exitFailure(code, stderr);

    let failure: WireFailure;
    try {
      failure = JSON.parse(new TextDecoder().decode(stdout)) as WireFailure;
    } catch {
      throw exitFailure(code, stderr);
    }
    const error = new Error(failure.error);
    // The isolate's own stack, not this process's -- a stack pointing at these
    // three lines would say nothing about why the render failed.
    if (failure.stack) error.stack = failure.stack;
    throw error;
  })();

  let killed: Promise<void> | null = null;

  return {
    result,
    kill(): Promise<void> {
      // `renderInIsolate` legitimately kills twice (once on abort, once in its
      // `finally`), and `child.exited` is already settled by then; one memoized
      // promise answers every call.
      killed ??= (async () => {
        child.kill();
        await child.exited;
      })();
      return killed;
    },
  };
};

/**
 * Run one render under `signal`. Aborting the signal kills the render process,
 * which frees the slot for real — that is the difference between this and
 * racing a promise.
 */
export async function renderInIsolate(
  input: RepresentationInput,
  signal: AbortSignal,
  start: StartRenderIsolate = startRenderWorker,
): Promise<Uint8Array> {
  const isolate = start(input);
  if (signal.aborted) {
    // The deadline passed before this render even began -- the row's load
    // outlived it. `isolate.result` is about to reject on the killed child's
    // exit and NOBODY is awaiting it, and an unhandled rejection
    // takes the whole worker process down under Bun: the invoice pipeline and
    // the webhook outbox would die with it, which is a render failure moving
    // fiscal processing. Claim the rejection before abandoning it.
    isolate.result.catch(() => {});
    await isolate.kill();
    throw abortFailure(signal);
  }
  const onAbort = () => {
    // Nothing awaits this one, and an unhandled rejection is process-fatal
    // under Bun -- which is why the aborted branch above claims its rejection
    // too. A kill that fails leaves the deadline's own error as the outcome,
    // which is the truthful one.
    void isolate.kill().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await isolate.result;
  } finally {
    signal.removeEventListener("abort", onAbort);
    // Also on the success path: a child that has written its document is
    // already exiting, and this is what reaps it rather than leaving one
    // zombie per render.
    await isolate.kill();
  }
}

// ---------------------------------------------------------------------------
// Policy and dependencies
// ---------------------------------------------------------------------------

export interface RenderPolicy {
  /** Total attempts per document before the outbox row is `failed`. */
  maxAttempts: number;
  backoffMs: number;
  maxBackoffMs: number;
  /** Fraction of each delay that is randomized, in [0, 1]. */
  jitterRatio: number;
  /** Deadline for one attempt -- the row's load and its render; the isolate is killed when it passes. */
  timeoutMs: number;
  /** Documents claimed per run. */
  batchSize: number;
  /** How long a claimed row is reserved; must exceed `timeoutMs` (config.ts refuses otherwise). */
  leaseMs: number;
}

export interface RenderDependencies {
  store: RenderStore;
  repository: RenderRepository;
  policy: RenderPolicy;
  /**
   * Injectable for tests; defaults to the child-process isolate. The signal is
   * not advisory — the default implementation kills the process on abort, so an
   * implementation that ignores it makes the timeout nominal again.
   */
  render?: (
    input: RepresentationInput,
    signal: AbortSignal,
  ) => Promise<Uint8Array>;
  now?: () => Date;
  random?: () => number;
  /** Injectable for tests; defaults to `console.error`. */
  onError?: (message: string, context: Record<string, unknown>) => void;
}

export interface RenderRunResult {
  claimed: number;
  rendered: number;
  /** Rows that spent their last attempt this run, and are now `failed`. */
  failed: number;
}

/**
 * Exponential backoff with bounded jitter, in the window `[delay * (1 - ratio),
 * delay]` so jitter only ever shortens the nominal delay and the cap stays
 * honest.
 *
 * A local copy of the arithmetic `webhooks/delivery.ts` uses, for the reason
 * that file gives for its own copy: importing it would pull an unrelated
 * component into this module's graph to share nine lines.
 */
export function computeRenderBackoffMs(
  attempt: number,
  settings: Pick<RenderPolicy, "backoffMs" | "maxBackoffMs" | "jitterRatio">,
  random: () => number,
): number {
  const exponent = Math.max(0, attempt - 1);
  const nominal = Math.min(
    settings.backoffMs * 2 ** exponent,
    settings.maxBackoffMs,
  );
  return Math.round(
    nominal * (1 - settings.jitterRatio) +
      nominal * settings.jitterRatio * random(),
  );
}

/** Postgres' unique-violation SQLSTATE. */
const UNIQUE_VIOLATION = "23505";

/**
 * A losing race on `(invoice_id, artifact_type)` means another worker already
 * wrote this PDF, which is exactly the outcome we wanted — success, not an
 * error. The supplied repository dedupes with `ON CONFLICT DO NOTHING` so this
 * normally never fires; it is here because "the artifact exists" must not
 * depend on which of the two ways it came to exist.
 */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === UNIQUE_VIOLATION
  );
}

/**
 * What lands in `representation_renders.last_error`. The stack is preferred
 * over `name: message` because this row IS the diagnosis -- there is no other
 * record of why a document never got its PDF, and the isolate has already cost
 * the reader the stack they would have had from an in-process render.
 */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.stack ?? `${error.name}: ${error.message}`;
}

/**
 * The renderer needs a clave, a consecutive, a frozen input and a frozen
 * calculation. A row missing any of them cannot be drawn, and saying so beats
 * asserting the nulls away and producing a page with `undefined` on it.
 */
function toRenderInput(invoice: RenderableInvoice): RepresentationInput {
  const missing = [
    invoice.clave === null ? "clave" : null,
    invoice.numeroConsecutivo === null ? "numeroConsecutivo" : null,
    invoice.document === null ? "input_snapshot" : null,
    invoice.snapshot === null ? "calculated_snapshot" : null,
  ].filter((name): name is string => name !== null);

  if (missing.length > 0) {
    throw new Error(
      `invoice ${invoice.id} cannot be rendered: missing ${missing.join(", ")}`,
    );
  }

  return {
    documentType: invoice.documentType,
    document: invoice.document!,
    snapshot: invoice.snapshot!,
    clave: invoice.clave!,
    numeroConsecutivo: invoice.numeroConsecutivo!,
    branding: invoice.branding,
  };
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

export function createRenderRunner(
  dependencies: RenderDependencies,
): () => Promise<RenderRunResult> {
  const { store, repository, policy } = dependencies;
  const render = dependencies.render ?? renderInIsolate;
  const now = dependencies.now ?? (() => new Date());
  const random = dependencies.random ?? Math.random;
  const onError =
    dependencies.onError ??
    ((message, context) => {
      console.error(message, context);
    });

  /** One attempt: load, draw under the deadline, store. Never throws. */
  async function attempt(
    due: DueRender,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    // The deadline covers the WHOLE attempt, the row's load included, not just
    // the render. Starting it after the load would leave that query unbounded,
    // and a database that never answers would pin this loop exactly as a wedged
    // render would -- the failure this deadline exists to rule out. The cost is
    // that database latency is charged against the budget; at a 30s default
    // that is a load already worth failing.
    const controller = new AbortController();
    // Held, not read back off the signal: see `RenderAbortedError`.
    let deadlineError: RenderTimeoutError | null = null;
    const deadline = setTimeout(() => {
      deadlineError = new RenderTimeoutError(policy.timeoutMs);
      controller.abort(deadlineError);
    }, policy.timeoutMs);

    try {
      const invoice = await repository.loadForRender(due.invoiceId);
      if (!invoice) {
        return {
          ok: false,
          error: `invoice ${due.invoiceId} no longer exists`,
        };
      }

      // The race is what unblocks the RUNNER; the abort above is what frees the
      // render itself. Both are needed: an injected `render` that ignores the
      // signal would otherwise pin this loop forever.
      const bytes = await Promise.race([
        render(toRenderInput(invoice), controller.signal),
        abortAsRejection(controller.signal),
      ]);

      await repository.saveArtifact(
        due.invoiceId,
        REPRESENTATION_PDF_ARTIFACT,
        bytes,
      );
      return { ok: true };
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { ok: true };
      }
      return {
        ok: false,
        error: describeError(renderFailure(error, deadlineError)),
      };
    } finally {
      clearTimeout(deadline);
      // However this attempt ended, nothing it started may outlive it.
      controller.abort(new RenderTimeoutError(policy.timeoutMs));
    }
  }

  return async function runRenders(): Promise<RenderRunResult> {
    const claimedAt = now();
    const due = await store.claimDue(
      policy.batchSize,
      claimedAt,
      policy.leaseMs,
    );
    const result: RenderRunResult = {
      claimed: due.length,
      rendered: 0,
      failed: 0,
    };

    for (const row of due) {
      const attempts = row.attempts + 1;
      const outcome = await attempt(row);

      try {
        if (outcome.ok) {
          await store.markRendered(row.id);
          result.rendered += 1;
          continue;
        }
        if (attempts >= policy.maxAttempts) {
          // Giving up is signalled by having no next attempt to schedule, and
          // it is LOUD in three places: the row goes `failed` with its last
          // error, this line names the document in the operator's log, and the
          // invoice's own event log gains a `representation_failed` the owner
          // can read. A silent three-artifact invoice is the one outcome this
          // task forbids.
          await store.markFailed(row.id, outcome.error, null, attempts);
          // After the outbox write, not before: the row's `failed` status is
          // the fact, and an event announcing an abandonment that then got
          // retried would be worse than an event that arrives a moment late.
          await repository.recordExhaustion(row.invoiceId, attempts);
          onError("Representation render abandoned after its last attempt", {
            renderId: row.id,
            invoiceId: row.invoiceId,
            attempts,
            error: outcome.error,
          });
          result.failed += 1;
          continue;
        }
        await store.markFailed(
          row.id,
          outcome.error,
          new Date(
            now().getTime() + computeRenderBackoffMs(attempts, policy, random),
          ),
          attempts,
        );
      } catch (error) {
        // Losing the bookkeeping write leaves the row `pending` and leased, so
        // the next run past the lease re-attempts it: at-least-once, never
        // fewer. One bad row must not abort the rest of the batch.
        onError("Unable to record a representation render attempt", {
          renderId: row.id,
          invoiceId: row.invoiceId,
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
      }
    }

    return result;
  };
}

/**
 * A promise that only ever rejects, and only once `signal` has aborted.
 *
 * The already-aborted case is handled explicitly: `addEventListener("abort")`
 * on a signal that has ALREADY aborted never fires, so registering blindly
 * would produce a promise that never settles — and this one is half of the
 * race that keeps the batch loop moving.
 */
function abortAsRejection(signal: AbortSignal): Promise<never> {
  if (signal.aborted) return Promise.reject(abortFailure(signal));
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      "abort",
      () => {
        reject(abortFailure(signal));
      },
      { once: true },
    );
  });
}

/**
 * The cause worth recording. A real error that reached us is the best answer
 * and is kept verbatim, stack and all — a genuine render failure must never be
 * flattened into a generic timeout. `RenderAbortedError` is the exception: it
 * carries no information by construction, and the deadline the runner set is
 * strictly more informative than "it was aborted".
 */
function renderFailure(
  error: unknown,
  deadline: RenderTimeoutError | null,
): unknown {
  if (error instanceof RenderAbortedError) return deadline ?? error;
  if (error instanceof Error) return error;
  return deadline ?? error;
}
