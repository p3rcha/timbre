import { startAbortTimer } from "../abort-timer";
import type { TransitClient, TransitDataKey } from "./transit";

/**
 * The HTTP half of the Transit provider: OpenBao's (and Vault's) two endpoints.
 *
 *   POST {baseUrl}/v1/{mount}/datakey/plaintext/{key}  -> a wrapped data key
 *   POST {baseUrl}/v1/{mount}/decrypt/{key}            -> unwraps one
 *
 * Kept apart from `transit.ts` so the provider's behaviour is testable without
 * a server, and so a cloud KMS can implement {@link TransitClient} instead
 * without touching the envelope logic.
 *
 * ## What it will not do
 *
 * **It never logs a response body.** A `datakey` response contains a plaintext
 * 32-byte key; a `decrypt` response contains one too. Every error here is built
 * from the status code and the operation, never from the payload -- which is
 * the opposite of what a debugging instinct suggests and exactly why it is
 * written down.
 *
 * **It never retries by itself.** A caller that could not open a certificate
 * must stop the document, and the invoice state machine already owns the retry
 * budget for that. A retry loop here would be a second, invisible budget.
 */

export interface HttpTransitClientOptions {
  /** e.g. `http://openbao:8200`. */
  baseUrl: string;
  /** The mount path, `transit` unless it was mounted elsewhere. */
  mount: string;
  token: string;
  timeoutMs: number;
  /** Injectable for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

export class TransitHttpError extends Error {
  readonly status: number | undefined;

  constructor(operation: string, status: number | undefined) {
    super(
      status === undefined
        ? `The transit key manager could not be reached to ${operation}.`
        : `The transit key manager answered HTTP ${status} to ${operation}.`,
    );
    this.name = "TransitHttpError";
    this.status = status;
  }
}

export function createHttpTransitClient(
  options: HttpTransitClientOptions,
): TransitClient {
  const doFetch = options.fetch ?? fetch;
  const base = options.baseUrl.replace(/\/+$/, "");
  const mount = options.mount.replace(/^\/+|\/+$/g, "");

  async function post(
    path: string,
    body: Record<string, unknown>,
    operation: string,
  ): Promise<Record<string, unknown>> {
    const timer = startAbortTimer(options.timeoutMs);
    try {
      const response = await doFetch(`${base}/v1/${mount}/${path}`, {
        method: "POST",
        headers: {
          "x-vault-token": options.token,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: timer.signal,
      });

      if (!response.ok) {
        // The status, never the body: an error body from `decrypt` can echo
        // material we must not put in a log line.
        throw new TransitHttpError(operation, response.status);
      }

      const parsed = (await response.json()) as { data?: Record<string, unknown> };
      if (parsed.data === undefined) {
        throw new TransitHttpError(`${operation} (response had no data field)`, response.status);
      }
      return parsed.data;
    } catch (error) {
      if (error instanceof TransitHttpError) throw error;
      throw new TransitHttpError(operation, undefined);
    } finally {
      timer.clear();
    }
  }

  return {
    async generateDataKey(keyName) {
      const data = await post(
        `datakey/plaintext/${encodeURIComponent(keyName)}`,
        { bits: 256 },
        "issue a data key",
      );
      const plaintext = data.plaintext;
      const ciphertext = data.ciphertext;
      if (typeof plaintext !== "string" || typeof ciphertext !== "string") {
        throw new TransitHttpError("issue a data key (unexpected response shape)", undefined);
      }
      return {
        plaintext: Uint8Array.from(Buffer.from(plaintext, "base64")),
        ciphertext,
      } satisfies TransitDataKey;
    },

    async decryptDataKey(keyName, ciphertext) {
      const data = await post(
        `decrypt/${encodeURIComponent(keyName)}`,
        { ciphertext },
        "unwrap a data key",
      );
      const plaintext = data.plaintext;
      if (typeof plaintext !== "string") {
        throw new TransitHttpError("unwrap a data key (unexpected response shape)", undefined);
      }
      return Uint8Array.from(Buffer.from(plaintext, "base64"));
    },
  };
}
