import { describe, expect, test } from "bun:test";
import { loadConfig } from "../config";
import {
  HaciendaAuthenticationError,
  HaciendaFiscalRejectionError,
  HaciendaProtocolError,
  HaciendaRateLimitError,
  HaciendaTransportError,
  HaciendaValidationError,
} from "./errors";
import {
  createFakeReceptionServer,
  documentNotFound,
  documentStatus,
  networkFailure,
  rateLimited,
  serverError,
  submissionAccepted,
  unauthorized,
  validationError,
} from "./fake-server";
import {
  resolveHaciendaReceptionEndpoints,
  type HaciendaEnvironment,
  type HaciendaReceptionEndpoint,
} from "./config";
import {
  createHaciendaReceptionClient,
  requireAccepted,
  type ReceptionSubmitRequest,
} from "./reception-client";

const SANDBOX_BASE_URL = "https://fake-reception.test/recepcion/v1/recepcion/";
const PRODUCTION_BASE_URL =
  "https://fake-reception.test/production/recepcion/v1/recepcion/";

const ENDPOINTS: Record<HaciendaEnvironment, HaciendaReceptionEndpoint> = {
  sandbox: { baseUrl: SANDBOX_BASE_URL },
  production: { baseUrl: PRODUCTION_BASE_URL },
};

// 50-char clave, assembled the same way the allocator builds it.
const CLAVE =
  "506" + "240726" + "003101123456" + "00100001010000000001" + "1" + "12345678";
const FECHA = "2026-07-24T10:15:00-06:00";
const ACCESS_TOKEN = "bearer-access-token-abc123";
const SIGNED_XML =
  '<?xml version="1.0" encoding="UTF-8"?><FacturaElectronica><Clave>x</Clave></FacturaElectronica>';

function submitRequest(
  overrides: Partial<ReceptionSubmitRequest> = {},
): ReceptionSubmitRequest {
  return {
    environment: "sandbox",
    accessToken: ACCESS_TOKEN,
    clave: CLAVE,
    fecha: FECHA,
    emisor: { tipoIdentificacion: "02", numeroIdentificacion: "3101123456" },
    signedXml: SIGNED_XML,
    ...overrides,
  };
}

function parseBody(body: string | undefined): Record<string, unknown> {
  return JSON.parse(body ?? "{}") as Record<string, unknown>;
}

function decodeUtf8(bytes: Uint8Array | undefined): string {
  return new TextDecoder().decode(bytes ?? new Uint8Array());
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to reject, but it resolved");
}

