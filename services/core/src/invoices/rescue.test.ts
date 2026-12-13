import { expect, test } from "bun:test";
import {
  createStrandedInvoiceRescuer,
  type StrandedInvoice,
  type StrandedInvoiceStore,
} from "./rescue";

const IDLE_MS = 30 * 60 * 1000;

function fakeStore(invoices: StrandedInvoice[]) {
  const calls: { cutoff: Date; limit: number }[] = [];
  const store: StrandedInvoiceStore = {
    async findStranded(cutoff, limit) {
      calls.push({ cutoff, limit });
      return invoices;
    },
  };
  return { store, calls };
}

function rescuerAt(at: Date, invoices: StrandedInvoice[]) {
  const { store, calls } = fakeStore(invoices);
  const tokens: string[] = [];
  const rescue = createStrandedInvoiceRescuer({
    store,
    scheduleFollowUp: async (_invoiceId, _delayMs, token) => {
      tokens.push(token);
    },
    idleMs: IDLE_MS,
    batchSize: 25,
    now: () => at,
  });
  return { rescue, calls, tokens };
}

const STUCK: StrandedInvoice = {
  id: "11111111-0000-4000-8000-000000000001",
  status: "processing",
  attempts: 5,
  pollAttempts: 1,
};

test("asks for invoices idle for longer than the threshold, bounded by the batch size", async () => {
  const at = new Date("2026-09-30T12:00:00Z");
  const { rescue, calls } = rescuerAt(at, []);

  await rescue();

  expect(calls).toEqual([
    { cutoff: new Date(at.getTime() - IDLE_MS), limit: 25 },
  ]);
});

test("the same idle window reuses one job id, the next window gets a new one", async () => {
  // Within one window, two sweeps collapse onto a single BullMQ job id; in the
  // next window the id changes, so a kept failed job can never swallow it.
  const start = new Date(Math.floor(Date.now() / IDLE_MS) * IDLE_MS);
  const first = rescuerAt(new Date(start.getTime() + 1_000), [STUCK]);
  const sameWindow = rescuerAt(new Date(start.getTime() + 60_000), [STUCK]);
  const nextWindow = rescuerAt(new Date(start.getTime() + IDLE_MS), [STUCK]);

  await first.rescue();
  await sameWindow.rescue();
  await nextWindow.rescue();

  expect(first.tokens).toEqual(sameWindow.tokens);
  expect(nextWindow.tokens[0]).not.toBe(first.tokens[0]);
  expect(first.tokens[0]).toStartWith("rescue-5-1-");
});

test("reports every invoice it handed back", async () => {
  const other = { ...STUCK, id: "11111111-0000-4000-8000-000000000002" };
  const { rescue, tokens } = rescuerAt(new Date(), [STUCK, other]);

  const result = await rescue();

  expect(result.rescued).toEqual([STUCK.id, other.id]);
  expect(tokens).toHaveLength(2);
});
