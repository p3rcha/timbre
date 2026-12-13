import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { createKeyProvider } from "./lib/key-provider";
import { createOpsRoutes } from "./routes/ops";
import { createUsageRoutes } from "./routes/usage";
import { createOpsStore } from "./ops/store";
import type { MiddlewareHandler } from "hono";
import { createCabysStore } from "./cabys/store";
import { loadRuntimeConfig } from "./config";
import { createErrorReporter, type ErrorReporter } from "./lib/error-reporter";
import { createDataStore, createDatabase } from "./db/client";
import { createIssuersStore } from "./db/issuers-store";
import { XadesSignatureProvider } from "./fiscal/signature/xades-provider";
import { validateReceiver } from "./fiscal/v4.4/receiver";
import { createHaciendaAuthClient } from "./hacienda/auth-client";
import { resolveHaciendaAuthEndpoints } from "./hacienda/config";
import {
  createHaciendaRegistryHttpClient,
  createRegistryClient,
} from "./hacienda/registry-client";
import { createHaciendaExonerationClient } from "./hacienda/exoneration-client";
import { createInvoiceRepository } from "./invoices/repository";
import { createQuoteService } from "./invoices/quote-service";
import { createInvoiceService } from "./invoices/service";
import { createIssuerService } from "./issuers/service";
import { createWebhookAdminStore } from "./webhooks/store";
import { createWebhookService } from "./webhooks/service";
import {
  createAuthMiddleware,
  type AuthEnvironment,
} from "./middleware/auth";
import { createApiKeyUsageRecorder } from "./middleware/api-key-usage";

/**
 * How stale a key's `last_used_at` may be. Five minutes answers "is anything
 * still using this key?" while keeping the auth path at one write per key per
 * interval -- see `middleware/api-key-usage.ts`.
 */
const API_KEY_USAGE_INTERVAL_MS = 5 * 60_000;
import { registerApiDocumentation } from "./openapi";
import {
  createInvoiceQueue,
  createRedisConnection,
} from "./queue/client";
import { createCatalogRoutes } from "./routes/catalogs";
import { createInvoiceRoutes } from "./routes/invoices";
import { createIssuerRoutes } from "./routes/issuers";
import { createQuoteRoutes } from "./routes/quotes";
import { createReceiverRoutes } from "./routes/receivers";
import { createWebhookRoutes } from "./routes/webhooks";
import { healthResponseSchema } from "./types";
import type { Hono } from "hono";
import { createControlPlaneAuth } from "./middleware/control-plane-auth";
import { createControlPlaneService } from "./control/service";
import { createControlStore } from "./db/control-store";
import { createControlRoutes } from "./routes/control";

