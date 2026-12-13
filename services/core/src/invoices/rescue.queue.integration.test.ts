import { afterAll, describe, expect, test } from "bun:test";
import { Worker, type Job } from "bullmq";
import { createInvoiceQueue, createRedisConnection, type InvoiceJobData } from "../queue/client";

/**
 * The BullMQ half of the stranded-invoice rescue, against a real Redis.
 *
 * What stranded the observed invoice is queue behaviour, not SQL: a job whose
 * retry budget is exhausted lands in the failed set, which is kept
 * (`removeOnFail: false`), and BullMQ silently ignores an `add` whose id is
 * still present. So re-adding the invoice under its own id does nothing, and
 * only a job under a fresh id runs. This pins both halves of that, which is
 * the reason `rescue.ts` puts a window number in every rescue job id.
 *
 * Gated behind RUN_DATABASE_INTEGRATION_TESTS, the flag under which CI also
 * starts Redis.
 */

const describeQueue =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true"
    ? describe
    : describe.skip;

describeQueue("stranded invoice queue behaviour (requires Redis)", () => {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    throw new Error("REDIS_URL is required for queue integration tests");
  }
  const connection = createRedisConnection(redisUrl, "worker");
  const queueName = `rescue-it-${crypto.randomUUID()}`;
  const invoiceQueue = createInvoiceQueue(queueName, connection, 2, 1);
  const invoiceId = crypto.randomUUID();

  let healed = false;
  const settled: { job: Job<InvoiceJobData>; ok: boolean }[] = [];
  const worker = new Worker<InvoiceJobData>(
    queueName,
    async () => {
      if (!healed) throw new Error("simulated database outage");
    },
    { connection },
  );
  worker.on("completed", (job) => settled.push({ job, ok: true }));
  worker.on("failed", (job) => {
    if (job) settled.push({ job, ok: false });
  });

  async function waitFor(predicate: () => boolean, label: string) {
    const deadline = Date.now() + 10_000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await Bun.sleep(20);
    }
  }

  afterAll(async () => {
    await worker.close();
    await invoiceQueue.queue.obliterate({ force: true });
    await invoiceQueue.queue.close();
    await connection.quit();
  });

  test("an exhausted job strands the invoice; only a fresh job id brings it back", async () => {
    await invoiceQueue.ensureJob(invoiceId);
    await waitFor(
      () => settled.filter((entry) => !entry.ok).length === 2,
      "the retry budget to run out",
    );
    const failed = await invoiceQueue.queue.getJob(invoiceId);
    expect(await failed?.getState()).toBe("failed");

    // Re-adding under the invoice's own id is swallowed: the failed job still
    // holds the id, so nothing new is queued and nothing runs.
    healed = true;
    await invoiceQueue.ensureJob(invoiceId);
    await Bun.sleep(300);
    expect(settled.some((entry) => entry.ok)).toBe(false);

    // A rescue under a fresh id runs, and the invoice moves again.
    await invoiceQueue.scheduleFollowUp(invoiceId, 0, "rescue-5-1-1");
    await waitFor(() => settled.some((entry) => entry.ok), "the rescue job");
    const rescued = settled.find((entry) => entry.ok);
    expect(rescued?.job.id).toBe(`${invoiceId}-rescue-5-1-1`);
    expect(rescued?.job.data.invoiceId).toBe(invoiceId);
  });

  test("the state machine's own follow-ups are accepted by BullMQ", async () => {
    // Every Hacienda poll and every backoff retry is a `scheduleFollowUp`.
    // BullMQ refuses a custom id containing ':' unless it splits into exactly
    // three parts, so `{invoiceId}:{token}` was refused on every call, and the
    // only thing that ever polled again was BullMQ retrying the failed job.
    const other = crypto.randomUUID();
    for (const token of ["poll-0-1", "retry-2"]) {
      await invoiceQueue.scheduleFollowUp(other, 60_000, token);
      const job = await invoiceQueue.queue.getJob(`${other}-${token}`);
      expect(await job?.getState()).toBe("delayed");
    }
  });
});
