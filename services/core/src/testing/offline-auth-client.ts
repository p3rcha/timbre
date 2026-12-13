import {
  HaciendaAuthError,
  type HaciendaAuthClient,
} from "../hacienda/auth-client";

/**
 * `HaciendaAuthClient` implementations for tests, none of which can reach the
 * network.
 *
 * ## Why this is a shared module and not an inline object
 *
 * `createIssuerService` requires an `authClient` because saving credentials
 * now runs a preflight against Hacienda's IdP (see `setEnvironmentCredential`).
 * A test that satisfies that dependency with the real
 * `createHaciendaAuthClient` gets a client whose default transport is the
 * global `fetch`, and the test then makes a live call to Hacienda every time
 * it stores a credential: slow, dependent on somebody else's uptime, and
 * capable of hanging the runner outright (an unreachable IdP is answered only
 * at the request deadline, and the connection pool keeps the process alive
 * after the assertion has already timed out).
 *
 * Gated suites make this worse rather than better. A file behind
 * `RUN_DATABASE_INTEGRATION_TESTS` or `DATABASE_URL` is invisible in the
 * default run, so the network call is not noticed locally and surfaces only
 * wherever the gate is open -- a suite that passes because nobody runs it is
 * not passing.
 *
 * So there is one obvious thing to reach for, in the same `testing/` module as
 * the other fakes, and every test construction of the issuer service uses it.
 */

/**
 * Accepts every credential without contacting anything. The default for tests
 * that merely need a credential stored and are not about verification.
 */
export function acceptingAuthClient(): HaciendaAuthClient {
  return {
    async getAccessToken() {
      return "a-token";
    },
    invalidate() {},
  };
}

/**
 * Fails every token request the way an unreachable IdP does: a
 * `HaciendaAuthError` carrying no status, which the preflight classifies as
 * `unreachable` and therefore stores nothing for.
 *
 * Since every save now runs a preflight, this is the only way a stored
 * credential is left with no verdict at all -- the state a row written before
 * the preflight shipped is also in.
 */
export function unreachableAuthClient(): HaciendaAuthClient {
  return {
    async getAccessToken(): Promise<string> {
      throw new HaciendaAuthError(
        "Hacienda token request failed: connect ECONNREFUSED",
      );
    },
    invalidate() {},
  };
}
