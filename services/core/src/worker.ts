import { Worker } from "bullmq";
import { detectCabysDrift } from "./cabys/drift-detector";
import { CatalogUnavailableError, createCabysStore } from "./cabys/store";
import { loadRuntimeConfig, type AppConfig } from "./config";
import { createErrorReporter } from "./lib/error-reporter";
import { createKeyProvider } from "./lib/key-provider";
import { createDatabase } from "./db/client";
import { createIssuersStore } from "./db/issuers-store";
import { XadesSignatureProvider } from "./fiscal/signature/xades-provider";
import {
  validateUnsignedDocumentXml,
} from "./fiscal/v4.4/xml-validator";
import { createHaciendaAuthClient } from "./hacienda/auth-client";
import {
  resolveHaciendaAuthEndpoints,
  resolveHaciendaReceptionEndpoints,
} from "./hacienda/config";
import {
  CabysHttpResponseError,
  createHaciendaCabysHttpClient,
} from "./hacienda/cabys-client";
import { createHaciendaReceptionClient } from "./hacienda/reception-client";
import {
  createInvoiceProcessor,
  type InvoiceJob,
  type InvoiceProcessorPolicy,
} from "./invoices/processor";
import { createInvoiceProcessorRepository } from "./invoices/repository";
import {
  createStrandedInvoiceRescuer,
  createStrandedInvoiceStore,
} from "./invoices/rescue";
import {
  createInvoiceQueue,
  createRedisConnection,
  type InvoiceJobData,
} from "./queue/client";
import {
  createRenderRunner,
  type RenderPolicy,
} from "./representation/runner";
import {
  createRenderRepository,
  createRenderStore,
} from "./representation/store";
import {
  createWebhookDeliveryRunner,
  type WebhookDeliveryPolicy,
} from "./webhooks/delivery";
import { createWebhookDeliveryStore } from "./webhooks/store";

/**
 * Map validated server configuration onto the fiscal state machine's policy.
 * Pure, so the mapping itself is unit-testable without booting a worker.
 */
/**
 * Map validated configuration onto the webhook delivery policy. Pure,
 * for the same reason as `invoiceProcessorPolicy`.
 */
export function webhookDeliveryPolicy(
  config: AppConfig,
): WebhookDeliveryPolicy {
  return {
    maxAttempts: config.webhookMaxAttempts,
    backoffMs: config.webhookRetryBackoffMs,
    maxBackoffMs: config.webhookRetryMaxBackoffMs,
    jitterRatio: config.webhookRetryJitterRatio,
    timeoutMs: config.webhookTimeoutMs,
    batchSize: config.webhookBatchSize,
    allowLoopbackHttp: config.webhookAllowLoopbackHttp,
  };
}

/**
 * Map validated configuration onto the representation render policy.
 * Pure, for the same reason as `invoiceProcessorPolicy`. `config.ts` has
 * already refused startup if the lease does not exceed the timeout.
 */
export function renderPolicy(config: AppConfig): RenderPolicy {
  return {
    maxAttempts: config.renderMaxAttempts,
    backoffMs: config.renderRetryBackoffMs,
    maxBackoffMs: config.renderRetryMaxBackoffMs,
    jitterRatio: config.renderRetryJitterRatio,
    timeoutMs: config.renderTimeoutMs,
    batchSize: config.renderBatchSize,
    leaseMs: config.renderLeaseMs,
  };
}

export function invoiceProcessorPolicy(
  config: AppConfig,
): InvoiceProcessorPolicy {
  return {
    maxAttempts: config.invoiceMaxAttempts,
    backoffMs: config.invoiceRetryBackoffMs,
    maxBackoffMs: config.invoiceRetryMaxBackoffMs,
    jitterRatio: config.invoiceRetryJitterRatio,
    pollIntervalMs: config.invoicePollIntervalMs,
    pollMaxAttempts: config.invoicePollMaxAttempts,
  };
}

