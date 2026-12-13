import { describe, expect, test } from "bun:test";

import { decryptCertificate } from "../lib/crypto";
import {
  WebhookServiceError,
  createWebhookService,
  type NewWebhookEndpointSecret,
  type WebhookAdminRepository,
  type WebhookDeliveryRecord,
  type WebhookEndpointRecord,
  type WebhookTestDelivery,
} from "./service";
import { localMasterKeyProvider } from "../lib/key-provider";

/**
 * Endpoint configuration, secret rotation, and operator test deliveries.
 *
 * The invariants under test: a secret is returned exactly once and is
 * unreadable afterwards, it is encrypted at rest with the same AES-GCM envelope
 * as every other Timbre secret, a rotation OVERLAPS rather than cutting over,
 * and every operation is project-scoped so one tenant can never see or mutate
 * another's endpoints.
 */

const MASTER_KEY = new Uint8Array(32).fill(7);
const PROJECT = "22222222-2222-4222-8222-222222222222";
const OTHER_PROJECT = "22222222-2222-4222-8222-2222222222ff";
const ENDPOINT = "eeeeeeee-0000-4000-8000-000000000001";
const NOW = new Date("2026-07-25T18:00:00.000Z");

function endpointRecord(
  overrides: Partial<WebhookEndpointRecord> = {},
): WebhookEndpointRecord {
  return {
    id: ENDPOINT,
    projectId: PROJECT,
    url: "https://consumer.example/hooks/timbre",
    description: null,
    active: true,
    createdAt: NOW,
    disabledAt: null,
    ...overrides,
  };
}

interface FakeRepository extends WebhookAdminRepository {
  endpoints: WebhookEndpointRecord[];
  secrets: NewWebhookEndpointSecret[];
  expirations: { endpointId: string; expiresAt: Date }[];
  testDeliveries: WebhookTestDelivery[];
  deliveryQueries: unknown[];
  deliveries: WebhookDeliveryRecord[];
}

function repository(
  endpoints: WebhookEndpointRecord[] = [],
  deliveries: WebhookDeliveryRecord[] = [],
): FakeRepository {
  const state: FakeRepository = {
    endpoints: [...endpoints],
    secrets: [],
    expirations: [],
    testDeliveries: [],
    deliveryQueries: [],
    deliveries: [...deliveries],

    async insertEndpoint(params) {
      if (
        state.endpoints.some(
          (endpoint) =>
            endpoint.projectId === params.projectId &&
            endpoint.url === params.url,
        )
      ) {
        const error = new Error("duplicate key value violates unique constraint");
        Object.assign(error, { code: "23505" });
        throw error;
      }
      const record = endpointRecord({
        id: `endpoint-${state.endpoints.length + 1}`,
        projectId: params.projectId,
        url: params.url,
        description: params.description ?? null,
      });
      state.endpoints.push(record);
      return record;
    },

    async listEndpoints(projectId) {
      return state.endpoints.filter(
        (endpoint) => endpoint.projectId === projectId,
      );
    },

    async findEndpoint(projectId, endpointId) {
      return (
        state.endpoints.find(
          (endpoint) =>
            endpoint.id === endpointId && endpoint.projectId === projectId,
        ) ?? null
      );
    },

    async disableEndpoint(projectId, endpointId, disabledAt) {
      const endpoint = await state.findEndpoint(projectId, endpointId);
      if (!endpoint) {
        return null;
      }
      const updated = { ...endpoint, active: false, disabledAt };
      state.endpoints = state.endpoints.map((candidate) =>
        candidate.id === endpointId ? updated : candidate,
      );
      return updated;
    },

    async insertSecret(secret) {
      state.secrets.push(secret);
    },

    async expireCurrentSecrets(endpointId, expiresAt) {
      state.expirations.push({ endpointId, expiresAt });
      return 1;
    },

    async insertTestDelivery(delivery) {
      state.testDeliveries.push(delivery);
    },

    async listDeliveries(projectId, filter) {
      state.deliveryQueries.push({ projectId, filter });
      return deliveries;
    },

    async findDelivery(projectId, deliveryId) {
      const found = state.deliveries.find(
        (candidate) => candidate.id === deliveryId,
      );
      if (!found) {
        return null;
      }
      const owner = await state.findEndpoint(projectId, found.endpointId);
      return owner ? found : null;
    },

    async requeueFailedDelivery(projectId, deliveryId, nextAttemptAt) {
      const found = await state.findDelivery(projectId, deliveryId);
      if (!found || found.status !== "failed") {
        return null;
      }
      const requeued: WebhookDeliveryRecord = {
        ...found,
        status: "pending",
        attempts: 0,
        nextAttemptAt,
      };
      state.deliveries = state.deliveries.map((candidate) =>
        candidate.id === deliveryId ? requeued : candidate,
      );
      return requeued;
    },
  };
  return state;
}