const RATE_LIMIT_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return current
`;

export interface AppDependencies {
  authMiddleware: MiddlewareHandler<AuthEnvironment>;
  issuerRoutes: OpenAPIHono<AuthEnvironment> | null;
  receiverRoutes: OpenAPIHono<AuthEnvironment> | null;
  catalogRoutes: OpenAPIHono<AuthEnvironment> | null;
  invoiceRoutes: OpenAPIHono<AuthEnvironment> | null;
  quoteRoutes: OpenAPIHono<AuthEnvironment> | null;
  webhookRoutes: OpenAPIHono<AuthEnvironment> | null;
  opsRoutes: OpenAPIHono<AuthEnvironment> | null;
  usageRoutes?: OpenAPIHono<AuthEnvironment> | null;
  /**
   * Provisioning, guarded by its OWN credential. Null when
   * `TIMBRE_CONTROL_PLANE_TOKEN` is unset -- the surface is then absent, not
   * present-and-refusing, so a self-hosted deployment with nothing to
   * provision has nothing to probe.
   */
  controlRoutes: Hono | null;
  controlAuth: MiddlewareHandler | null;
  apiDocsEnabled: boolean;
  /** Unexpected request failures, beyond the log. Optional so tests need none. */
  errorReporter?: ErrorReporter;
}

export function createApp(dependencies: AppDependencies) {
  const app = new OpenAPIHono<AuthEnvironment>();

  app.openapi(
    createRoute({
      method: "get",
      path: "/health",
      tags: ["System"],
      summary: "Check gateway health",
      responses: {
        200: {
          description: "The gateway is healthy.",
          content: {
            "application/json": { schema: healthResponseSchema },
          },
        },
      },
    }),
    (context) => context.json({ status: "ok" } as const, 200),
  );
  // BEFORE the project-key middleware below, and deliberately so: that one
  // matches `/core/v1/*`, which would otherwise demand a project key for
  // the control plane. Registering these first means a control request is
  // handled and returned before it is reached. `server.test.ts` pins both
  // directions -- a project key is refused here, and the control token is
  // refused on the customer routes -- because this ordering is the kind of
  // thing a later edit could silently undo.
  if (dependencies.controlRoutes && dependencies.controlAuth) {
    app.use("/core/v1/control/*", dependencies.controlAuth);
    app.route("/core/v1/control", dependencies.controlRoutes);
  }

  app.use("/core/v1/*", dependencies.authMiddleware);
  if (dependencies.issuerRoutes) {
    app.route("/core/v1/issuers", dependencies.issuerRoutes);
  }
  if (dependencies.receiverRoutes) {
    app.route("/core/v1/receivers", dependencies.receiverRoutes);
  }
  if (dependencies.catalogRoutes) {
    app.route("/core/v1/catalogs", dependencies.catalogRoutes);
  }
  if (dependencies.invoiceRoutes) {
    app.route("/core/v1/invoices", dependencies.invoiceRoutes);
  }
  if (dependencies.quoteRoutes) {
    app.route("/core/v1/quotes", dependencies.quoteRoutes);
  }
  if (dependencies.webhookRoutes) {
    app.route("/core/v1/webhooks", dependencies.webhookRoutes);
  }
  if (dependencies.opsRoutes) {
    app.route("/core/v1/ops", dependencies.opsRoutes);
  }
  if (dependencies.usageRoutes) {
    app.route("/core/v1/usage", dependencies.usageRoutes);
  }
  if (dependencies.apiDocsEnabled) {
    registerApiDocumentation(app);
  }
  app.onError((error, context) => {
    console.error("Gateway dependency failure", {
      name: error.name,
      message: error.message,
    });
    dependencies.errorReporter?.exception(error, {
      path: context.req.path,
    });
    return context.json(
      {
        error: "service_unavailable",
        message: "A required service is unavailable",
      },
      503,
    );
  });

  return app;
}

export async function startServer() {
  const config = loadRuntimeConfig();
  const errorReporter = createErrorReporter({
    dsn: config.sentryDsn,
    environment: config.sentryEnvironment,
    service: "timbre-core-api",
  });
  const database = createDatabase(config.databaseUrl);
  /*
   * A small, closed pool, deliberately not sharing `database`'s default
   * `max: 10` -- this connection exists only for shadow-mode's fire-and-
   * forget verification reads, which must never compete with real
   * request traffic for pooler backends during the production bake-in
   * period this runs across.
   */
  const appDatabase = config.appDatabaseUrl
    ? createDatabase(config.appDatabaseUrl, { max: 2 })
    : undefined;
  const store = createDataStore(database.db);
  const cabysStore = createCabysStore(database.db);
  const redis = createRedisConnection(config.redisUrl, "gateway");
  const invoiceQueue = createInvoiceQueue(
    config.invoiceQueueName,
    redis,
    config.workerMaxAttempts,
    config.workerBackoffMs,
  );
  const authMiddleware = createAuthMiddleware(
    {
      findProjectByApiKeyHash: store.findProjectByApiKeyHash,
      recordApiKeyUse: createApiKeyUsageRecorder({
        touch: store.touchApiKeyUse,
        intervalMs: API_KEY_USAGE_INTERVAL_MS,
      }),
      incrementRateLimit: async (key, windowSeconds) => {
        const raw = await redis.eval(
          RATE_LIMIT_SCRIPT,
          1,
          key,
          String(windowSeconds),
        );
        const count = Number(raw);

        if (!Number.isFinite(count)) {
          throw new Error("Invalid Redis rate-limit result");
        }

        return count;
      },
    },
    config.rateLimitWindowSeconds,
  );
  const issuerService = createIssuerService({
    repository: createIssuersStore(database.db),
    signatureProvider: new XadesSignatureProvider(),
    keyProvider: createKeyProvider(config),
    // The gateway now asks Hacienda for a token when credentials are saved,
    // so it needs the same client the worker holds. Two processes mean two
    // caches, which is why the preflight invalidates its own before asking.
    authClient: createHaciendaAuthClient(resolveHaciendaAuthEndpoints(config), {
      timeoutMs: config.haciendaAuthTimeoutMs,
    }),
  });
  // Hacienda's taxpayer registry is public and needs no credentials; its
  // contract was mapped against the live endpoint (see `registry-client.ts`
  // and the gated `registry-live.test.ts`). A lookup failure still degrades to
  // a non-cached "unknown" rather than fabricating a verdict.
  const registryClient = createRegistryClient(
    createHaciendaRegistryHttpClient({
      baseUrl: config.haciendaRegistryBaseUrl,
    }),
    redis,
    {
      positiveTtlSeconds: config.haciendaRegistryPositiveTtlSeconds,
      negativeTtlSeconds: config.haciendaRegistryNegativeTtlSeconds,
      timeoutMs: config.haciendaRegistryTimeoutMs,
    },
  );
  const webhookService = createWebhookService({
    repository: createWebhookAdminStore(database.db),
    keyProvider: createKeyProvider(config),
    secretOverlapSeconds: config.webhookSecretOverlapSeconds,
    allowLoopbackHttp: config.webhookAllowLoopbackHttp,
  });
  // Redis-cached because this lookup is the one Hacienda dependency that can
  // refuse issuance: a confirmed grant is stable for its whole validity
  // window, so caching it is what keeps a blip at `/fe/ex` from becoming a
  // customer outage. Failures are never cached -- see the client.
  const exonerationClient = createHaciendaExonerationClient({
    baseUrl: config.haciendaExonerationBaseUrl,
    timeoutMs: config.haciendaExonerationTimeoutMs,
    cache: redis,
  });
  // The invoice and quote services are handed the SAME catalog store, issuer
  // profile loader and exoneration client, and run the same imported
  // assembly over them. That is what makes a quote and the invoice that
  // follows it agree; wiring them differently here would silently undo it.
  // Held in a variable rather than constructed inline, because the usage
  // route reads through the very same repository: the figures a customer is
  // shown must come from the query they are refused against.
  const invoiceRepository = createInvoiceRepository(database.db, appDatabase?.db);
  const invoiceService = createInvoiceService({
    repository: invoiceRepository,
    receiverValidationPolicy: config.receiverValidationPolicy,
    validateReceiver: (identificacion, policy) =>
      validateReceiver(identificacion, policy, registryClient),
    enqueueInvoice: invoiceQueue.ensureJob,
    cabysStore,
    loadIssuerTaxProfile: store.findIssuerTaxProfile,
    exonerationClient,
  });
  // Pricing runs the same derivation and calculation an invoice runs, over
  // the same catalog store -- and stops there. Nothing on this path can
  // number, sign or persist a document: the service is not given anything
  // that could.
  const quoteService = createQuoteService({
    cabysStore,
    loadIssuerTaxProfile: store.findIssuerTaxProfile,
    exonerationClient,
  });
  const catalogRoutes = createCatalogRoutes({
    searchCabys: (query, asOf, limit) => cabysStore.search(query, asOf, limit),
    resolveCabysVersion: (asOf) => cabysStore.resolveVersion(asOf),
  });
  // Present only when a token is configured. Absent, the control plane is not
  // mounted at all -- a self-hosted deployment with one taxpayer has nothing to
  // provision, so there is nothing for it to expose.
  const controlPlaneEnabled = config.controlPlaneToken !== undefined;
  if (controlPlaneEnabled) {
    console.info("Control plane enabled", { path: "/core/v1/control" });
  }

  const app = createApp({
    authMiddleware,
    controlAuth: controlPlaneEnabled
      ? createControlPlaneAuth({ token: config.controlPlaneToken! })
      : null,
    controlRoutes: controlPlaneEnabled
      ? createControlRoutes({
          service: createControlPlaneService({
            repository: createControlStore(database.db),
          }),
        })
      : null,
    issuerRoutes: createIssuerRoutes({
      resolveAccountId: store.resolveAccountIdForProject,
      onboardIssuerProfile: issuerService.onboardIssuerProfile,
      listIssuers: issuerService.listIssuers,
      getIssuerProfile: issuerService.getIssuerProfile,
      setIssuerActive: issuerService.setIssuerActive,
      uploadCertificate: issuerService.uploadCertificate,
      updateTaxRegime: issuerService.updateTaxRegime,
      addActivity: issuerService.addActivity,
      listActivities: issuerService.listActivities,
      setEnvironmentCredential: issuerService.setEnvironmentCredential,
      createBranch: issuerService.createBranch,
      createTerminal: issuerService.createTerminal,
      listBranches: issuerService.listBranches,
      listTerminals: issuerService.listTerminals,
      getEnvironmentCredentialState: issuerService.getEnvironmentCredentialState,
      getBranding: issuerService.getBranding,
      putBranding: issuerService.putBranding,
    }),
    receiverRoutes: createReceiverRoutes({
      defaultPolicy: config.receiverValidationPolicy,
      validateReceiver: (identificacion, policy) =>
        validateReceiver(identificacion, policy, registryClient),
    }),
    catalogRoutes,
    invoiceRoutes: createInvoiceRoutes({
      createInvoice: invoiceService.createInvoice,
      finalizeInvoice: invoiceService.finalizeInvoice,
      getInvoice: invoiceService.getInvoice,
      getInvoiceProvenance: invoiceService.getInvoiceProvenance,
      getInvoiceDeliverables: invoiceService.getInvoiceDeliverables,
      getArtifact: invoiceService.getArtifact,
      listEvents: invoiceService.listEvents,
      retryInvoice: invoiceService.retryInvoice,
    }),
    quoteRoutes: createQuoteRoutes({ quote: quoteService.quote }),
    opsRoutes: createOpsRoutes({
      opsSummary: createOpsStore(database.db).summary,
      stuckThresholdMs: config.opsStuckThresholdMs,
      stuckSampleLimit: config.opsStuckSampleLimit,
    }),
    usageRoutes: createUsageRoutes({
      // Reads through the invoice repository, so the figures a customer is
      // shown are the figures they are refused against -- literally the same
      // query, not two that agree today.
      readUsage: async (projectId) => {
        const allowance = await invoiceRepository.readDocumentAllowance(projectId);
        return {
          environment: allowance.environment,
          documentsThisMonth: allowance.usedThisMonth,
          monthlyDocumentLimit: allowance.limit,
          periodStart: allowance.periodStart,
        };
      },
    }),
    webhookRoutes: createWebhookRoutes({
      createEndpoint: webhookService.createEndpoint,
      listEndpoints: webhookService.listEndpoints,
      rotateSecret: webhookService.rotateSecret,
      disableEndpoint: webhookService.disableEndpoint,
      sendTestDelivery: webhookService.sendTestDelivery,
      listDeliveries: webhookService.listDeliveries,
      redeliver: webhookService.redeliver,
    }),
    apiDocsEnabled: config.apiDocsEnabled,
    errorReporter,
  });
  const server = Bun.serve({ port: config.port, fetch: app.fetch });
  let stopping = false;

  const stop = async () => {
    if (stopping) {
      return;
    }

    stopping = true;
    server.stop();
    await invoiceQueue.queue.close();
    await redis.quit();
    await database.close();
    await appDatabase?.close();
  };

  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return { app, server, stop };
}

if (import.meta.main) {
  await startServer();
}