describe("createHaciendaReceptionClient", () => {
  describe("submission envelope", () => {
    test("POSTs the official JSON envelope to the environment's base URL", async () => {
      const server = createFakeReceptionServer({
        post: submissionAccepted(`${SANDBOX_BASE_URL}${CLAVE}`),
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      await client.submit(submitRequest());

      expect(CLAVE).toHaveLength(50);
      expect(server.calls).toHaveLength(1);
      const request = server.calls[0];
      expect(request?.method).toBe("POST");
      expect(request?.url).toBe(SANDBOX_BASE_URL);
      expect(request?.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
      expect(request?.headers["content-type"]).toBe("application/json");

      const body = parseBody(request?.body);
      expect(body.clave).toBe(CLAVE);
      expect(body.fecha).toBe(FECHA);
      expect(body.emisor).toEqual({
        tipoIdentificacion: "02",
        numeroIdentificacion: "3101123456",
      });
    });

    test("base64-encodes the signed XML into comprobanteXml", async () => {
      const server = createFakeReceptionServer({ post: submissionAccepted() });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      await client.submit(submitRequest());

      const body = parseBody(server.calls[0]?.body);
      expect(typeof body.comprobanteXml).toBe("string");
      expect(
        Buffer.from(body.comprobanteXml as string, "base64").toString("utf8"),
      ).toBe(SIGNED_XML);
    });

    test("base64-encodes signed XML supplied as raw bytes without re-encoding it", async () => {
      const bytes = new TextEncoder().encode(SIGNED_XML);
      const server = createFakeReceptionServer({ post: submissionAccepted() });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      await client.submit(submitRequest({ signedXml: bytes }));

      const body = parseBody(server.calls[0]?.body);
      expect(body.comprobanteXml).toBe(Buffer.from(bytes).toString("base64"));
    });

    test("includes receptor when the invoice has an identified receiver", async () => {
      const server = createFakeReceptionServer({ post: submissionAccepted() });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      await client.submit(
        submitRequest({
          receptor: {
            tipoIdentificacion: "01",
            numeroIdentificacion: "108640000",
          },
        }),
      );

      const body = parseBody(server.calls[0]?.body);
      expect(body.receptor).toEqual({
        tipoIdentificacion: "01",
        numeroIdentificacion: "108640000",
      });
    });

    test("omits receptor entirely (never an empty object) for anonymous receivers", async () => {
      const server = createFakeReceptionServer({ post: submissionAccepted() });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      await client.submit(submitRequest());

      const body = parseBody(server.calls[0]?.body);
      expect("receptor" in body).toBe(false);
      expect(server.calls[0]?.body).not.toContain("receptor");
    });

    test("never sends a callbackUrl field", async () => {
      const server = createFakeReceptionServer({ post: submissionAccepted() });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      await client.submit(submitRequest());

      const body = parseBody(server.calls[0]?.body);
      expect("callbackUrl" in body).toBe(false);
      expect(server.calls[0]?.body).not.toContain("callbackUrl");
    });

    test("submits to the production base URL for the production environment", async () => {
      const server = createFakeReceptionServer({ post: submissionAccepted() });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      await client.submit(submitRequest({ environment: "production" }));

      expect(server.calls[0]?.url).toBe(PRODUCTION_BASE_URL);
    });
  });

  describe("HTTP 201 success", () => {
    test("returns the Location header as the queryable resource reference", async () => {
      const location = `${SANDBOX_BASE_URL}${CLAVE}`;
      const server = createFakeReceptionServer({
        post: submissionAccepted(location),
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const result = await client.submit(submitRequest());

      expect(result.outcome).toBe("submitted");
      expect(result.location).toBe(location);
      expect(result.recovered).toBe(false);
      // A 201 is "submitted, fiscal status unknown" -- never a terminal outcome.
      expect(result.status).toBeUndefined();
    });

    test("still reports a successful submission when Location is absent", async () => {
      const server = createFakeReceptionServer({ post: submissionAccepted() });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const result = await client.submit(submitRequest());

      expect(result.outcome).toBe("submitted");
      expect(result.location).toBeUndefined();
    });
  });

  describe("submission error classification", () => {
    test("classifies 400 as a non-retryable validation error, distinct from a fiscal rejection", async () => {
      const server = createFakeReceptionServer({ post: validationError() });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const error = await captureError(client.submit(submitRequest()));

      expect(error).toBeInstanceOf(HaciendaValidationError);
      expect(error).not.toBeInstanceOf(HaciendaFiscalRejectionError);
      const validation = error as HaciendaValidationError;
      expect(validation.retryable).toBe(false);
      expect(validation.status).toBe(400);
      expect(validation.clave).toBe(CLAVE);
      expect(validation.detail).toContain("no cumple con el formato requerido");
    });

    // The API page documents X-Error-Cause as the carrier of the rejection
    // reason; Hacienda sometimes puts everything there and leaves the body
    // empty, so the client must surface it.
    test("surfaces a documented X-Error-Cause header in a 400's detail", async () => {
      const server = createFakeReceptionServer({
        post: {
          status: 400,
          headers: {
            "x-error-cause":
              "El comprobante con la Clave [50624072600310112345600100001010000000001112345678] ya fue recibido.",
          },
          body: "",
        },
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const error = await captureError(client.submit(submitRequest()));
      expect(error).toBeInstanceOf(HaciendaValidationError);
      expect((error as HaciendaValidationError).detail).toContain(
        "ya fue recibido",
      );
    });

    test("classifies 401 as a distinctly-typed retryable authentication error", async () => {
      const server = createFakeReceptionServer({ post: unauthorized() });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const error = await captureError(client.submit(submitRequest()));

      expect(error).toBeInstanceOf(HaciendaAuthenticationError);
      expect((error as HaciendaAuthenticationError).retryable).toBe(true);
      expect((error as HaciendaAuthenticationError).status).toBe(401);
    });

    test("classifies 429 as a retryable rate-limit error carrying Retry-After", async () => {
      const server = createFakeReceptionServer({
        post: rateLimited({ retryAfter: "30" }),
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const error = await captureError(client.submit(submitRequest()));

      expect(error).toBeInstanceOf(HaciendaRateLimitError);
      const limited = error as HaciendaRateLimitError;
      expect(limited.retryable).toBe(true);
      expect(limited.status).toBe(429);
      expect(limited.retryAfterSeconds).toBe(30);
      expect(limited.retryAfter).toBe("30");
    });

    test("tolerates a 429 without a Retry-After header", async () => {
      const server = createFakeReceptionServer({ post: rateLimited() });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const error = await captureError(client.submit(submitRequest()));

      expect(error).toBeInstanceOf(HaciendaRateLimitError);
      expect((error as HaciendaRateLimitError).retryAfterSeconds).toBeUndefined();
      expect((error as HaciendaRateLimitError).retryAfter).toBeUndefined();
    });

    test("tolerates a non-numeric Retry-After value", async () => {
      const server = createFakeReceptionServer({
        post: rateLimited({ retryAfter: "Wed, 24 Jul 2026 16:20:00 GMT" }),
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const error = await captureError(client.submit(submitRequest()));

      expect(error).toBeInstanceOf(HaciendaRateLimitError);
      expect((error as HaciendaRateLimitError).retryAfterSeconds).toBeUndefined();
      expect((error as HaciendaRateLimitError).retryAfter).toBe(
        "Wed, 24 Jul 2026 16:20:00 GMT",
      );
    });

    test("never leaks the bearer token, even when Hacienda echoes it back", async () => {
      const server = createFakeReceptionServer({
        post: validationError(
          JSON.stringify({
            "mensaje-error": `rejected request with Authorization: Bearer ${ACCESS_TOKEN}`,
          }),
        ),
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const error = await captureError(client.submit(submitRequest()));

      const validation = error as HaciendaValidationError;
      expect(validation.message).not.toContain(ACCESS_TOKEN);
      expect(validation.detail ?? "").not.toContain(ACCESS_TOKEN);
      expect(validation.message).toContain("[REDACTED]");
    });

    test("redacts the bearer token from a transport-level failure message", async () => {
      const server = createFakeReceptionServer({
        get: networkFailure(`TLS failure sending Bearer ${ACCESS_TOKEN}`),
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const error = await captureError(
        client.queryByKey({
          environment: "sandbox",
          accessToken: ACCESS_TOKEN,
          clave: CLAVE,
        }),
      );

      expect(error).toBeInstanceOf(HaciendaTransportError);
      expect((error as HaciendaTransportError).message).not.toContain(
        ACCESS_TOKEN,
      );
      expect((error as HaciendaTransportError).message).toContain("[REDACTED]");
    });

    test("does not query by key after an unambiguous rejection (400/401/429)", async () => {
      const server = createFakeReceptionServer({ post: unauthorized() });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      await captureError(client.submit(submitRequest()));

      expect(server.gets()).toHaveLength(0);
      expect(server.posts()).toHaveLength(1);
    });
  });

  describe("ambiguous submission recovery (query before any re-POST)", () => {
    test("queries by key after a 5xx and never re-POSTs when Hacienda already holds the document", async () => {
      const server = createFakeReceptionServer({
        post: [serverError(503)],
        get: [documentStatus({ clave: CLAVE, indEstado: "procesando" })],
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const result = await client.submit(submitRequest());

      expect(server.calls.map((call) => call.method)).toEqual(["POST", "GET"]);
      expect(server.posts()).toHaveLength(1);
      expect(result.outcome).toBe("already-submitted");
      expect(result.recovered).toBe(true);
      expect(result.status?.state).toBe("procesando");
      expect(result.status?.terminal).toBe(false);
    });

    test("queries by key after a network failure and surfaces an already-terminal status", async () => {
      const responseXml = "<MensajeHacienda><Estado>1</Estado></MensajeHacienda>";
      const server = createFakeReceptionServer({
        post: [networkFailure("ECONNRESET")],
        get: [
          documentStatus({
            clave: CLAVE,
            indEstado: "aceptado",
            responseXml,
          }),
        ],
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const result = await client.submit(submitRequest());

      expect(server.posts()).toHaveLength(1);
      expect(result.outcome).toBe("already-submitted");
      expect(result.status?.state).toBe("aceptado");
      expect(result.status?.terminal).toBe(true);
      expect(decodeUtf8(result.status?.responseXml)).toBe(responseXml);
    });

    test("queries by key after a request timeout", async () => {
      const server = createFakeReceptionServer({
        post: ["hang"],
        get: [documentStatus({ clave: CLAVE, indEstado: "recibido" })],
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
        timeoutMs: 20,
      });

      const result = await client.submit(submitRequest());

      expect(server.calls.map((call) => call.method)).toEqual(["POST", "GET"]);
      expect(result.outcome).toBe("already-submitted");
      expect(result.status?.state).toBe("recibido");
    });

    test("re-POSTs only after the query confirms Hacienda never received the document", async () => {
      const server = createFakeReceptionServer({
        post: [serverError(502), submissionAccepted(`${SANDBOX_BASE_URL}${CLAVE}`)],
        get: [documentNotFound()],
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const result = await client.submit(submitRequest());

      expect(server.calls.map((call) => call.method)).toEqual([
        "POST",
        "GET",
        "POST",
      ]);
      expect(result.outcome).toBe("submitted");
      expect(result.recovered).toBe(true);
      expect(result.location).toBe(`${SANDBOX_BASE_URL}${CLAVE}`);
    });

    test("never re-POSTs when the recovery query itself fails: the submission stays ambiguous", async () => {
      const server = createFakeReceptionServer({
        post: [serverError(500)],
        get: [serverError(500)],
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const error = await captureError(client.submit(submitRequest()));

      expect(server.posts()).toHaveLength(1);
      expect(server.gets()).toHaveLength(1);
      expect(error).toBeInstanceOf(HaciendaTransportError);
      const transport = error as HaciendaTransportError;
      expect(transport.retryable).toBe(true);
      expect(transport.ambiguousSubmission).toBe(true);
    });

    test("a later submit() for a clave left ambiguous queries first instead of POSTing blind", async () => {
      const server = createFakeReceptionServer({
        post: [serverError(500)],
        get: [
          serverError(500),
          documentStatus({ clave: CLAVE, indEstado: "procesando" }),
        ],
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      await captureError(client.submit(submitRequest()));
      const result = await client.submit(submitRequest());

      // Second submit() starts with a GET, not a POST -- and finding the
      // document means no second POST is ever made.
      expect(server.calls.map((call) => call.method)).toEqual([
        "POST",
        "GET",
        "GET",
      ]);
      expect(result.outcome).toBe("already-submitted");
      expect(result.recovered).toBe(true);
    });

    test("a later submit() re-POSTs once the query confirms the document is still unknown to Hacienda", async () => {
      const server = createFakeReceptionServer({
        post: [serverError(500), submissionAccepted()],
        get: [serverError(500), documentNotFound()],
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      await captureError(client.submit(submitRequest()));
      const result = await client.submit(submitRequest());

      expect(server.calls.map((call) => call.method)).toEqual([
        "POST",
        "GET",
        "GET",
        "POST",
      ]);
      expect(result.outcome).toBe("submitted");
    });

    test("an unrelated clave is unaffected by another clave's pending ambiguity", async () => {
      const otherClave = `${CLAVE.slice(0, 49)}9`;
      const server = createFakeReceptionServer({
        post: [serverError(500), submissionAccepted()],
        get: [serverError(500)],
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      await captureError(client.submit(submitRequest()));
      const result = await client.submit(submitRequest({ clave: otherClave }));

      expect(server.calls.map((call) => call.method)).toEqual([
        "POST",
        "GET",
        "POST",
      ]);
      expect(result.outcome).toBe("submitted");
    });
  });

  describe("query by key", () => {
    test("GETs the base URL concatenated directly with the 50-char clave", async () => {
      const server = createFakeReceptionServer({
        get: documentStatus({ clave: CLAVE, indEstado: "recibido" }),
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      await client.queryByKey({
        environment: "sandbox",
        accessToken: ACCESS_TOKEN,
        clave: CLAVE,
      });

      const request = server.calls[0];
      expect(request?.method).toBe("GET");
      // The API page documents the query URL with a trailing slash after the
      // clave (it is the shape of the submission's Location URL).
      expect(request?.url).toBe(`${SANDBOX_BASE_URL}${CLAVE}/`);
      expect(request?.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
      expect(request?.body).toBeUndefined();
    });

    test("reports recibido as a found, non-terminal state", async () => {
      const server = createFakeReceptionServer({
        get: documentStatus({
          clave: CLAVE,
          fecha: FECHA,
          indEstado: "recibido",
        }),
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const result = await client.queryByKey({
        environment: "sandbox",
        accessToken: ACCESS_TOKEN,
        clave: CLAVE,
      });

      expect(result.found).toBe(true);
      if (!result.found) throw new Error("unreachable");
      expect(result.status.state).toBe("recibido");
      expect(result.status.terminal).toBe(false);
      expect(result.status.clave).toBe(CLAVE);
      expect(result.status.fecha).toBe(FECHA);
      expect(result.status.responseXml).toBeUndefined();
    });

    // Enumerated by the API page alongside the four classic states, but with
    // no documented finality. It must parse (a query returning it is a
    // successful query), never count as terminal, and never be mistaken for
    // an acceptance.
    test("reports error as a found, non-terminal state", async () => {
      const server = createFakeReceptionServer({
        get: documentStatus({ clave: CLAVE, indEstado: "error" }),
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const result = await client.queryByKey({
        environment: "sandbox",
        accessToken: ACCESS_TOKEN,
        clave: CLAVE,
      });

      expect(result.found).toBe(true);
      if (!result.found) throw new Error("unreachable");
      expect(result.status.state).toBe("error");
      expect(result.status.terminal).toBe(false);
    });

    test("requireAccepted refuses an error state distinctly", async () => {
      const server = createFakeReceptionServer({
        get: documentStatus({ clave: CLAVE, indEstado: "error" }),
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });
      const result = await client.queryByKey({
        environment: "sandbox",
        accessToken: ACCESS_TOKEN,
        clave: CLAVE,
      });
      if (!result.found) throw new Error("unreachable");

      const error = await captureError(
        (async () => requireAccepted(result.status))(),
      );
      expect(error).toBeInstanceOf(HaciendaProtocolError);
      expect((error as Error).message).toContain('ind-estado "error"');
    });

    test("reports procesando as a found, non-terminal state", async () => {
      const server = createFakeReceptionServer({
        get: documentStatus({ clave: CLAVE, indEstado: "procesando" }),
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const result = await client.queryByKey({
        environment: "sandbox",
        accessToken: ACCESS_TOKEN,
        clave: CLAVE,
      });

      if (!result.found) throw new Error("expected the document to be found");
      expect(result.status.state).toBe("procesando");
      expect(result.status.terminal).toBe(false);
    });

    test("reports aceptado as terminal success and decodes the response XML", async () => {
      const responseXml =
        '<MensajeHacienda><Clave>x</Clave><Mensaje>1</Mensaje></MensajeHacienda>';
      const server = createFakeReceptionServer({
        get: documentStatus({
          clave: CLAVE,
          indEstado: "aceptado",
          responseXml,
        }),
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const result = await client.queryByKey({
        environment: "sandbox",
        accessToken: ACCESS_TOKEN,
        clave: CLAVE,
      });

      if (!result.found) throw new Error("expected the document to be found");
      expect(result.status.state).toBe("aceptado");
      expect(result.status.terminal).toBe(true);
      expect(decodeUtf8(result.status.responseXml)).toBe(responseXml);
      expect(requireAccepted(result.status).clave).toBe(CLAVE);
      expect(decodeUtf8(requireAccepted(result.status).responseXml)).toBe(
        responseXml,
      );
    });

    test("reports rechazado as a terminal, never-retryable fiscal rejection carrying the response XML", async () => {
      const responseXml =
        "<MensajeHacienda><Mensaje>3</Mensaje><DetalleMensaje>La firma no es valida</DetalleMensaje></MensajeHacienda>";
      const server = createFakeReceptionServer({
        get: documentStatus({
          clave: CLAVE,
          indEstado: "rechazado",
          responseXml,
        }),
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const result = await client.queryByKey({
        environment: "sandbox",
        accessToken: ACCESS_TOKEN,
        clave: CLAVE,
      });

      if (!result.found) throw new Error("expected the document to be found");
      expect(result.status.state).toBe("rechazado");
      expect(result.status.terminal).toBe(true);
      expect(decodeUtf8(result.status.responseXml)).toBe(responseXml);

      let rejection: unknown;
      try {
        requireAccepted(result.status);
      } catch (error) {
        rejection = error;
      }
      expect(rejection).toBeInstanceOf(HaciendaFiscalRejectionError);
      const rejected = rejection as HaciendaFiscalRejectionError;
      expect(rejected.retryable).toBe(false);
      expect(rejected.state).toBe("rechazado");
      expect(rejected.clave).toBe(CLAVE);
      expect(decodeUtf8(rejected.responseXml)).toBe(responseXml);
      // A fiscal rejection is not a transport/auth/server problem.
      expect(rejected).not.toBeInstanceOf(HaciendaTransportError);
      expect(rejected).not.toBeInstanceOf(HaciendaValidationError);
    });

    test("requireAccepted refuses to treat a non-terminal state as an outcome", () => {
      expect(() =>
        requireAccepted({
          clave: CLAVE,
          fecha: undefined,
          state: "procesando",
          terminal: false,
          responseXml: undefined,
        }),
      ).toThrow(HaciendaProtocolError);
    });

    test("reports a 404 as a definitive 'Hacienda has no record of this clave'", async () => {
      const server = createFakeReceptionServer({ get: documentNotFound() });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const result = await client.queryByKey({
        environment: "sandbox",
        accessToken: ACCESS_TOKEN,
        clave: CLAVE,
      });

      expect(result.found).toBe(false);
      expect(result.clave).toBe(CLAVE);
    });

    test("classifies query failures with the same typed errors as submission", async () => {
      const client401 = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: createFakeReceptionServer({ get: unauthorized() }).fetch,
      });
      const client429 = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: createFakeReceptionServer({
          get: rateLimited({ retryAfter: "5" }),
        }).fetch,
      });
      const client500 = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: createFakeReceptionServer({ get: serverError(503) }).fetch,
      });
      const query = { environment: "sandbox", accessToken: ACCESS_TOKEN, clave: CLAVE } as const;

      expect(await captureError(client401.queryByKey(query))).toBeInstanceOf(
        HaciendaAuthenticationError,
      );
      expect(await captureError(client429.queryByKey(query))).toBeInstanceOf(
        HaciendaRateLimitError,
      );
      const transport = await captureError(client500.queryByKey(query));
      expect(transport).toBeInstanceOf(HaciendaTransportError);
      // A failed *query* says nothing about a submission, so it is not itself
      // flagged as an ambiguous submission.
      expect((transport as HaciendaTransportError).ambiguousSubmission).toBe(
        false,
      );
    });

    test("rejects an unknown ind-estado as a protocol error rather than guessing", async () => {
      const server = createFakeReceptionServer({
        get: documentStatus({ clave: CLAVE, indEstado: "en_tramite" }),
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const error = await captureError(
        client.queryByKey({
          environment: "sandbox",
          accessToken: ACCESS_TOKEN,
          clave: CLAVE,
        }),
      );

      expect(error).toBeInstanceOf(HaciendaProtocolError);
      expect((error as HaciendaProtocolError).retryable).toBe(false);
    });

    test("rejects a non-JSON query response as a protocol error", async () => {
      const server = createFakeReceptionServer({
        get: { status: 200, headers: {}, body: "<html>gateway</html>" },
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      expect(
        await captureError(
          client.queryByKey({
            environment: "sandbox",
            accessToken: ACCESS_TOKEN,
            clave: CLAVE,
          }),
        ),
      ).toBeInstanceOf(HaciendaProtocolError);
    });

    test("rejects a respuesta-xml that is not valid base64", async () => {
      const server = createFakeReceptionServer({
        get: documentStatus({
          clave: CLAVE,
          indEstado: "aceptado",
          responseXmlBase64: "not base64 !!!",
        }),
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      expect(
        await captureError(
          client.queryByKey({
            environment: "sandbox",
            accessToken: ACCESS_TOKEN,
            clave: CLAVE,
          }),
        ),
      ).toBeInstanceOf(HaciendaProtocolError);
    });

    test("falls back to the requested clave when the response omits it", async () => {
      const server = createFakeReceptionServer({
        get: {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ "ind-estado": "procesando" }),
        },
      });
      const client = createHaciendaReceptionClient(ENDPOINTS, {
        fetch: server.fetch,
      });

      const result = await client.queryByKey({
        environment: "sandbox",
        accessToken: ACCESS_TOKEN,
        clave: CLAVE,
      });

      if (!result.found) throw new Error("expected the document to be found");
      expect(result.status.clave).toBe(CLAVE);
    });
  });
});

describe("resolveHaciendaReceptionEndpoints", () => {
  const baseEnvironment = {
    DATABASE_URL: "postgres://postgres:postgres@localhost:5432/timbre",
    REDIS_URL: "redis://localhost:6379",
    TIMBRE_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
  };

  test("maps each environment to its own configured base URL", () => {
    const endpoints = resolveHaciendaReceptionEndpoints(
      loadConfig(baseEnvironment),
    );

    expect(endpoints.sandbox.baseUrl).toBe(
      "https://api-sandbox.comprobanteselectronicos.go.cr/recepcion/v1/recepcion/",
    );
    expect(endpoints.production.baseUrl).toBe(
      "https://api.comprobanteselectronicos.go.cr/recepcion/v1/recepcion/",
    );
  });

  test("normalizes a configured base URL that is missing its trailing slash", () => {
    const endpoints = resolveHaciendaReceptionEndpoints(
      loadConfig({
        ...baseEnvironment,
        HACIENDA_RECEPTION_SANDBOX_BASE_URL:
          "https://fake-reception.test/recepcion/v1/recepcion",
      }),
    );

    expect(endpoints.sandbox.baseUrl).toBe(
      "https://fake-reception.test/recepcion/v1/recepcion/",
    );
  });
});