function service(repo: WebhookAdminRepository, secretValue = "whsec_generated") {
  return createWebhookService({
    repository: repo,
    keyProvider: localMasterKeyProvider(MASTER_KEY),
    now: () => NOW,
    generateSecret: () => secretValue,
    newId: () => "dddddddd-0000-4000-8000-000000000001",
    secretOverlapSeconds: 3_600,
    // These tests exercise the URL-shape policy (`assertDeliveryUrl`), not
    // DNS resolution, and register endpoints at fictitious `.example` hosts a
    // real lookup would refuse to resolve at all -- `address-policy.test.ts`
    // covers `assertPublicAddress` itself.
    allowLoopbackHttp: true,
    checkAddress: async () => {},
  });
}

describe("createEndpoint", () => {
  test("returns the signing secret exactly once, encrypted at rest", async () => {
    const repo = repository();

    const created = await service(repo, "whsec_first").createEndpoint(PROJECT, {
      url: "https://consumer.example/hooks/timbre",
      description: "primary",
    });

    expect(created.secret).toBe("whsec_first");
    expect(created.endpoint.url).toBe("https://consumer.example/hooks/timbre");
    expect(created.endpoint.description).toBe("primary");
    expect(repo.secrets).toHaveLength(1);
    // Persisted as an AES-GCM envelope, not as the plaintext.
    const stored = repo.secrets[0]!.secret;
    expect(new TextDecoder().decode(stored)).not.toContain("whsec_first");
    expect(
      new TextDecoder().decode(await decryptCertificate(stored, MASTER_KEY)),
    ).toBe("whsec_first");
  });

  test("listing an endpoint never exposes a secret", async () => {
    const repo = repository([endpointRecord()]);

    const listed = await service(repo).listEndpoints(PROJECT);

    expect(listed).toEqual([endpointRecord()]);
    expect(JSON.stringify(listed)).not.toContain("whsec");
  });

  test("only lists the authenticated project's endpoints", async () => {
    const repo = repository([
      endpointRecord(),
      endpointRecord({ id: "other", projectId: OTHER_PROJECT }),
    ]);

    const listed = await service(repo).listEndpoints(PROJECT);

    expect(listed.map((endpoint) => endpoint.id)).toEqual([ENDPOINT]);
  });

  test("rejects a plaintext, credentialed, or non-HTTP destination", async () => {
    const repo = repository();
    const subject = service(repo);

    for (const url of [
      "http://consumer.example/hook",
      "ftp://consumer.example/hook",
      "https://user:pass@consumer.example/hook",
      "not-a-url",
    ]) {
      await expect(subject.createEndpoint(PROJECT, { url })).rejects.toThrow(
        WebhookServiceError,
      );
    }
    expect(repo.endpoints).toEqual([]);
  });

  test("allows a plaintext loopback destination for local development", async () => {
    const repo = repository();

    const created = await service(repo).createEndpoint(PROJECT, {
      url: "http://127.0.0.1:9000/hook",
    });

    expect(created.endpoint.url).toBe("http://127.0.0.1:9000/hook");
  });

  test("allows a plaintext destination addressed to the Docker host", async () => {
    const repo = repository();

    const created = await service(repo).createEndpoint(PROJECT, {
      url: "http://host.docker.internal:9000/hook",
    });

    expect(created.endpoint.url).toBe("http://host.docker.internal:9000/hook");
  });

  test("maps a duplicate URL for the same project to a typed conflict", async () => {
    const repo = repository([endpointRecord()]);

    await expect(
      service(repo).createEndpoint(PROJECT, {
        url: "https://consumer.example/hooks/timbre",
      }),
    ).rejects.toMatchObject({ code: "duplicate_endpoint" });
  });
});

describe("rotateSecret", () => {
  test("inserts the new generation and expires the previous one after an overlap", async () => {
    const repo = repository([endpointRecord()]);

    const rotated = await service(repo, "whsec_second").rotateSecret(
      PROJECT,
      ENDPOINT,
    );

    expect(rotated.secret).toBe("whsec_second");
    // The previous generation keeps signing until the overlap lapses, so a
    // consumer can roll the new secret out without a coordinated deploy.
    expect(rotated.previousSecretsExpireAt).toEqual(
      new Date(NOW.getTime() + 3_600_000),
    );
    expect(repo.expirations).toEqual([
      { endpointId: ENDPOINT, expiresAt: new Date(NOW.getTime() + 3_600_000) },
    ]);
    expect(repo.secrets).toHaveLength(1);
  });

  test("honours an explicit overlap window", async () => {
    const repo = repository([endpointRecord()]);

    const rotated = await service(repo).rotateSecret(PROJECT, ENDPOINT, {
      overlapSeconds: 0,
    });

    // Zero overlap is a deliberate immediate cutover.
    expect(rotated.previousSecretsExpireAt).toEqual(NOW);
  });

  test("refuses to rotate another project's endpoint", async () => {
    const repo = repository([endpointRecord({ projectId: OTHER_PROJECT })]);

    await expect(
      service(repo).rotateSecret(PROJECT, ENDPOINT),
    ).rejects.toMatchObject({ code: "endpoint_not_found" });
    expect(repo.secrets).toEqual([]);
  });
});

