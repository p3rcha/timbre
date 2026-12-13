import { describe, expect, test } from "bun:test";

import fixture from "../../test/fixtures/fiscal/fe-complete.json";
import { calculateInvoice } from "../fiscal/v4.4/calculator";
import type { CalculatedInvoiceSnapshot } from "../fiscal/v4.4/calculator";
import { electronicInvoiceV44InputSchema } from "../fiscal/v4.4/invoice-schema";
import type { RepresentationInput } from "./renderer";
import {
  RenderTimeoutError,
  computeRenderBackoffMs,
  createRenderRunner,
  renderInIsolate,
  startRenderWorker,
  type RenderIsolate,
  type RenderPolicy,
  type StartRenderIsolate,
} from "./runner";
import type {
  DueRender,
  RenderRepository,
  RenderStore,
  RenderableInvoice,
} from "./store";

/**
 * The runner's own behaviour, with no database in the way: the deadline, what
 * it frees, and how one bad row is recorded. The three fiscal-state guarantees
 * live next door in `runner.integration.test.ts`, where a real invoice can be
 * asked whether it moved.
 *
 * The fixture is an `ElectronicInvoiceV44Input` -- the shape frozen into
 * `electronic_invoices.input_snapshot`. Its calculation comes from the real
 * calculator rather than being hand-written, exactly as `renderer.test.ts` does
 * it, so the isolate below draws a document the pipeline would really produce.
 */
const DOCUMENT = electronicInvoiceV44InputSchema.parse(fixture);
const SNAPSHOT: CalculatedInvoiceSnapshot = {
  ...calculateInvoice(DOCUMENT),
  provenance: [],
};

const RENDER_INPUT: RepresentationInput = {
  documentType: "FE",
  document: DOCUMENT,
  snapshot: SNAPSHOT,
  clave: DOCUMENT.clave,
  numeroConsecutivo: DOCUMENT.numeroConsecutivo,
  branding: null,
};

/** Zero jitter, so every backoff assertion below is a value and not a window. */
const policy: RenderPolicy = {
  maxAttempts: 5,
  backoffMs: 1,
  maxBackoffMs: 10,
  jitterRatio: 0,
  timeoutMs: 1_000,
  batchSize: 10,
  leaseMs: 60_000,
};

// ---------------------------------------------------------------------------
// The deadline, and what it actually frees
// ---------------------------------------------------------------------------

