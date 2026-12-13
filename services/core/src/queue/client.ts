import { Queue } from "bullmq";
import IORedis from "ioredis";

export type RedisConnectionRole = "gateway" | "worker";

export function redisConnectionOptions(role: RedisConnectionRole) {
  return {
    maxRetriesPerRequest: role === "worker" ? null : 1,
  };
}

export function createRedisConnection(
  redisUrl: string,
  role: RedisConnectionRole,
) {
  return new IORedis(redisUrl, redisConnectionOptions(role));
}

export interface InvoiceJobData {
  invoiceId: string;
}

/**
 * The invoice-processing queue the invoice service hands finalized invoices off to.
 * `ensureJob(id)` is idempotent by `jobId`, keyed by invoice id; the fiscal state
 * machine in `invoices/processor.ts` consumes `process-invoice` jobs from it.
 */
export function createInvoiceQueue(
  name: string,
  connection: IORedis,
  maxAttempts: number,
  backoffMs: number,
) {
  const queue = new Queue<InvoiceJobData>(name, {
    connection,
    defaultJobOptions: {
      attempts: maxAttempts,
      backoff: { type: "exponential", delay: backoffMs },
      removeOnComplete: 1_000,
      removeOnFail: false,
    },
  });

  return {
    queue,
    ensureJob: async (invoiceId: string) => {
      await queue.add("process-invoice", { invoiceId }, { jobId: invoiceId });
    },
    /**
     * Schedule the state machine's own follow-up work (a backoff retry, or the
     * next Hacienda poll) as a delayed job, so a worker never blocks holding a
     * job open while it waits.
     *
     * The job id is `{invoiceId}-{token}` where `token` is a deterministic
     * step discriminator (`retry-2`, `poll-7`): it must differ from the
     * currently-running job's id (BullMQ refuses to re-add an id that is still
     * present), while staying stable enough that two workers scheduling the
     * SAME step collapse onto one job instead of double-polling.
     *
     * A hyphen, never a colon. BullMQ throws "Custom Id cannot contain :" for
     * any custom id with a colon that does not split into exactly three parts
     * (a compatibility rule for its own repeatable jobs), and `{uuid}:{token}`
     * splits into two. It used to be written that way, so every follow-up
     * threw, and the only thing that ever polled Hacienda again was BullMQ
     * retrying the failed job, until its budget ran out and the invoice was
     * stranded. `rescue.queue.integration.test.ts` pins
     * the format against a real queue.
     */
    scheduleFollowUp: async (
      invoiceId: string,
      delayMs: number,
      token: string,
    ) => {
      await queue.add(
        "process-invoice",
        { invoiceId },
        { jobId: `${invoiceId}-${token}`, delay: delayMs },
      );
    },
  };
}
