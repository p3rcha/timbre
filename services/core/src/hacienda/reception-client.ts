import { z } from "zod";
import type {
  HaciendaEnvironment,
  HaciendaReceptionEndpoint,
} from "./config";
import {
  HaciendaAuthenticationError,
  HaciendaFiscalRejectionError,
  HaciendaProtocolError,
  HaciendaRateLimitError,
  HaciendaReceptionError,
  HaciendaTransportError,
  HaciendaValidationError,
  redactSecrets,
  truncateDetail,
} from "./errors";

/**
 * Client for Hacienda's reception API: submit a signed electronic document,
 * and query its fiscal state by clave.
 *
 * Scope (deliberate, mirroring `auth-client.ts`'s own scope note):
 * - This module exposes *primitives* only. The polling loop, its cadence and
 *   bounds, the invoice state machine, and retry scheduling belong to the invoice processor.
 * - It never talks to `HaciendaAuthClient`: callers pass an already
 *   obtained bearer access token as a plain string. After a
 *   {@link HaciendaAuthenticationError} the caller is expected to call that
 *   client's `invalidate()` and retry with a fresh token.
 * - Endpoints come only from validated server configuration
 *   (`resolveHaciendaReceptionEndpoints`); nothing per-request can redirect a
 *   submission elsewhere.
 *
 * Verified wire contract:
 * - `POST {baseUrl}` with `Authorization: Bearer …`, `Content-Type:
 *   application/json` and the envelope built by {@link buildSubmissionEnvelope}
 *   (`comprobanteXml` is base64 of the final signed XML bytes; `receptor` and
 *   `callbackUrl` are OMITTED entirely rather than sent empty). Success is
 *   HTTP 201 with a `Location` header and no useful body -- "submitted, fiscal
 *   status not yet known", never a terminal outcome.
 * - `GET {baseUrl}{clave}/` (the shape of the `Location` URL the API page
 *   documents, trailing slash included) returns `ind-estado`
 *   (`recibido`/`procesando`/`aceptado`/`rechazado`/`error`) and, once
 *   terminal, a base64 `respuesta-xml` holding Hacienda's own signed response
 *   document.
 *
 * ## Ambiguous submissions (the core correctness rule)
 *
 * A 5xx, a network failure or a timeout on the POST leaves it UNKNOWN whether
 * Hacienda received the document. Re-POSTing blind risks a duplicate fiscal
 * submission, so this client never does it. Instead {@link submit}:
 *
 *   1. POSTs;
 *   2. on an ambiguous failure, records the clave as ambiguous and queries by
 *      key;
 *   3. if the query finds the document in ANY state (even `procesando`), it
 *      returns `already-submitted` and never re-POSTs;
 *   4. only when the query definitively answers "no record of this clave"
 *      (HTTP 404) does it make exactly one confirmed-safe re-POST;
 *   5. if the query itself fails, the clave stays flagged ambiguous, the error
 *      is surfaced with `ambiguousSubmission: true`, and no re-POST happens.
 *
 * The flag survives across calls on the same client instance: a later
 * `submit()` for a clave with an unresolved ambiguity begins with a query
 * instead of a POST. That makes the "query before any re-POST" ordering
 * structural rather than a convention a caller could forget.
 */

/** Minimal HTTP response shape this module needs -- a real `fetch` `Response` satisfies it. */
export interface ReceptionHttpResponse {
  status: number;
  /** Case-insensitive header lookup, exactly like `Headers.get`. */
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export interface ReceptionRequestInit {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string | undefined;
}

/**
 * Injected HTTP transport, mirroring `auth-client.ts`'s `HaciendaFetch` and
 * `registry-client.ts`'s `RegistryHttpClient` DI convention. Tests inject
 * `hacienda/fake-server.ts`; production defaults to the global `fetch`.
 */
export type ReceptionFetch = (
  url: string,
  init: ReceptionRequestInit,
) => Promise<ReceptionHttpResponse>;

const defaultFetch: ReceptionFetch = (url, init) =>
  init.body === undefined
    ? fetch(url, { method: init.method, headers: init.headers })
    : fetch(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
      });

/** Issuer/receiver identification pair as the reception envelope expects it. */
export interface ReceptionParty {
  tipoIdentificacion: string;
  numeroIdentificacion: string;
}