describe("the render deadline", () => {
  test("aborting kills the isolate rather than merely stopping the wait", async () => {
    let killed = 0;
    const controller = new AbortController();
    const never: StartRenderIsolate = () => ({
      // A render that will never settle on its own -- the case react-pdf
      // actually produces for an undecodable image.
      result: new Promise<Uint8Array>(() => {}),
      async kill(): Promise<void> {
        killed += 1;
      },
    });

    void renderInIsolate(RENDER_INPUT, controller.signal, never);
    controller.abort(new RenderTimeoutError(1));
    // The abort listener runs as a microtask; one turn is enough.
    await Promise.resolve();

    expect(killed).toBeGreaterThan(0);
  });

  /**
   * The regression the process isolate introduced, on the path the COMMON case
   * takes.
   *
   * `FileSink.write`/`end` return a promise rather than a number once the
   * bytes outgrow the OS pipe buffer, and a request carrying a logo always
   * does. That flush is still in the air when this branch kills the child, so
   * the read end closes under it and it rejects with `EOF ... syscall:
   * "write"` -- with nobody awaiting it. Under Bun that is fatal to the
   * PROCESS: measured on 1.3.14, the parent's exit code became 1 while the
   * script itself ran to completion. In the worker that is the invoice
   * pipeline and the webhook outbox dying because a render was abandoned.
   *
   * A logo big enough to need a flush is the whole point of the fixture; at
   * `branding: null` the request fits the buffer, the write is synchronous,
   * and there is no promise to leave unclaimed.
   */
  test("an aborted render with a logo leaves no unclaimed stdin rejection", async () => {
    const unhandled: unknown[] = [];
    const capture = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", capture);

    const controller = new AbortController();
    controller.abort(new RenderTimeoutError(1));

    try {
      await expect(
        renderInIsolate(
          {
            ...RENDER_INPUT,
            branding: {
              issuerProfileId: "00000000-0000-0000-0000-000000000001",
              // Comfortably past the 64 KB pipe buffer, and under the 512 KB
              // a real logo is bounded at.
              logo: new Uint8Array(400 * 1024).fill(0x41),
              logoContentType: "image/png",
              logoSha256: "not-checked-here",
              accentColor: "#1B4D3E",
              contactPhone: null,
              contactEmail: null,
              contactWebsite: null,
              headerStyle: null,
              logoPosition: null,
              footerNote: null,
              paymentInstructions: null,
              showLineCodes: false,
              qrEnabled: false,
              updatedAt: new Date(),
            },
          },
          controller.signal,
        ),
      ).rejects.toBeInstanceOf(RenderTimeoutError);
      // Long enough for the killed child's exit and the failed flush to land.
      await Bun.sleep(500);
    } finally {
      process.off("unhandledRejection", capture);
    }

    expect(unhandled).toEqual([]);
  }, 30_000);

  /**
   * The proof that the kill is real and not bookkeeping. This message can only
   * come from the child's exit -- the process is gone, not merely un-awaited,
   * and with it every byte react-pdf allocated while drawing. A
   * `Promise.race` around an in-process `renderToBuffer` could never produce
   * it, because there would be nothing to exit; the render would still be
   * running with the document it never delivered. The test below shows the
   * same input renders when it is NOT aborted, so the abort is what ended this
   * one.
   */
  test("aborting a real render kills the render process", async () => {
    const controller = new AbortController();
    const rendering = renderInIsolate(RENDER_INPUT, controller.signal);
    controller.abort(new RenderTimeoutError(1));

    let failure: unknown;
    try {
      await rendering;
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("exited with code");
  });

  /**
   * The isolate replaced an in-process render, and an in-process render left a
   * stack. If the process boundary ate it,
   * `representation_renders.last_error` -- the only record of why a document
   * never got its PDF -- would be strictly less useful than before. A
   * calculated line with no matching `LineaDetalle` makes the real renderer
   * throw inside the child, and the frames have to come back down the pipe.
   *
   * The assertion is on a `render-worker` frame specifically: that frame exists
   * only in the isolate, so a stack containing it cannot have been manufactured
   * in this process.
   */
  test("a failure inside the isolate brings its stack back across", async () => {
    const isolate = startRenderWorker({
      ...RENDER_INPUT,
      snapshot: {
        ...SNAPSHOT,
        lines: [...SNAPSHOT.lines, { ...SNAPSHOT.lines[0]!, numeroLinea: 9999 }],
      },
    });
    let failure: unknown;
    try {
      await isolate.result;
    } catch (error) {
      failure = error;
    } finally {
      await isolate.kill();
    }

    expect(failure).toBeInstanceOf(Error);
    const stack = (failure as Error).stack ?? "";
    // More than one line means frames, not a flattened `name: message`.
    expect(stack.split("\n").length).toBeGreaterThan(1);
    expect(stack).toContain("render-worker");
    expect(stack).toContain("renderRepresentation");
  }, 30_000);

  test("an un-aborted isolate returns a real PDF", async () => {
    const isolate: RenderIsolate = startRenderWorker(RENDER_INPUT);
    try {
      const bytes = await isolate.result;
      expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    } finally {
      await isolate.kill();
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// The runner, against fakes: what the deadline does to a batch
// ---------------------------------------------------------------------------

interface RecordedFailure {
  id: string;
  error: string;
  nextAttemptAt: Date | null;
  attempts: number;
}

/** A one-row outbox, so the runner's own behaviour can be read off directly. */
function fakeStore(due: DueRender[]): {
  store: RenderStore;
  rendered: string[];
  failures: RecordedFailure[];
} {
  const rendered: string[] = [];
  const failures: RecordedFailure[] = [];
  return {
    rendered,
    failures,
    store: {
      async claimDue(): Promise<DueRender[]> {
        return due;
      },
      async markRendered(id): Promise<void> {
        rendered.push(id);
      },
      async markFailed(id, error, nextAttemptAt, attempts): Promise<void> {
        failures.push({ id, error, nextAttemptAt, attempts });
      },
    },
  };
}

const FAKE_INVOICE: RenderableInvoice = {
  id: "invoice-1",
  documentType: "FE",
  clave: DOCUMENT.clave,
  numeroConsecutivo: DOCUMENT.numeroConsecutivo,
  document: DOCUMENT,
  snapshot: SNAPSHOT,
  branding: null,
};

/** Invoice ids the runner declared beyond saving, in the order it declared them. */
const exhausted: string[] = [];

function fakeRepository(saved: Uint8Array[]): RenderRepository {
  return {
    async loadForRender(): Promise<RenderableInvoice | null> {
      return FAKE_INVOICE;
    },
    async saveArtifact(_invoiceId, _artifactType, content): Promise<void> {
      saved.push(content);
    },
    async recordExhaustion(invoiceId): Promise<void> {
      exhausted.push(invoiceId);
    },
  };
}

const oneDue: DueRender[] = [
  { id: "render-1", invoiceId: "invoice-1", attempts: 0 },
];

describe("createRenderRunner", () => {
  test("a render that ignores the deadline still cannot pin the loop", async () => {
    const { store, failures } = fakeStore(oneDue);
    const runner = createRenderRunner({
      store,
      repository: fakeRepository([]),
      policy: { ...policy, timeoutMs: 25 },
      // Deliberately signal-deaf: this is the runner's own guarantee, not the
      // isolate's. Without the race, this run would never return.
      render: () => new Promise<Uint8Array>(() => {}),
    });

    const result = await runner();

    expect(result).toEqual({ claimed: 1, rendered: 0, failed: 0 });
    expect(failures).toHaveLength(1);
    expect(failures[0]!.error).toContain("RenderTimeoutError");
    expect(failures[0]!.attempts).toBe(1);
    // Still retryable, so still `pending`.
    expect(failures[0]!.nextAttemptAt).not.toBeNull();
  });

  test("the deadline reaches the render as an abort", async () => {
    let aborted: unknown;
    const { store } = fakeStore(oneDue);
    const runner = createRenderRunner({
      store,
      repository: fakeRepository([]),
      policy: { ...policy, timeoutMs: 25 },
      render: (_input, signal) =>
        new Promise<Uint8Array>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted = signal.reason;
            reject(signal.reason);
          });
        }),
    });

    await runner();

    expect(aborted).toBeInstanceOf(RenderTimeoutError);
  });

  test("a unique violation on the artifact insert is success", async () => {
    const { store, rendered, failures } = fakeStore(oneDue);
    const repository: RenderRepository = {
      ...fakeRepository([]),
      async saveArtifact(): Promise<void> {
        // What Postgres raises when another worker won the race for
        // `(invoice_id, artifact_type)`. The PDF exists; that is the outcome.
        throw Object.assign(new Error("duplicate key value"), {
          code: "23505",
        });
      },
    };
    const runner = createRenderRunner({
      store,
      repository,
      policy,
      render: async () => new Uint8Array([1, 2, 3]),
    });

    const result = await runner();

    expect(result).toEqual({ claimed: 1, rendered: 1, failed: 0 });
    expect(rendered).toEqual(["render-1"]);
    expect(failures).toHaveLength(0);
  });

  /**
   * The regression that matters most in this file. When the row's LOAD outlives
   * the deadline, `render` is entered with an already-aborted signal:
   * `renderInIsolate` spawns the child, sees the abort, kills it and throws --
   * and the isolate's own promise, which is about to reject on that child's
   * exit, is left with nobody awaiting it. Under Bun an unhandled rejection
   * is fatal to the PROCESS, so this would have killed the invoice pipeline and
   * the webhook outbox alongside the renderer: a render failure moving fiscal
   * processing, which is the one thing this task forbids.
   *
   * Deliberately uses the DEFAULT render -- a real child process -- because an
   * injected `render` cannot reproduce it.
   */
  test("a load that outlives the deadline does not take the process down", async () => {
    const unhandled: unknown[] = [];
    const capture = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", capture);

    const { store, failures } = fakeStore(oneDue);
    const runner = createRenderRunner({
      store,
      repository: {
        ...fakeRepository([]),
        async loadForRender(): Promise<RenderableInvoice | null> {
          await Bun.sleep(120);
          return FAKE_INVOICE;
        },
      },
      policy: { ...policy, timeoutMs: 20 },
      onError: () => {},
    });

    try {
      await runner();
      // Long enough for the killed child's exit to land and for any
      // unclaimed rejection to surface.
      await Bun.sleep(500);
    } finally {
      process.off("unhandledRejection", capture);
    }

    expect(unhandled).toEqual([]);
    // And the attempt was still recorded, so the row is not silently lost.
    expect(failures).toHaveLength(1);
    expect(failures[0]!.error).toContain("RenderTimeoutError");
  }, 30_000);

  test("one poisonous row does not abort the rest of the batch", async () => {
    const { store, rendered } = fakeStore([
      { id: "render-1", invoiceId: "invoice-1", attempts: 0 },
      { id: "render-2", invoiceId: "invoice-1", attempts: 0 },
    ]);
    let calls = 0;
    const runner = createRenderRunner({
      store,
      repository: fakeRepository([]),
      policy,
      render: async () => {
        calls += 1;
        if (calls === 1) throw new Error("boom");
        return new Uint8Array([1]);
      },
      onError: () => {},
    });

    const result = await runner();

    expect(result.claimed).toBe(2);
    expect(rendered).toEqual(["render-2"]);
  });

  /**
   * Exhaustion has to be visible on the DOCUMENT, not only in an aggregate.
   * `GET /core/v1/ops/summary` reports how many renders were abandoned;
   * the account that owns the invoice reads its event log, and without this
   * append there is nothing there to read -- an accepted invoice that will
   * never have a fourth artifact and no record saying so.
   */
  test("the last attempt appends representation_failed to the invoice", async () => {
    exhausted.length = 0;
    const { store, failures } = fakeStore([
      { id: "render-1", invoiceId: "invoice-1", attempts: 4 },
    ]);
    const runner = createRenderRunner({
      store,
      repository: fakeRepository([]),
      // maxAttempts is 5 and the row has already spent 4.
      policy,
      render: async () => {
        throw new Error("boom");
      },
      onError: () => {},
    });

    const result = await runner();

    expect(result.failed).toBe(1);
    expect(failures[0]!.nextAttemptAt).toBeNull();
    expect(exhausted).toEqual(["invoice-1"]);
  });

  test("an attempt with budget left appends nothing to the invoice", async () => {
    exhausted.length = 0;
    const { store } = fakeStore(oneDue);
    const runner = createRenderRunner({
      store,
      repository: fakeRepository([]),
      policy,
      render: async () => {
        throw new Error("boom");
      },
      onError: () => {},
    });

    await runner();

    expect(exhausted).toEqual([]);
  });
});

describe("computeRenderBackoffMs", () => {
  test("doubles per attempt and stops at the cap", () => {
    const settings = { backoffMs: 1_000, maxBackoffMs: 4_000, jitterRatio: 0 };
    expect(computeRenderBackoffMs(1, settings, () => 0)).toBe(1_000);
    expect(computeRenderBackoffMs(2, settings, () => 0)).toBe(2_000);
    expect(computeRenderBackoffMs(3, settings, () => 0)).toBe(4_000);
    expect(computeRenderBackoffMs(9, settings, () => 0)).toBe(4_000);
  });

  test("jitter only ever shortens the nominal delay", () => {
    const settings = {
      backoffMs: 1_000,
      maxBackoffMs: 60_000,
      jitterRatio: 0.25,
    };
    expect(computeRenderBackoffMs(1, settings, () => 0)).toBe(750);
    expect(computeRenderBackoffMs(1, settings, () => 1)).toBe(1_000);
  });
});
