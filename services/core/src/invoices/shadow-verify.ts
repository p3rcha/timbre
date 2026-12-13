/**
 * Fire-and-forget comparison between the real (bypass-role) result a caller
 * is about to receive and what the restricted timbre_app-role connection
 * would have returned for the same account. Never awaited by the caller,
 * never allowed to throw into it -- a mismatch or a shadow-side error is
 * logged, not surfaced, because this exists to build confidence before
 * enforcement, not to enforce anything itself yet.
 */
export function shadowVerify(
  accountId: string,
  real: unknown,
  rerunUnderAppRole: () => Promise<unknown>
): void {
  void rerunUnderAppRole()
    .then((shadow) => {
      const realJson = JSON.stringify(real)
      const shadowJson = JSON.stringify(shadow)
      /*
       * Logged as one JSON string argument, not an object -- an object
       * argument to console.error/info pretty-prints across several lines,
       * which `report-rls-shadow-accuracy.ts` (line-oriented, matching how
       * container log output is consumed) cannot parse back out.
       */
      if (realJson !== shadowJson) {
        console.error(
          "rls_shadow_mismatch",
          JSON.stringify({ accountId, real: realJson, shadow: shadowJson })
        )
      } else {
        console.info("rls_shadow_match", JSON.stringify({ accountId }))
      }
    })
    .catch((error) => {
      console.error("rls_shadow_error", JSON.stringify({ accountId, error: String(error) }))
    })
}
