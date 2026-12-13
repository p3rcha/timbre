import type { AppConfig } from "../config";

/**
 * The two Hacienda environments Timbre issues documents against. Kept as an
 * independent literal union (rather than importing `db/schema.ts`'s
 * `environmentEnum` or `issuers/schemas.ts`'s `Environment`) so this
 * lower-level module never depends on the persistence/API layers -- matching
 * the decoupling convention already documented in `issuers/schemas.ts`.
 */
export type HaciendaEnvironment = "sandbox" | "production";

/**
 * One environment's fixed identity-provider endpoint. These values are
 * allowlisted, validated server configuration (see `config.ts`'s
 * `HACIENDA_AUTH_*` fields) -- there is deliberately no way for a caller or
 * request payload to supply or override a token URL / client id per call.
 */
export interface HaciendaAuthEndpoint {
  tokenUrl: string;
  clientId: string;
}

/**
 * Resolve the fixed, per-environment Hacienda IdP endpoints from validated
 * server configuration. This is the ONLY place `auth-client.ts` learns a
 * token URL / client id from -- request data never flows into this lookup.
 */
export function resolveHaciendaAuthEndpoints(
  config: AppConfig,
): Record<HaciendaEnvironment, HaciendaAuthEndpoint> {
  return {
    sandbox: {
      tokenUrl: config.haciendaAuthSandboxTokenUrl,
      clientId: config.haciendaAuthSandboxClientId,
    },
    production: {
      tokenUrl: config.haciendaAuthProductionTokenUrl,
      clientId: config.haciendaAuthProductionClientId,
    },
  };
}

/**
 * One environment's fixed reception-API base URL (document submission and
 * query-by-key). Same allowlisting rule as {@link HaciendaAuthEndpoint}: this
 * value comes only from validated server configuration, never from a request.
 *
 * `baseUrl` always ends with `/`, because query-by-key is the base URL
 * concatenated directly with the 50-char clave, with no separator.
 */
export interface HaciendaReceptionEndpoint {
  baseUrl: string;
}

/**
 * Resolve the fixed, per-environment Hacienda reception endpoints from
 * validated server configuration (`config.ts`'s `HACIENDA_RECEPTION_*`
 * fields). A configured base URL missing its trailing slash is normalized
 * here -- the one place base URLs are constructed -- so a small operator
 * typo cannot silently produce `.../recepcionCLAVE` request URLs.
 */
export function resolveHaciendaReceptionEndpoints(
  config: AppConfig,
): Record<HaciendaEnvironment, HaciendaReceptionEndpoint> {
  return {
    sandbox: { baseUrl: withTrailingSlash(config.haciendaReceptionSandboxBaseUrl) },
    production: {
      baseUrl: withTrailingSlash(config.haciendaReceptionProductionBaseUrl),
    },
  };
}

function withTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}
