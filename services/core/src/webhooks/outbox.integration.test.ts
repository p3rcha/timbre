import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { createDatabase } from "../db/client";
import { rejectionOf } from "../testing/expect-rejection";
import {
  accounts,
  electronicInvoiceEvents,
  electronicInvoiceLines,
  electronicInvoices,
  issuerProfiles,
  projects,
  webhookDeliveries,
  webhookEndpointSecrets,
  webhookEndpoints,
} from "../db/schema";
import { createInvoiceProcessorRepository } from "../invoices/repository";
import { encryptCertificate } from "../lib/crypto";
import { createWebhookDeliveryRunner } from "./delivery";
import { enqueueInvoiceWebhooks, type WebhookInvoiceSnapshot } from "./outbox";
import {
  createWebhookAdminStore,
  createWebhookDeliveryStore,
  createWebhookOutboxWriter,
} from "./store";
import { localMasterKeyProvider } from "../lib/key-provider";
import { createWebhookService } from "./service";

/** Walk an error's `cause` chain (Drizzle wraps the Postgres error) into one string. */
function messageChain(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(" | ");
}

async function expectRejectsMatching(
  operation: Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  let error: unknown;
  try {
    await operation;
  } catch (caught) {
    error = caught;
  }
  if (error === undefined) {
    throw new Error("expected the operation to be rejected");
  }
  expect(messageChain(error)).toMatch(pattern);
}

/**
 * Real-Postgres integration test for the webhook outbox, gated behind
 * RUN_DATABASE_INTEGRATION_TESTS like the other database tests.
 *
 * It proves the claims that a mocked test cannot:
 *
 *  - a fiscal transition and its webhook deliveries share ONE transaction, so a
 *    rollback leaves neither;
 *  - the `(endpoint_id, event_id)` unique index makes a duplicated transition
 *    incapable of double-notifying a consumer;
 *  - `webhook_deliveries.payload` is immutable at the database level, so a retry
 *    provably re-signs identical bytes;
 *  - `claimDue` leases with `FOR UPDATE SKIP LOCKED` and decrypts exactly the
 *    secrets that are still valid, including a rotation's overlapping pair.
 */

const accountId = "eeeeeeee-1000-4000-8000-000000000001";
const projectId = "eeeeeeee-1000-4000-8000-0000000000a1";
const otherProjectId = "eeeeeeee-1000-4000-8000-0000000000b1";
const issuerId = "eeeeeeee-1000-4000-8000-000000000002";
const invoiceId = "eeeeeeee-1000-4000-8000-000000000003";
const MASTER_KEY = new Uint8Array(32).fill(9);

const describeDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true"
    ? describe
    : describe.skip;

