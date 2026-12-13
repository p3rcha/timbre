import type {
  ReceptionFetch,
  ReceptionHttpResponse,
  ReceptionRequestInit,
} from "./reception-client";

/**
 * In-process fake of Hacienda's reception API *transport*.
 *
 * This is deliberately NOT a real HTTP server: it implements the same injected
 * {@link ReceptionFetch} interface that `reception-client.ts` takes (mirroring
 * the `HaciendaFetch` / `RegistryHttpClient` dependency-injection convention
 * already established in `hacienda/auth-client.ts` and
 * `hacienda/registry-client.ts`), so a contract test can script every response
 * shape Hacienda is documented to produce -- 201 + `Location`, 400, 401,
 * 429 (with and without `Retry-After`), 5xx, a network-level throw, a hang
 * (timeout), and query-by-key responses for each `ind-estado` -- and then
 * assert on the exact requests the client made, in order.
 *
 * It lives in `src/` (not `test/`) because it is part of this module's public
 * test surface: the worker/state-machine work is expected to reuse it to
 * drive the reception client without touching the network.
 */

/** One request the client made, captured verbatim. */
export interface RecordedReceptionRequest {
  method: ReceptionRequestInit["method"];
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
}

/** A canned HTTP response the fake transport should return. */
export interface FakeReceptionResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * A scripted outcome for one request:
 * - a {@link FakeReceptionResponse} -- returned as an HTTP response;
 * - an `Error` -- thrown by the transport itself (network-level failure);
 * - `"hang"` -- a promise that never settles (drives the client's timeout).
 */
export type FakeReceptionOutcome = FakeReceptionResponse | Error | "hang";

export interface FakeReceptionServerConfig {
  /**
   * Outcome(s) for `POST` (submission) requests. A single value is returned for
   * every POST; an array is consumed strictly in order and a request past the
   * end of the script throws a loud "unscripted" error, so an unexpected extra
   * submission can never be silently absorbed.
   */
  post?: FakeReceptionOutcome | FakeReceptionOutcome[];
  /** Outcome(s) for `GET` (query-by-key) requests; same semantics as `post`. */
  get?: FakeReceptionOutcome | FakeReceptionOutcome[];
}

export interface FakeReceptionServer {
  /** Inject this as the reception client's `fetch` option. */
  fetch: ReceptionFetch;
  /** Every request made, in order, across both methods. */
  calls: RecordedReceptionRequest[];
  /** Only the submission requests, in order. */
  posts(): RecordedReceptionRequest[];
  /** Only the query-by-key requests, in order. */
  gets(): RecordedReceptionRequest[];
}

function headerBag(headers: Record<string, string>): {
  get(name: string): string | null;
} {
  const lowercased = new Map<string, string>();
  for (const [key, value] of Object.entries(headers)) {
    lowercased.set(key.toLowerCase(), value);
  }
  return {
    get(name: string): string | null {
      return lowercased.get(name.toLowerCase()) ?? null;
    },
  };
}

function nextOutcome(
  script: FakeReceptionOutcome | FakeReceptionOutcome[] | undefined,
  index: number,
  method: string,
): FakeReceptionOutcome {
  if (script === undefined) {
    return new Error(
      `fake reception server: unscripted ${method} request #${index + 1}`,
    );
  }
  if (!Array.isArray(script)) {
    return script;
  }
  const outcome = script[index];
  if (outcome === undefined) {
    return new Error(
      `fake reception server: unscripted ${method} request #${index + 1} (script has ${script.length})`,
    );
  }
  return outcome;
}

export function createFakeReceptionServer(
  config: FakeReceptionServerConfig = {},
): FakeReceptionServer {
  const calls: RecordedReceptionRequest[] = [];
  let postCount = 0;
  let getCount = 0;

  const fetchImpl: ReceptionFetch = (url, init) => {
    calls.push({
      method: init.method,
      url,
      headers: { ...init.headers },
      body: init.body,
    });

    const outcome =
      init.method === "POST"
        ? nextOutcome(config.post, postCount++, "POST")
        : nextOutcome(config.get, getCount++, "GET");

    if (outcome === "hang") {
      return new Promise<ReceptionHttpResponse>(() => {
        // Never settles: exercises the client's own request timeout.
      });
    }
    if (outcome instanceof Error) {
      return Promise.reject(outcome);
    }

    const response: ReceptionHttpResponse = {
      status: outcome.status,
      headers: headerBag(outcome.headers),
      text: () => Promise.resolve(outcome.body),
    };
    return Promise.resolve(response);
  };

  return {
    fetch: fetchImpl,
    calls,
    posts: () => calls.filter((call) => call.method === "POST"),
    gets: () => calls.filter((call) => call.method === "GET"),
  };
}

/**
 * HTTP 201 with a `Location` header -- Hacienda's documented success response
 * to a submission. There is no useful JSON body on a 201; `Location` is the
 * queryable resource reference.
 */
export function submissionAccepted(location?: string): FakeReceptionResponse {
  return {
    status: 201,
    headers: location === undefined ? {} : { Location: location },
    body: "",
  };
}

/** HTTP 400: Hacienda refused the request shape/content before assigning any fiscal state. */
export function validationError(
  body = JSON.stringify({
    "ind-estado": "error",
    "mensaje-error": "clave: no cumple con el formato requerido",
  }),
): FakeReceptionResponse {
  return { status: 400, headers: { "content-type": "application/json" }, body };
}

/** HTTP 401: the bearer token was missing, expired or revoked. */
export function unauthorized(body = "Unauthorized"): FakeReceptionResponse {
  return { status: 401, headers: {}, body };
}

/** HTTP 429, optionally carrying a `Retry-After` header. */
export function rateLimited(
  options: { retryAfter?: string; body?: string } = {},
): FakeReceptionResponse {
  return {
    status: 429,
    headers:
      options.retryAfter === undefined
        ? {}
        : { "Retry-After": options.retryAfter },
    body: options.body ?? "Too Many Requests",
  };
}

/** HTTP 5xx: Hacienda's own receipt of the document is unknown from the client's side. */
export function serverError(
  status = 500,
  body = "Internal Server Error",
): FakeReceptionResponse {
  return { status, headers: {}, body };
}

/** A transport-level failure (connection reset, DNS failure, TLS error, ...). */
export function networkFailure(message = "socket hang up"): Error {
  return new Error(message);
}

/** HTTP 404 from query-by-key: Hacienda has no record of this clave at all. */
export function documentNotFound(): FakeReceptionResponse {
  return { status: 404, headers: {}, body: "" };
}

/**
 * A query-by-key success body. Field names use Hacienda's real hyphenated
 * spelling (`ind-estado`, `respuesta-xml`); `responseXml` is base64-encoded
 * here exactly as Hacienda encodes its own signed response document.
 */
export function documentStatus(options: {
  clave: string;
  fecha?: string;
  indEstado: string;
  responseXml?: string;
  responseXmlBase64?: string;
}): FakeReceptionResponse {
  const payload: Record<string, string> = {
    clave: options.clave,
    "ind-estado": options.indEstado,
  };
  if (options.fecha !== undefined) {
    payload.fecha = options.fecha;
  }
  const encoded =
    options.responseXmlBase64 ??
    (options.responseXml === undefined
      ? undefined
      : Buffer.from(options.responseXml, "utf8").toString("base64"));
  if (encoded !== undefined) {
    payload["respuesta-xml"] = encoded;
  }
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  };
}