describe("disableEndpoint", () => {
  test("deactivates the endpoint so the outbox stops fanning out to it", async () => {
    const repo = repository([endpointRecord()]);

    const disabled = await service(repo).disableEndpoint(PROJECT, ENDPOINT);

    expect(disabled.active).toBe(false);
    expect(disabled.disabledAt).toEqual(NOW);
  });

  test("refuses to disable another project's endpoint", async () => {
    const repo = repository([endpointRecord({ projectId: OTHER_PROJECT })]);

    await expect(
      service(repo).disableEndpoint(PROJECT, ENDPOINT),
    ).rejects.toMatchObject({ code: "endpoint_not_found" });
  });
});

describe("sendTestDelivery", () => {
  test("enqueues a signed test payload with no invoice attached", async () => {
    const repo = repository([endpointRecord()]);

    const delivery = await service(repo).sendTestDelivery(PROJECT, ENDPOINT);

    expect(delivery.id).toBe("dddddddd-0000-4000-8000-000000000001");
    expect(repo.testDeliveries).toHaveLength(1);
    const enqueued = repo.testDeliveries[0]!;
    expect(enqueued.endpointId).toBe(ENDPOINT);
    expect(enqueued.eventType).toBe("webhook.test");
    const payload = JSON.parse(enqueued.payload);
    expect(payload.type).toBe("webhook.test");
    expect(payload.id).toBe(delivery.id);
    expect(payload.data.endpointId).toBe(ENDPOINT);
  });

  test("refuses to test a disabled endpoint", async () => {
    const repo = repository([endpointRecord({ active: false })]);

    await expect(
      service(repo).sendTestDelivery(PROJECT, ENDPOINT),
    ).rejects.toMatchObject({ code: "endpoint_disabled" });
    expect(repo.testDeliveries).toEqual([]);
  });
});

describe("listDeliveries", () => {
  test("scopes delivery evidence to the project and passes the filter through", async () => {
    const repo = repository([endpointRecord()]);

    await service(repo).listDeliveries(PROJECT, {
      invoiceId: "11111111-1111-4111-8111-111111111111",
      status: "failed",
      limit: 25,
    });

    expect(repo.deliveryQueries).toEqual([
      {
        projectId: PROJECT,
        filter: {
          invoiceId: "11111111-1111-4111-8111-111111111111",
          status: "failed",
          limit: 25,
        },
      },
    ]);
  });
});

describe("redeliver", () => {
  const DELIVERY = "dddddddd-0000-4000-8000-0000000000ff";

  function failedDelivery(
    overrides: Partial<WebhookDeliveryRecord> = {},
  ): WebhookDeliveryRecord {
    return {
      id: DELIVERY,
      endpointId: ENDPOINT,
      invoiceId: "11111111-1111-4111-8111-111111111111",
      eventType: "invoice.accepted",
      status: "failed",
      attempts: 8,
      nextAttemptAt: new Date("2026-07-24T00:00:00.000Z"),
      lastStatusCode: 503,
      lastResponseSample: "down",
      lastError: null,
      lastDurationMs: 120,
      deliveredAt: null,
      createdAt: new Date("2026-07-20T00:00:00.000Z"),
      ...overrides,
    };
  }

  test("puts a failed delivery back in the outbox with a fresh retry budget, due now", async () => {
    const repo = repository([endpointRecord()], [failedDelivery()]);

    const requeued = await service(repo).redeliver(PROJECT, DELIVERY);

    expect(requeued).toMatchObject({
      id: DELIVERY,
      status: "pending",
      attempts: 0,
      nextAttemptAt: NOW,
    });
    expect(repo.deliveries[0]!.status).toBe("pending");
  });

  test("refuses a delivery that has not failed", async () => {
    for (const status of ["pending", "delivered"] as const) {
      const repo = repository(
        [endpointRecord()],
        [failedDelivery({ status })],
      );

      await expect(
        service(repo).redeliver(PROJECT, DELIVERY),
      ).rejects.toMatchObject({ code: "delivery_not_failed" });
      expect(repo.deliveries[0]!.status).toBe(status);
    }
  });

  test("refuses when the endpoint is disabled, since the worker would never send it", async () => {
    const repo = repository(
      [endpointRecord({ active: false })],
      [failedDelivery()],
    );

    await expect(
      service(repo).redeliver(PROJECT, DELIVERY),
    ).rejects.toMatchObject({ code: "endpoint_disabled" });
    expect(repo.deliveries[0]!.status).toBe("failed");
  });

  test("another project's delivery is indistinguishable from a missing one", async () => {
    const repo = repository(
      [endpointRecord({ projectId: OTHER_PROJECT })],
      [failedDelivery()],
    );

    await expect(
      service(repo).redeliver(PROJECT, DELIVERY),
    ).rejects.toMatchObject({ code: "delivery_not_found" });
  });
});