describeDatabase(
  "webhook outbox integration (requires migrations applied)",
  () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error(
        "DATABASE_URL is required and existing migrations must be applied before running database integration tests",
      );
    }
    const database = createDatabase(databaseUrl);
    const db = database.db;
    const processorRepository = createInvoiceProcessorRepository(db);

    const invoiceSnapshot: WebhookInvoiceSnapshot = {
      id: invoiceId,
      projectId,
      environment: "sandbox",
      documentType: "FE",
      clave: "50601072600310112345600100001010000000001112345678",
      numeroConsecutivo: "00100001010000000001",
      totalComprobante: "11300.00000",
      currency: "CRC",
    };

    /** Truncate everything this test owns, bypassing the append-only trigger. */
    async function clean() {
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        const endpointRows = await tx
          .select({ id: webhookEndpoints.id })
          .from(webhookEndpoints)
          .where(inArray(webhookEndpoints.projectId, [projectId, otherProjectId]));
        const endpointIds = endpointRows.map((row) => row.id);
        if (endpointIds.length > 0) {
          await tx
            .delete(webhookDeliveries)
            .where(inArray(webhookDeliveries.endpointId, endpointIds));
          await tx
            .delete(webhookEndpointSecrets)
            .where(inArray(webhookEndpointSecrets.endpointId, endpointIds));
          await tx
            .delete(webhookEndpoints)
            .where(inArray(webhookEndpoints.id, endpointIds));
        }
        await tx
          .delete(electronicInvoiceEvents)
          .where(eq(electronicInvoiceEvents.invoiceId, invoiceId));
        await tx
          .delete(electronicInvoiceLines)
          .where(eq(electronicInvoiceLines.invoiceId, invoiceId));
        await tx
          .delete(electronicInvoices)
          .where(eq(electronicInvoices.id, invoiceId));
      });
    }

    /** A minimal numbered invoice parked in `status`, ready to transition. */
    async function seedInvoice(status: "processing" | "queued" = "processing") {
      await db.insert(electronicInvoices).values({
        id: invoiceId,
        projectId,
        issuerId,
        environment: "sandbox",
        documentType: "FE",
        status,
        branchCode: "001",
        terminalCode: "00001",
        clave: invoiceSnapshot.clave,
        numeroConsecutivo: invoiceSnapshot.numeroConsecutivo,
        consecutive: 1,
        emissionDate: new Date("2026-07-25T12:00:00Z"),
        totalComprobante: invoiceSnapshot.totalComprobante,
        currency: "CRC",
      });
    }

    async function insertEndpoint(
      id: string,
      overrides: { url?: string; active?: boolean; projectId?: string } = {},
    ) {
      await db.insert(webhookEndpoints).values({
        id,
        projectId: overrides.projectId ?? projectId,
        url: overrides.url ?? `https://consumer.example/hooks/${id}`,
        active: overrides.active ?? true,
      });
      return id;
    }

    async function insertSecret(
      endpointId: string,
      plaintext: string,
      expiresAt: Date | null = null,
    ) {
      await db.insert(webhookEndpointSecrets).values({
        endpointId,
        secret: Buffer.from(
          await encryptCertificate(
            new TextEncoder().encode(plaintext),
            MASTER_KEY,
          ),
        ).toString("base64"),
        expiresAt,
      });
    }

    function deliveriesFor(endpointIds: string[]) {
      return db
        .select()
        .from(webhookDeliveries)
        .where(inArray(webhookDeliveries.endpointId, endpointIds))
        .orderBy(asc(webhookDeliveries.createdAt));
    }

    beforeAll(async () => {
      await clean();
      await db.delete(issuerProfiles).where(eq(issuerProfiles.id, issuerId));
      await db
        .delete(projects)
        .where(inArray(projects.id, [projectId, otherProjectId]));
      await db.delete(accounts).where(eq(accounts.id, accountId));

      await db.insert(accounts).values({ id: accountId, name: "Webhook IT" });
      await db.insert(projects).values([
        {
          id: projectId,
          accountId,
          name: "Webhook project",
          webhookUrl: "https://example.test/legacy",
          environment: "sandbox",
          rateLimit: 1000,
        },
        {
          id: otherProjectId,
          accountId,
          name: "Other project",
          webhookUrl: "https://example.test/legacy",
          environment: "sandbox",
          rateLimit: 1000,
        },
      ]);
      await db.insert(issuerProfiles).values({
        id: issuerId,
        accountId,
        identification: "3101123456",
        tradeName: "Webhook IT Issuer",
        certificateP12: new TextEncoder().encode("not-a-real-cert"),
        certificatePassword: "not-a-real-password",
        active: true,
      });
    });

    beforeEach(async () => {
      await clean();
    });

    test("a terminal transition commits its event and deliveries together", async () => {
      const first = await insertEndpoint("eeeeeeee-2000-4000-8000-000000000001");
      const second = await insertEndpoint("eeeeeeee-2000-4000-8000-000000000002");
      await seedInvoice("processing");

      const updated = await processorRepository.transition({
        invoiceId,
        from: "processing",
        to: "accepted",
        eventType: "accepted",
        detail: { state: "aceptado" },
      });
      expect(updated?.status).toBe("accepted");

      const [event] = await db
        .select()
        .from(electronicInvoiceEvents)
        .where(
          and(
            eq(electronicInvoiceEvents.invoiceId, invoiceId),
            eq(electronicInvoiceEvents.eventType, "accepted"),
          ),
        );
      const rows = await deliveriesFor([first, second]);

      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((row) => row.endpointId))).toEqual(
        new Set([first, second]),
      );
      for (const row of rows) {
        expect(row.status).toBe("pending");
        expect(row.attempts).toBe(0);
        expect(row.eventId).toBe(event!.id);
        expect(row.invoiceId).toBe(invoiceId);
        expect(row.eventType).toBe("invoice.accepted");
        const payload = JSON.parse(row.payload);
        expect(payload.id).toBe(row.id);
        expect(payload.type).toBe("invoice.accepted");
        expect(payload.data.status).toBe("accepted");
        expect(payload.data.clave).toBe(invoiceSnapshot.clave);
        expect(payload.data.totalComprobante).toBe("11300.00000");
      }
    });

    test("a rolled-back transaction leaves neither the event nor a delivery", async () => {
      const endpointId = await insertEndpoint(
        "eeeeeeee-2000-4000-8000-000000000003",
      );
      await seedInvoice("processing");

      // `rejectionOf` rather than `.rejects.toThrow()`: this is a real
      // `db.transaction()` that rolls back against an actual database, and
      // that matcher never settles against a real rollback. See
      // `testing/expect-rejection.ts`.
      expect(
        await rejectionOf(
          db.transaction(async (tx) => {
            const [event] = await tx
              .insert(electronicInvoiceEvents)
              .values({
                invoiceId,
                eventType: "accepted",
                fromStatus: "processing",
                toStatus: "accepted",
              })
              .returning({ id: electronicInvoiceEvents.id });
            await enqueueInvoiceWebhooks(createWebhookOutboxWriter(tx), {
              invoice: invoiceSnapshot,
              event: {
                eventId: event!.id,
                eventType: "accepted",
                fromStatus: "processing",
                toStatus: "accepted",
                occurredAt: new Date("2026-07-25T18:00:00Z"),
              },
            });
            throw new Error("simulated failure after both writes");
          }),
        ),
      ).toMatchObject({ message: "simulated failure after both writes" });

      expect(
        await db
          .select()
          .from(electronicInvoiceEvents)
          .where(eq(electronicInvoiceEvents.invoiceId, invoiceId)),
      ).toHaveLength(0);
      expect(await deliveriesFor([endpointId])).toHaveLength(0);
    });

    test("a duplicated transition cannot double-notify one endpoint", async () => {
      const endpointId = await insertEndpoint(
        "eeeeeeee-2000-4000-8000-000000000004",
      );
      await seedInvoice("processing");
      await processorRepository.transition({
        invoiceId,
        from: "processing",
        to: "accepted",
        eventType: "accepted",
      });
      const [event] = await db
        .select({ id: electronicInvoiceEvents.id })
        .from(electronicInvoiceEvents)
        .where(eq(electronicInvoiceEvents.invoiceId, invoiceId));

      // Replay the fan-out for the SAME event, as a duplicate worker would.
      await db.transaction(async (tx) => {
        await enqueueInvoiceWebhooks(createWebhookOutboxWriter(tx), {
          invoice: invoiceSnapshot,
          event: {
            eventId: event!.id,
            eventType: "accepted",
            fromStatus: "processing",
            toStatus: "accepted",
            occurredAt: new Date("2026-07-25T18:00:00Z"),
          },
        });
      });

      expect(await deliveriesFor([endpointId])).toHaveLength(1);
    });

    test("a disabled endpoint and another project's endpoint receive nothing", async () => {
      const disabled = await insertEndpoint(
        "eeeeeeee-2000-4000-8000-000000000005",
        { active: false },
      );
      const foreign = await insertEndpoint(
        "eeeeeeee-2000-4000-8000-000000000006",
        { projectId: otherProjectId },
      );
      const active = await insertEndpoint(
        "eeeeeeee-2000-4000-8000-000000000007",
      );
      await seedInvoice("processing");

      await processorRepository.transition({
        invoiceId,
        from: "processing",
        to: "rejected",
        eventType: "rejected",
      });

      expect(await deliveriesFor([disabled, foreign])).toHaveLength(0);
      const rows = await deliveriesFor([active]);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.eventType).toBe("invoice.rejected");
    });

    test("bookkeeping-only events create no delivery at all", async () => {
      const endpointId = await insertEndpoint(
        "eeeeeeee-2000-4000-8000-000000000008",
      );
      await seedInvoice("queued");

      await processorRepository.transition({
        invoiceId,
        from: "queued",
        to: "generated",
        eventType: "generated",
        detail: { artifact: "generated_xml" },
      });

      expect(await deliveriesFor([endpointId])).toHaveLength(0);
    });

    test("the database refuses to alter a delivery's payload or identity", async () => {
      const endpointId = await insertEndpoint(
        "eeeeeeee-2000-4000-8000-000000000009",
      );
      await seedInvoice("processing");
      await processorRepository.transition({
        invoiceId,
        from: "processing",
        to: "accepted",
        eventType: "accepted",
      });
      const [row] = await deliveriesFor([endpointId]);

      await expectRejectsMatching(
        db
          .update(webhookDeliveries)
          .set({ payload: '{"tampered":true}' })
          .where(eq(webhookDeliveries.id, row!.id)),
        /immutable/i,
      );

      // Bookkeeping, by contrast, must remain updatable.
      await db
        .update(webhookDeliveries)
        .set({ status: "failed", attempts: 3, lastStatusCode: 500 })
        .where(eq(webhookDeliveries.id, row!.id));
      const [after] = await deliveriesFor([endpointId]);
      expect(after!.status).toBe("failed");
      expect(after!.payload).toBe(row!.payload);
    });

    test("claimDue leases each row, and a second claim sees nothing", async () => {
      const endpointId = await insertEndpoint(
        "eeeeeeee-2000-4000-8000-00000000000a",
      );
      await insertSecret(endpointId, "whsec_current");
      await seedInvoice("processing");
      await processorRepository.transition({
        invoiceId,
        from: "processing",
        to: "accepted",
        eventType: "accepted",
      });
      const store = createWebhookDeliveryStore(db, {
        keyProvider: localMasterKeyProvider(MASTER_KEY),
        leaseMs: 60_000,
      });
      const now = new Date();

      const claimed = await store.claimDue(10, now);
      expect(claimed).toHaveLength(1);
      expect(claimed[0]!.url).toBe(
        `https://consumer.example/hooks/${endpointId}`,
      );
      expect(claimed[0]!.secrets).toEqual(["whsec_current"]);

      // The lease pushed `next_attempt_at` out, so the row is no longer due.
      expect(await store.claimDue(10, now)).toHaveLength(0);
      const [row] = await deliveriesFor([endpointId]);
      expect(row!.nextAttemptAt.getTime()).toBeGreaterThan(now.getTime());
      expect(row!.status).toBe("pending");
    });

    test("an endpoint's outage is announced once to the others, and again after it recovers", async () => {
      const failing = await insertEndpoint("eeeeeeee-2000-4000-8000-0000000000f1");
      const listener = await insertEndpoint("eeeeeeee-2000-4000-8000-0000000000f2");
      const disabled = await insertEndpoint(
        "eeeeeeee-2000-4000-8000-0000000000f3",
        { active: false },
      );
      const store = createWebhookDeliveryStore(db, {
        keyProvider: localMasterKeyProvider(MASTER_KEY),
        leaseMs: 60_000,
      });
      async function deliveryTo(endpointId: string) {
        const id = crypto.randomUUID();
        await db.insert(webhookDeliveries).values({
          id,
          endpointId,
          eventType: "invoice.accepted",
          payload: "{}",
        });
        return id;
      }
      const attempt = {
        attempts: 8,
        statusCode: 503,
        responseSample: null,
        error: "endpoint responded with HTTP 503",
        durationMs: 40,
      };
      const announcements = async () =>
        (await deliveriesFor([listener, disabled, failing])).filter(
          (row) => row.eventType === "webhook_endpoint.failing",
        );
      const failingSince = async () =>
        (
          await db
            .select({ failingSince: webhookEndpoints.failingSince })
            .from(webhookEndpoints)
            .where(eq(webhookEndpoints.id, failing))
        )[0]!.failingSince;

      // 1. The first give-up stamps the endpoint and owes exactly one
      //    announcement: to the other ACTIVE endpoint, never to itself.
      const firstFailedAt = new Date("2026-10-02T12:00:00.000Z");
      const first = await deliveryTo(failing);
      await store.markFailed(first, { ...attempt, failedAt: firstFailedAt });

      expect((await failingSince())?.toISOString()).toBe(
        firstFailedAt.toISOString(),
      );
      const [announced, ...extra] = await announcements();
      expect(extra).toEqual([]);
      expect(announced!.endpointId).toBe(listener);
      expect(announced!.status).toBe("pending");
      const payload = JSON.parse(announced!.payload);
      expect(payload).toMatchObject({
        id: announced!.id,
        type: "webhook_endpoint.failing",
        environment: "sandbox",
        data: {
          endpointId: failing,
          failedDeliveryId: first,
          failedEventType: "invoice.accepted",
          lastStatusCode: 503,
          failingSince: firstFailedAt.toISOString(),
        },
      });

      // 2. More give-ups in the same outage stay quiet.
      await store.markFailed(await deliveryTo(failing), {
        ...attempt,
        failedAt: new Date("2026-10-02T13:00:00.000Z"),
      });
      expect(await announcements()).toHaveLength(1);
      expect((await failingSince())?.toISOString()).toBe(
        firstFailedAt.toISOString(),
      );

      // 3. One success ends the streak...
      await store.markDelivered(await deliveryTo(failing), {
        ...attempt,
        statusCode: 200,
        error: null,
        deliveredAt: new Date("2026-10-02T14:00:00.000Z"),
      });
      expect(await failingSince()).toBeNull();

      // 4. ...so the next outage is announced again.
      await store.markFailed(await deliveryTo(failing), {
        ...attempt,
        failedAt: new Date("2026-10-02T15:00:00.000Z"),
      });
      expect(await announcements()).toHaveLength(2);
    });

    test("a rotation's overlapping secrets both sign; a lapsed one does not", async () => {
      const endpointId = await insertEndpoint(
        "eeeeeeee-2000-4000-8000-00000000000b",
      );
      const reference = new Date();
      await insertSecret(
        endpointId,
        "whsec_lapsed",
        new Date(reference.getTime() - 1_000),
      );
      await insertSecret(
        endpointId,
        "whsec_previous",
        new Date(reference.getTime() + 3_600_000),
      );
      await insertSecret(endpointId, "whsec_current");
      await seedInvoice("processing");
      await processorRepository.transition({
        invoiceId,
        from: "processing",
        to: "accepted",
        eventType: "accepted",
      });

      // Claimed a moment later: `next_attempt_at` defaults to the DATABASE
      // clock at insert time, which is after `reference` was captured.
      const claimed = await createWebhookDeliveryStore(db, {
        keyProvider: localMasterKeyProvider(MASTER_KEY),
        leaseMs: 60_000,
      }).claimDue(10, new Date(Date.now() + 1_000));

      expect(claimed[0]!.secrets.sort()).toEqual([
        "whsec_current",
        "whsec_previous",
      ]);
    });

    test("delivering records evidence and never touches the invoice", async () => {
      const endpointId = await insertEndpoint(
        "eeeeeeee-2000-4000-8000-00000000000c",
      );
      await insertSecret(endpointId, "whsec_current");
      await seedInvoice("processing");
      await processorRepository.transition({
        invoiceId,
        from: "processing",
        to: "accepted",
        eventType: "accepted",
      });
      const store = createWebhookDeliveryStore(db, {
        keyProvider: localMasterKeyProvider(MASTER_KEY),
        leaseMs: 60_000,
      });

      // First run: the consumer is down, so the delivery is rescheduled.
      const failing = await createWebhookDeliveryRunner({
        repository: store,
        policy: {
          maxAttempts: 5,
          backoffMs: 1_000,
          maxBackoffMs: 10_000,
          jitterRatio: 0,
          timeoutMs: 5_000,
          batchSize: 10,
          allowLoopbackHttp: false,
        },
        fetch: async () => ({ status: 500, text: async () => "boom" }),
        checkAddress: async () => {},
      })();
      expect(failing).toMatchObject({ claimed: 1, retried: 1 });

      const [pending] = await deliveriesFor([endpointId]);
      expect(pending!.status).toBe("pending");
      expect(pending!.attempts).toBe(1);
      expect(pending!.lastStatusCode).toBe(500);
      expect(pending!.lastResponseSample).toBe("boom");

      // Second run, after the scheduled instant: the consumer is back.
      const delivered = await createWebhookDeliveryRunner({
        repository: store,
        policy: {
          maxAttempts: 5,
          backoffMs: 1_000,
          maxBackoffMs: 10_000,
          jitterRatio: 0,
          timeoutMs: 5_000,
          batchSize: 10,
          allowLoopbackHttp: false,
        },
        fetch: async () => ({ status: 200, text: async () => "ok" }),
        checkAddress: async () => {},
        now: () => new Date(Date.now() + 3_600_000),
      })();
      expect(delivered).toMatchObject({ claimed: 1, delivered: 1 });

      const [row] = await deliveriesFor([endpointId]);
      expect(row!.status).toBe("delivered");
      expect(row!.attempts).toBe(2);
      expect(row!.deliveredAt).not.toBeNull();

      // The whole point: none of this moved the invoice off its fiscal verdict.
      const [invoice] = await db
        .select({ status: electronicInvoices.status })
        .from(electronicInvoices)
        .where(eq(electronicInvoices.id, invoiceId));
      expect(invoice!.status).toBe("accepted");
    });

    test("endpoint administration persists secrets encrypted and rotates with overlap", async () => {
      const service = createWebhookService({
        repository: createWebhookAdminStore(db),
        keyProvider: localMasterKeyProvider(MASTER_KEY),
        secretOverlapSeconds: 3_600,
        allowLoopbackHttp: false,
        // Registers at a fictitious `.example` host a real DNS lookup would
        // refuse to resolve -- see the matching note in `service.test.ts`.
        checkAddress: async () => {},
      });

      const created = await service.createEndpoint(projectId, {
        url: "https://consumer.example/hooks/administered",
        description: "integration",
      });
      const stored = await db
        .select()
        .from(webhookEndpointSecrets)
        .where(eq(webhookEndpointSecrets.endpointId, created.endpoint.id));

      expect(stored).toHaveLength(1);
      expect(stored[0]!.secret).not.toContain(created.secret);
      expect(stored[0]!.expiresAt).toBeNull();

      const rotated = await service.rotateSecret(
        projectId,
        created.endpoint.id,
      );
      const afterRotation = await db
        .select()
        .from(webhookEndpointSecrets)
        .where(eq(webhookEndpointSecrets.endpointId, created.endpoint.id))
        .orderBy(asc(webhookEndpointSecrets.createdAt));

      expect(rotated.secret).not.toBe(created.secret);
      expect(afterRotation).toHaveLength(2);
      // Exactly one current generation, and the predecessor expires later.
      expect(
        afterRotation.filter((row) => row.expiresAt === null),
      ).toHaveLength(1);
      expect(afterRotation[0]!.expiresAt!.getTime()).toBeGreaterThan(Date.now());

      // A duplicate URL for the same project is rejected by the unique index.
      // `rejectionOf` rather than `.rejects.toMatchObject()`: this hits a
      // real unique-index violation, and that matcher never settles against
      // a real `PostgresError`. See `testing/expect-rejection.ts`.
      expect(
        await rejectionOf(
          service.createEndpoint(projectId, {
            url: "https://consumer.example/hooks/administered",
          }),
        ),
      ).toMatchObject({ code: "duplicate_endpoint" });

      const testDelivery = await service.sendTestDelivery(
        projectId,
        created.endpoint.id,
      );
      const [pending] = await deliveriesFor([created.endpoint.id]);
      expect(pending!.id).toBe(testDelivery.id);
      expect(pending!.invoiceId).toBeNull();
      expect(pending!.eventId).toBeNull();
      expect(pending!.eventType).toBe("webhook.test");

      // Redelivery: only a `failed` row, only for its own project, and the
      // conditional update requeues it exactly once.
      expect(
        await rejectionOf(service.redeliver(projectId, testDelivery.id)),
      ).toMatchObject({ code: "delivery_not_failed" });
      await db
        .update(webhookDeliveries)
        .set({ status: "failed", attempts: 8 })
        .where(eq(webhookDeliveries.id, testDelivery.id));
      expect(
        await rejectionOf(service.redeliver(otherProjectId, testDelivery.id)),
      ).toMatchObject({ code: "delivery_not_found" });
      const store = createWebhookAdminStore(db);
      const requeueAt = new Date();
      const [first, second] = await Promise.all([
        store.requeueFailedDelivery(projectId, testDelivery.id, requeueAt),
        store.requeueFailedDelivery(projectId, testDelivery.id, requeueAt),
      ]);
      expect([first, second].filter((row) => row !== null)).toHaveLength(1);
      const [requeued] = await deliveriesFor([created.endpoint.id]);
      expect(requeued!.status).toBe("pending");
      expect(requeued!.attempts).toBe(0);
      expect(requeued!.payload).toBe(pending!.payload);

      const listed = await service.listDeliveries(projectId, { limit: 50 });
      expect(listed.map((delivery) => delivery.id)).toContain(testDelivery.id);
      // Another project sees none of it.
      expect(
        await service.listDeliveries(otherProjectId, { limit: 50 }),
      ).toEqual([]);

      const disabled = await service.disableEndpoint(
        projectId,
        created.endpoint.id,
      );
      expect(disabled.active).toBe(false);
      // A disabled endpoint's pending delivery is preserved but not claimable.
      expect(
        await createWebhookDeliveryStore(db, {
          keyProvider: localMasterKeyProvider(MASTER_KEY),
          leaseMs: 60_000,
        }).claimDue(10, new Date()),
      ).toEqual([]);
    });
  },
);