export interface ReceptionSubmitRequest {
  environment: HaciendaEnvironment;
  /** Bearer access token obtained by the caller from the auth client. */
  accessToken: string;
  /** The document's 50-char clave (the allocator). */
  clave: string;
  /** `FechaEmision` -- the same instant used to number and sign the document. */
  fecha: string;
  emisor: ReceptionParty;
  /** Omitted from the envelope entirely when absent (anonymous receiver). */
  receptor?: ReceptionParty | undefined;
  /** The final, signed XML: a UTF-8 string (the signer) or raw bytes. */
  signedXml: string | Uint8Array;
}

export interface ReceptionQueryRequest {
  environment: HaciendaEnvironment;
  accessToken: string;
  clave: string;
}

/** Hacienda's `ind-estado` values. `recibido`/`procesando` are non-terminal.
 * `error` is enumerated by the API page but its finality is undocumented, so
 * it is parsed as a known state and never treated as terminal. */
export type ReceptionDocumentState =
  | "recibido"
  | "procesando"
  | "aceptado"
  | "rechazado"
  | "error";

const DOCUMENT_STATES: readonly ReceptionDocumentState[] = [
  "recibido",
  "procesando",
  "aceptado",
  "rechazado",
  "error",
];

const TERMINAL_STATES: readonly ReceptionDocumentState[] = [
  "aceptado",
  "rechazado",
];

export interface ReceptionStatus {
  clave: string;
  fecha: string | undefined;
  state: ReceptionDocumentState;
  /** True for `aceptado`/`rechazado`: Hacienda has made its final decision. */
  terminal: boolean;
  /**
   * Decoded `respuesta-xml` bytes (Hacienda's own signed response document),
   * present once a terminal state is reached. Returned as raw bytes so a
   * caller can persist it verbatim as an artifact; this module never parses or
   * schema-validates it.
   */
  responseXml: Uint8Array | undefined;
}

export type ReceptionQueryResult =
  | { found: true; clave: string; status: ReceptionStatus }
  | { found: false; clave: string };

export interface ReceptionSubmitResult {
  /**
   * `submitted` -- Hacienda accepted this call's POST for processing.
   * `already-submitted` -- an ambiguous POST was resolved by querying by key,
   * which found Hacienda already holds the document; no re-POST was made.
   */
  outcome: "submitted" | "already-submitted";
  /** `Location` header from the 201, when Hacienda supplied one. */
  location: string | undefined;
  /** Status observed by the recovery query, when one ran. */
  status: ReceptionStatus | undefined;
  /** True when this call went through ambiguity recovery. */
  recovered: boolean;
}

/** A document Hacienda has terminally accepted. */
export interface AcceptedDocument {
  clave: string;
  responseXml: Uint8Array | undefined;
}

export interface HaciendaReceptionClientOptions {
  /** Injected HTTP transport; defaults to the global `fetch`. */
  fetch?: ReceptionFetch;
  /**
   * Upper bound on a single request. A timeout is treated exactly like a
   * network failure: for a submission it is AMBIGUOUS (Hacienda may well have
   * received the document), so it triggers query-before-re-POST recovery.
   * Default 15s.
   */
  timeoutMs?: number;
}

export interface HaciendaReceptionClient {
  /**
   * Submit a signed document, transparently performing the
   * ambiguous-POST -> query-by-key -> conditional-re-POST recovery described
   * in this module's header.
   *
   * Throws {@link HaciendaValidationError} (400),
   * {@link HaciendaAuthenticationError} (401),
   * {@link HaciendaRateLimitError} (429), {@link HaciendaTransportError}
   * (5xx/network/timeout, possibly with `ambiguousSubmission: true`) or
   * {@link HaciendaProtocolError} (unexpected response shape).
   */
  submit(request: ReceptionSubmitRequest): Promise<ReceptionSubmitResult>;

  /**
   * Query one document's fiscal state. `{ found: false }` means Hacienda has
   * no record of the clave at all (HTTP 404) -- the only answer that makes a
   * re-submission safe. `rechazado` is returned as an ordinary (terminal)
   * result here, not an error: polling a rejected document is a successful
   * query. Use {@link requireAccepted} to convert a terminal state into an
   * acceptance or a typed, never-retryable rejection error.
   */
  queryByKey(request: ReceptionQueryRequest): Promise<ReceptionQueryResult>;
}

const DEFAULT_TIMEOUT_MS = 15_000;

class ReceptionTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`request timed out after ${timeoutMs}ms`);
    this.name = "ReceptionTimeoutError";
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ReceptionTimeoutError(timeoutMs));
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Base64 of the final signed document, whichever representation the caller holds. */
function encodeComprobante(signedXml: string | Uint8Array): string {
  return typeof signedXml === "string"
    ? Buffer.from(signedXml, "utf8").toString("base64")
    : Buffer.from(signedXml).toString("base64");
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

function decodeBase64(value: string): Uint8Array | undefined {
  const compact = value.replace(/\s+/g, "");
  if (compact.length === 0) {
    return undefined;
  }
  if (compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) {
    return undefined;
  }
  return new Uint8Array(Buffer.from(compact, "base64"));
}

/**
 * The exact submission envelope Hacienda documents. `receptor` and
 * `callbackUrl` follow the omit-don't-send-empty rule: `receptor` is left out
 * entirely for anonymous receivers, and `callbackUrl` is never sent at all
 * (Timbre does not use Hacienda-side callbacks; the webhook outbox builds Timbre's own
 * outbound webhooks independently).
 */
function buildSubmissionEnvelope(
  request: ReceptionSubmitRequest,
): Record<string, unknown> {
  return {
    clave: request.clave,
    fecha: request.fecha,
    emisor: {
      tipoIdentificacion: request.emisor.tipoIdentificacion,
      numeroIdentificacion: request.emisor.numeroIdentificacion,
    },
    ...(request.receptor === undefined
      ? {}
      : {
          receptor: {
            tipoIdentificacion: request.receptor.tipoIdentificacion,
            numeroIdentificacion: request.receptor.numeroIdentificacion,
          },
        }),
    comprobanteXml: encodeComprobante(request.signedXml),
  };
}

const statusResponseSchema = z.object({
  clave: z.string().optional(),
  fecha: z.string().optional(),
  "ind-estado": z.string(),
  "respuesta-xml": z.string().optional(),
});

type RequestOperation = "submission" | "query";

interface RequestContext {
  operation: RequestOperation;
  clave: string;
  accessToken: string;
  /** Whether a transport-level failure here leaves the submission ambiguous. */
  ambiguous: boolean;
}

function errorOptions(
  context: RequestContext,
  extra: { status?: number; detail?: string; cause?: unknown } = {},
): {
  clave: string;
  status: number | undefined;
  detail: string | undefined;
  cause: unknown;
} {
  return {
    clave: context.clave,
    status: extra.status,
    detail: extra.detail,
    cause: extra.cause,
  };
}

/**
 * The reception API documents an `X-Error-Cause` header on its failure
 * responses; Hacienda sometimes puts the whole explanation there and leaves
 * the body empty, so it leads the detail when present.
 */
function prependHeaderCause(
  cause: string | null,
  rawBody: string,
): string {
  return cause === null || cause.trim().length === 0
    ? rawBody
    : `${cause.trim()} :: ${rawBody}`;
}

/**
 * Map a non-2xx reception response onto the typed error hierarchy. Response
 * bodies are redacted (bearer token) and truncated before being attached.
 */
function classifyHttpFailure(
  response: ReceptionHttpResponse,
  rawBody: string,
  context: RequestContext,
): HaciendaReceptionError {
  const detail = truncateDetail(
    redactSecrets(
      prependHeaderCause(response.headers.get("x-error-cause"), rawBody),
      [context.accessToken],
    ),
  );
  const summary = `Hacienda reception ${context.operation} failed with status ${response.status}: ${detail}`;
  const options = errorOptions(context, { status: response.status, detail });

  if (response.status === 400) {
    return new HaciendaValidationError(summary, options);
  }
  if (response.status === 401) {
    return new HaciendaAuthenticationError(summary, options);
  }
  if (response.status === 429) {
    return new HaciendaRateLimitError(summary, {
      ...options,
      retryAfter: response.headers.get("retry-after") ?? undefined,
    });
  }
  if (response.status >= 500) {
    const error = new HaciendaTransportError(summary, options);
    error.ambiguousSubmission = context.ambiguous;
    return error;
  }
  // Any other status is outside the documented contract: fail loudly and
  // non-retryably rather than guessing at its meaning.
  return new HaciendaProtocolError(
    `Hacienda reception ${context.operation} returned an undocumented status ${response.status}: ${detail}`,
    options,
  );
}

export function createHaciendaReceptionClient(
  endpoints: Record<HaciendaEnvironment, HaciendaReceptionEndpoint>,
  options: HaciendaReceptionClientOptions = {},
): HaciendaReceptionClient {
  const fetchImpl = options.fetch ?? defaultFetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  /**
   * Claves whose submission outcome is currently unknown. Membership forces
   * the next `submit()` for that clave to query before it POSTs. In-memory and
   * per-client-instance by design: it is a guard against accidental
   * double-submission within a process, not a durable record (the invoice processor owns the
   * persistent lifecycle state).
   */
  const ambiguousSubmissions = new Set<string>();

  function ambiguityKey(
    environment: HaciendaEnvironment,
    clave: string,
  ): string {
    return `${environment}:${clave}`;
  }

  async function send(
    url: string,
    init: ReceptionRequestInit,
    context: RequestContext,
  ): Promise<{ response: ReceptionHttpResponse; body: string }> {
    let response: ReceptionHttpResponse;
    try {
      response = await withTimeout(fetchImpl(url, init), timeoutMs);
    } catch (error) {
      const rawMessage =
        error instanceof Error ? error.message : "unknown transport error";
      const transportError = new HaciendaTransportError(
        `Hacienda reception ${context.operation} failed: ${redactSecrets(rawMessage, [context.accessToken])}`,
        errorOptions(context, { cause: error }),
      );
      transportError.ambiguousSubmission = context.ambiguous;
      throw transportError;
    }

    let body: string;
    try {
      body = await response.text();
    } catch (error) {
      const rawMessage =
        error instanceof Error ? error.message : "unknown transport error";
      const transportError = new HaciendaTransportError(
        `Hacienda reception ${context.operation} response body could not be read: ${redactSecrets(rawMessage, [context.accessToken])}`,
        errorOptions(context, { status: response.status, cause: error }),
      );
      transportError.ambiguousSubmission = context.ambiguous;
      throw transportError;
    }

    return { response, body };
  }

  function parseStatus(
    rawBody: string,
    context: RequestContext,
  ): ReceptionStatus {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      throw new HaciendaProtocolError(
        "Hacienda reception query response was not valid JSON",
        errorOptions(context, {
          detail: truncateDetail(redactSecrets(rawBody, [context.accessToken])),
        }),
      );
    }

    const parsed = statusResponseSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new HaciendaProtocolError(
        "Hacienda reception query response is missing the ind-estado field",
        errorOptions(context, {
          detail: truncateDetail(redactSecrets(rawBody, [context.accessToken])),
        }),
      );
    }

    const rawState = parsed.data["ind-estado"].trim().toLowerCase();
    const state = DOCUMENT_STATES.find((candidate) => candidate === rawState);
    if (state === undefined) {
      throw new HaciendaProtocolError(
        `Hacienda reception query returned an unknown ind-estado "${rawState}"`,
        errorOptions(context),
      );
    }

    const encodedResponseXml = parsed.data["respuesta-xml"];
    let responseXml: Uint8Array | undefined;
    if (encodedResponseXml !== undefined) {
      responseXml = decodeBase64(encodedResponseXml);
      if (responseXml === undefined && encodedResponseXml.trim().length > 0) {
        throw new HaciendaProtocolError(
          "Hacienda reception query returned a respuesta-xml that is not valid base64",
          errorOptions(context),
        );
      }
    }

    return {
      clave: parsed.data.clave ?? context.clave,
      fecha: parsed.data.fecha,
      state,
      terminal: TERMINAL_STATES.includes(state),
      responseXml,
    };
  }

  async function queryByKey(
    request: ReceptionQueryRequest,
  ): Promise<ReceptionQueryResult> {
    const context: RequestContext = {
      operation: "query",
      clave: request.clave,
      accessToken: request.accessToken,
      // A failed *query* says nothing new about a submission's fate; the
      // submit() recovery path marks ambiguity itself when it applies.
      ambiguous: false,
    };
    const url = `${endpoints[request.environment].baseUrl}${request.clave}/`;

    const { response, body } = await send(
      url,
      {
        method: "GET",
        headers: { authorization: `Bearer ${request.accessToken}` },
      },
      context,
    );

    if (response.status === 404) {
      // The only definitive "Hacienda never received this document" answer.
      return { found: false, clave: request.clave };
    }
    if (response.status < 200 || response.status >= 300) {
      throw classifyHttpFailure(response, body, context);
    }

    return {
      found: true,
      clave: request.clave,
      status: parseStatus(body, context),
    };
  }

  /** POST the envelope once. Resolves with the `Location` header, if any. */
  async function postSubmission(
    request: ReceptionSubmitRequest,
  ): Promise<string | undefined> {
    const context: RequestContext = {
      operation: "submission",
      clave: request.clave,
      accessToken: request.accessToken,
      ambiguous: true,
    };

    const { response, body } = await send(
      endpoints[request.environment].baseUrl,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${request.accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(buildSubmissionEnvelope(request)),
      },
      context,
    );

    if (response.status < 200 || response.status >= 300) {
      throw classifyHttpFailure(response, body, context);
    }

    // A 2xx (201 in practice) means "received for processing, fiscal status
    // not yet known" -- never a terminal outcome.
    return response.headers.get("location") ?? undefined;
  }

  /**
   * Resolve an ambiguous submission by querying by key.
   * Returns the status when Hacienda already holds the document (do NOT
   * re-POST), `undefined` when Hacienda definitively has no record of it (a
   * re-POST is now confirmed safe), and throws when the query itself failed
   * (the clave stays flagged ambiguous).
   */
  async function resolveAmbiguity(
    request: ReceptionSubmitRequest,
    key: string,
  ): Promise<ReceptionStatus | undefined> {
    let result: ReceptionQueryResult;
    try {
      result = await queryByKey({
        environment: request.environment,
        accessToken: request.accessToken,
        clave: request.clave,
      });
    } catch (error) {
      ambiguousSubmissions.add(key);
      if (error instanceof HaciendaReceptionError) {
        error.ambiguousSubmission = true;
      }
      throw error;
    }

    ambiguousSubmissions.delete(key);
    return result.found ? result.status : undefined;
  }

  async function submit(
    request: ReceptionSubmitRequest,
  ): Promise<ReceptionSubmitResult> {
    const key = ambiguityKey(request.environment, request.clave);
    let recovered = false;

    // A previous call left this clave's fate unknown: query before POSTing.
    if (ambiguousSubmissions.has(key)) {
      recovered = true;
      const status = await resolveAmbiguity(request, key);
      if (status !== undefined) {
        return {
          outcome: "already-submitted",
          location: undefined,
          status,
          recovered: true,
        };
      }
    }

    try {
      const location = await postSubmission(request);
      return {
        outcome: "submitted",
        location,
        status: undefined,
        recovered,
      };
    } catch (error) {
      if (!(error instanceof HaciendaTransportError)) {
        // 400/401/429/protocol: Hacienda answered, and did not take the
        // document. Nothing is ambiguous, so no query is warranted.
        throw error;
      }

      ambiguousSubmissions.add(key);
      const status = await resolveAmbiguity(request, key);
      if (status !== undefined) {
        return {
          outcome: "already-submitted",
          location: undefined,
          status,
          recovered: true,
        };
      }

      // The query confirmed Hacienda has no record of this clave, so exactly
      // one re-POST is now provably duplicate-free.
      try {
        const location = await postSubmission(request);
        return {
          outcome: "submitted",
          location,
          status: undefined,
          recovered: true,
        };
      } catch (retryError) {
        if (retryError instanceof HaciendaTransportError) {
          ambiguousSubmissions.add(key);
          retryError.ambiguousSubmission = true;
        }
        throw retryError;
      }
    }
  }

  return { submit, queryByKey };
}

