import { createMiddleware } from "hono/factory";

/**
 * Authentication for the control plane: provisioning accounts, projects and API
 * keys.
 *
 * ## Why this is a separate surface, not a permission
 *
 * A project API key answers "which tenant is this?" and everything behind it is
 * scoped to that tenant. The control plane answers a different question --
 * "may you create tenants?" -- and folding it into the same key as a flag would
 * make one mis-set boolean the difference between a customer and an
 * administrator. Two surfaces cannot be confused by a mistake in a single row.
 *
 * ## Why the token is compared in constant time
 *
 * It is a fixed secret checked on every request, which is the textbook shape
 * for a timing oracle: a byte-by-byte comparison that returns early leaks the
 * length of the matching prefix, and a few thousand requests turn that into the
 * token. The cost of avoiding it is a few microseconds.
 *
 * ## Why a refusal says nothing
 *
 * Every rejection is byte-identical, whatever went wrong. A message that
 * distinguished "no header" from "wrong token" would tell a prober that the
 * control plane exists and is enabled here, which is exactly the fact worth
 * hiding on a surface that can mint credentials.
 */

export interface ControlPlaneAuthOptions {
  token: string;
}

/** Deliberately vague, and identical for every failure. */
const REFUSAL = {
  error: "unauthorized",
  message: "A valid bearer token is required",
} as const;

/**
 * Compares two strings without leaking where they diverge.
 *
 * The lengths are compared too, but only after the loop: returning early on a
 * length mismatch would leak the token's length, which is itself worth hiding.
 */
function constantTimeEquals(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);

  // Walk the longer of the two so the loop count does not depend on the input.
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;

  for (let index = 0; index < length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }

  return difference === 0;
}

export function createControlPlaneAuth(options: ControlPlaneAuthOptions) {
  const token = options.token;

  // A middleware built without a real token would look like protection and be
  // none. `server.ts` does not mount the control plane at all when no token is
  // configured; this is the second line of that same rule.
  if (token.trim() === "") {
    throw new Error(
      "The control plane cannot be mounted without TIMBRE_CONTROL_PLANE_TOKEN. " +
        "Leave it unset to keep the control plane off entirely.",
    );
  }
  if (token.length < 32) {
    throw new Error(
      "TIMBRE_CONTROL_PLANE_TOKEN must be at least 32 characters: it can create accounts " +
        "and mint API keys, so a guessable one compromises every tenant.",
    );
  }

  return createMiddleware(async (context, next) => {
    const authorization = context.req.header("Authorization");
    const match = authorization?.match(/^Bearer (\S+)$/i);
    const presented = match?.[1];

    if (presented === undefined || !constantTimeEquals(presented, token)) {
      return context.json(REFUSAL, 401);
    }

    await next();
  });
}