export async function startWorker() {
  const config = loadRuntimeConfig();
  // Every failure this process logs below is also reported, with ids only.
  const errorReporter = createErrorReporter({
    dsn: config.sentryDsn,
    environment: config.sentryEnvironment,
    service: "timbre-core-worker",
  });
  const database = createDatabase(config.databaseUrl);
  const connection = createRedisConnection(config.redisUrl, "worker");

  // -------------------------------------------------------------------------
  // Fiscal invoice worker: drives the electronic-invoice state machine from
  // its own queue.
  // -------------------------------------------------------------------------
  const invoiceQueue = createInvoiceQueue(
    config.invoiceQueueName,
    connection,
    config.workerMaxAttempts,
    config.workerBackoffMs,
  );
  const invoiceProcessor = createInvoiceProcessor({
    repository: createInvoiceProcessorRepository(database.db),
    issuers: createIssuersStore(database.db),
    keyProvider: createKeyProvider(config),
    signatureProvider: new XadesSignatureProvider(),
    authClient: createHaciendaAuthClient(resolveHaciendaAuthEndpoints(config), {
      timeoutMs: config.haciendaAuthTimeoutMs,
    }),
    receptionClient: createHaciendaReceptionClient(
      resolveHaciendaReceptionEndpoints(config),
    ),
    scheduleFollowUp: invoiceQueue.scheduleFollowUp,
    policy: invoiceProcessorPolicy(config),
    // Defence in depth: re-validate the generated document against the
    // pre-signature XSD for ITS type before it is signed and submitted. The
    // inputs were already validated at finalization, so a failure here is a
    // generator bug and is treated as a permanent error rather than a retry.
    validateXml: (documentType, xml) =>
      validateUnsignedDocumentXml(documentType, xml),
  });
  const invoiceWorker = new Worker<InvoiceJobData>(
    config.invoiceQueueName,
    async (job) => invoiceProcessor(job.data satisfies InvoiceJob),
    // BullMQ defaults a Worker to concurrency 1, which serializes every
    // Hacienda submission AND poll round-trip through a single job at a
    // time — a burst of submissions then queues up behind each other's
    // polls even after Hacienda has already accepted them.
    { connection, concurrency: config.invoiceWorkerConcurrency },
  );

  invoiceWorker.on("failed", (job, error) => {
    // The state machine persists every fiscal failure it understands and
    // resolves normally, so reaching here means something unexpected broke
    // (e.g. the database). BullMQ retries the job; the compare-and-set
    // transitions make re-running it safe. BullMQ's retries are finite,
    // though: once they run out nothing here re-enqueues the invoice, and the
    // stranded-invoice sweep below is what picks it up again.
    console.error("Invoice job failed", {
      jobId: job?.id,
      invoiceId: job?.data.invoiceId,
      errorName: error.name,
    });
    errorReporter.exception(error, {
      jobId: job?.id,
      invoiceId: job?.data.invoiceId,
      attemptsMade: job?.attemptsMade,
    });
  });

  // -------------------------------------------------------------------------
  // Webhook delivery. Not a BullMQ worker: `webhook_deliveries` IS
  // the queue, and its `FOR UPDATE SKIP LOCKED` claim is the concurrency
  // control, which keeps the durable outbox and the work list one transactional
  // object. This loop just paces the claims.
  // -------------------------------------------------------------------------
  const runWebhookDeliveries = createWebhookDeliveryRunner({
    repository: createWebhookDeliveryStore(database.db, {
      keyProvider: createKeyProvider(config),
      leaseMs: config.webhookLeaseMs,
    }),
    policy: webhookDeliveryPolicy(config),
  });
  let webhookLoopRunning = true;
  const webhookLoop = (async () => {
    while (webhookLoopRunning) {
      try {
        const result = await runWebhookDeliveries();
        if (result.claimed > 0) {
          console.log("Webhook delivery batch", result);
        }
      } catch (error) {
        // A database outage must not kill the loop; the next tick retries and
        // every claimed row is still pending or leased.
        console.error("Webhook delivery run failed", {
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
        errorReporter.exception(error, { loop: "Webhook delivery run failed" });
      }
      if (!webhookLoopRunning) {
        break;
      }
      await Bun.sleep(config.webhookPollIntervalMs);
    }
  })();

  // -------------------------------------------------------------------------
  // Representation rendering. Same shape as the webhook loop above,
  // and for the same reason: `representation_renders` IS the queue. It is kept
  // separate so a slow PDF cannot delay a webhook, and vice versa. Nothing this
  // loop can reach writes invoice status -- see `representation/runner.ts`.
  // -------------------------------------------------------------------------
  const runRenders = createRenderRunner({
    store: createRenderStore(database.db),
    repository: createRenderRepository(database.db),
    policy: renderPolicy(config),
  });
  let renderLoopRunning = true;
  const renderLoop = (async () => {
    while (renderLoopRunning) {
      try {
        const result = await runRenders();
        if (result.claimed > 0) {
          console.log("Representation render batch", result);
        }
      } catch (error) {
        // A database outage must not kill the loop; the next tick retries and
        // every claimed row is still pending or leased.
        console.error("Representation render run failed", {
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
        errorReporter.exception(error, { loop: "Representation render run failed" });
      }
      if (!renderLoopRunning) {
        break;
      }
      await Bun.sleep(config.renderPollIntervalMs);
    }
  })();

  // -------------------------------------------------------------------------
  // CAByS drift detection. Reporting only: findings land in cabys_drift_events
  // and nothing is ever corrected, so a missed or failing sweep is a stale
  // signal, never a fiscal problem -- the loop therefore logs and continues.
  // The tail cursor lives in Redis keyed by catalog version: losing it merely
  // restarts coverage from the top of the tail. Disabled by configuration
  // resolves to a no-op loop so `stop` can await it unconditionally.
  // -------------------------------------------------------------------------
  const cabysStore = createCabysStore(database.db);
  const cabysClient = createHaciendaCabysHttpClient({
    baseUrl: config.haciendaCabysBaseUrl,
    timeoutMs: config.haciendaCabysTimeoutMs,
  });
  const driftCursorKey = (versionId: string) =>
    `timbre:cabys-drift-cursor:${versionId}`;

  const runCabysDriftSweep = async (): Promise<void> => {
    let versionId: string;
    try {
      versionId = (
        await cabysStore.resolveVersion(new Date().toISOString().slice(0, 10))
      ).id;
    } catch (error) {
      if (error instanceof CatalogUnavailableError) return;
      throw error;
    }

    const stored = await connection.get(driftCursorKey(versionId));
    const report = await detectCabysDrift(database.db, cabysClient, {
      versionId,
      limit: config.cabysDriftBatchSize,
      ...(stored ? { tailAfter: stored } : {}),
    });

    if (report.nextTailAfter === null) {
      await connection.del(driftCursorKey(versionId));
    } else {
      await connection.set(driftCursorKey(versionId), report.nextTailAfter);
    }

    console.log("CAByS drift sweep", {
      versionId,
      checked: report.checked,
      drifted: report.drifted,
      tailCursor: report.nextTailAfter,
    });
  };

  let driftLoopRunning = true;
  const driftLoop = config.cabysDriftEnabled
    ? (async () => {
        while (driftLoopRunning) {
          try {
            await runCabysDriftSweep();
          } catch (error) {
            // A response failure names the code, the status and who answered
            // (Hacienda or its edge), so the report says which one it was.
            const lookup =
              error instanceof CabysHttpResponseError
                ? {
                    cabysCode: error.cabysCode,
                    status: error.status,
                    servedBy: error.servedBy,
                  }
                : {};
            console.error("CAByS drift sweep failed", {
              errorName: error instanceof Error ? error.name : "UnknownError",
              ...lookup,
            });
            errorReporter.exception(error, {
              loop: "CAByS drift sweep failed",
              ...lookup,
            });
          }
          if (!driftLoopRunning) {
            break;
          }
          await Bun.sleep(config.cabysDriftIntervalMs);
        }
      })()
    : Promise.resolve();

  // -------------------------------------------------------------------------
  // Stranded-invoice sweep. Hands an invoice that has
  // sat idle past `INVOICE_RESCUE_IDLE_MS` back to the processor. It writes no
  // status and decides nothing fiscal (see `invoices/rescue.ts`), so a failed
  // sweep is only a delayed rescue: the loop logs and continues.
  // -------------------------------------------------------------------------
  const rescueStranded = createStrandedInvoiceRescuer({
    store: createStrandedInvoiceStore(database.db),
    scheduleFollowUp: invoiceQueue.scheduleFollowUp,
    idleMs: config.invoiceRescueIdleMs,
    batchSize: config.invoiceRescueBatchSize,
  });
  let rescueLoopRunning = true;
  const rescueLoop = (async () => {
    while (rescueLoopRunning) {
      try {
        const result = await rescueStranded();
        if (result.rescued.length > 0) {
          // Named, not just counted: each one is an invoice that was stranded,
          // which is worth an operator's look even though it is now moving.
          console.warn("Rescued stranded invoices", {
            invoiceIds: result.rescued,
          });
          errorReporter.message(
            "Rescued stranded invoices",
            { invoiceIds: result.rescued },
            "warning",
          );
        }
      } catch (error) {
        console.error("Stranded-invoice sweep failed", {
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
        errorReporter.exception(error, { loop: "Stranded-invoice sweep failed" });
      }
      if (!rescueLoopRunning) {
        break;
      }
      await Bun.sleep(config.invoiceRescueIntervalMs);
    }
  })();

  let stopping = false;
  const stop = async () => {
    if (stopping) {
      return;
    }

    stopping = true;
    webhookLoopRunning = false;
    renderLoopRunning = false;
    driftLoopRunning = false;
    rescueLoopRunning = false;
    await invoiceWorker.close();
    await invoiceQueue.queue.close();
    // Awaited before the database handle closes, so an in-flight batch can
    // finish recording its attempts.
    await Promise.all([webhookLoop, renderLoop, driftLoop, rescueLoop]);
    await connection.quit();
    await database.close();
    await errorReporter.flush();
  };

  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return {
    invoiceWorker,
    webhookLoop,
    renderLoop,
    driftLoop,
    rescueLoop,
    stop,
  };
}

if (import.meta.main) {
  await startWorker();
}
