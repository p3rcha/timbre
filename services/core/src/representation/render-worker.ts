/**
 * One render, in a process of its own, which is then thrown away.
 *
 * Two properties are wanted here and only a process delivers both.
 *
 * **It can be killed.** An undecodable logo makes react-pdf's
 * `renderToBuffer` either resolve with the image silently missing or never
 * settle at all -- measured, not feared, and the structural PNG/JPEG walk in
 * `branding.ts` does not rule it out because it checks structure, not
 * decodability. In-process there is no way to take that back: `Promise.race`
 * frees the *runner* while the abandoned render keeps its memory and its
 * pending handle for the life of the process. `runner.ts` kills this one when
 * `RENDER_TIMEOUT_MS` passes.
 *
 * **Killing it returns the memory.** This started life as a worker thread,
 * and that half did not hold. Measured on bun 1.3.14: `@react-pdf/renderer`
 * grows native (off-heap) memory on every render, and `Worker.terminate()`
 * does not give the thread's arena back to the OS -- 500 sequential renders
 * grew RSS from 577 MB to 1625 MB, perfectly linearly, through a forced
 * `Bun.gc(true)` every hundred iterations, with the JS heap flat at 5-10 MB.
 * At ~1.9 MB a render a 1 GB worker is OOM-killed after ~350 renders, taking
 * the BullMQ invoice worker and the webhook delivery loop with it -- a render
 * failure moving fiscal processing, by a slower road than the unhandled
 * rejection `runner.ts` goes to such trouble to prevent. A process exit is
 * the one teardown the OS honours completely, so the leak is bounded by one
 * render rather than by the worker's lifetime.
 *
 * ## The protocol
 *
 * stdin carries the request (`render-ipc.ts` says why it is not just
 * `JSON.stringify`). stdout carries the answer and nothing else: the PDF
 * bytes and exit 0, or a JSON `WireFailure` and exit 1. The STACK travels as
 * its own field because an `Error` does not survive a byte pipe intact and
 * because `representation_renders.last_error` is the only record a reader
 * ever gets of why a document never got its PDF.
 */
import { decodeRenderRequest, type WireFailure } from "./render-ipc";

// stdout is the result channel, so nothing else may write to it. `console.warn`
// and `console.error` already go to stderr; these three do not, and react-pdf
// is a library we do not control.
console.log = console.error;
console.info = console.error;
console.debug = console.error;

// Dynamic, so the redirection above is in place before @react-pdf/renderer is
// evaluated -- a static import would be hoisted above it.
const { renderRepresentation } = await import("./renderer");

function readStdin(): Promise<string> {
  return Bun.stdin.text();
}

try {
  const bytes = await renderRepresentation(
    decodeRenderRequest(await readStdin()),
  );
  await Bun.write(Bun.stdout, bytes);
  process.exit(0);
} catch (error) {
  await Bun.write(
    Bun.stdout,
    JSON.stringify({
      error:
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error),
      stack: error instanceof Error ? (error.stack ?? null) : null,
    } satisfies WireFailure),
  );
  process.exit(1);
}