/**
 * Turn a terminal {@link ReceptionStatus} into an acceptance, or throw.
 *
 * `rechazado` throws a {@link HaciendaFiscalRejectionError} -- a distinctly
 * typed, `retryable: false` error carrying Hacienda's decoded response XML --
 * so a rejected document can never be mistaken for a retryable transport,
 * auth or server failure by a downstream retry policy. A non-terminal state
 * throws a {@link HaciendaProtocolError}: the caller should keep polling
 * rather than treat it as an outcome.
 */
export function requireAccepted(status: ReceptionStatus): AcceptedDocument {
  if (status.state === "rechazado") {
    throw new HaciendaFiscalRejectionError(
      `Hacienda rejected document ${status.clave} (ind-estado: rechazado). This is a terminal fiscal verdict and must never be retried automatically.`,
      { clave: status.clave, responseXml: status.responseXml },
    );
  }
  if (status.state === "error") {
    // Enumerated by the API page but with no documented finality: not
    // aceptado, not rechazado. Refusing here keeps polling in charge of the
    // decision instead of guessing that the state can never resolve.
    throw new HaciendaProtocolError(
      `Hacienda reported ind-estado "error" for document ${status.clave}; its finality is undocumented, keep polling within bounds`,
      { clave: status.clave },
    );
  }
  if (status.state !== "aceptado") {
    throw new HaciendaProtocolError(
      `Document ${status.clave} has not reached a terminal state yet (ind-estado: ${status.state})`,
      { clave: status.clave },
    );
  }
  return { clave: status.clave, responseXml: status.responseXml };
}
