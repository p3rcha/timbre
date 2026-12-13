import { z } from "zod";
import type { RegistryCheckResult } from "../../hacienda/registry-client";
import { identificacionSchema } from "./invoice-schema";

/**
 * Receiver (Receptor) identification validation, composing:
 *  - a local format pre-check (reusing `identificacionSchema` --
 *    Tipo must be one of the known codes 01..06, Numero must be 1..20
 *    alphanumeric characters), and
 *  - an optional live registry check, cached via `hacienda/registry-client.ts`.
 *
 * Per-Tipo length rules ("nota 4" in the official PDF -- e.g. a physical-person
 * cedula being exactly 9 digits, DIMEX being 11-12 digits, etc.) are NOT
 * enumerated anywhere in this repo's vendored conformance sources. Tasks 5 and
 * 6 already hit this exact gap and deferred inventing values rather than
 * guess; this module follows the same precedent and validates only what
 * the schema already enforces (alphanumeric, maxLength 20). Finer
 * per-Tipo rules remain deferred pending the vendored PDF text.
 */

export const receiverValidationPolicySchema = z.enum([
  "required",
  "best_effort",
  "disabled",
]);
export type ReceiverValidationPolicy = z.infer<
  typeof receiverValidationPolicySchema
>;

export const receiverValidationStatusSchema = z.enum([
  "valid",
  "invalid",
  "unknown",
]);
export type ReceiverValidationStatus = z.infer<
  typeof receiverValidationStatusSchema
>;

export const receiverValidationSourceSchema = z.enum([
  "registry",
  "cache",
  "local",
]);
export type ReceiverValidationSource = z.infer<
  typeof receiverValidationSourceSchema
>;

export const receiverValidationResultSchema = z.object({
  status: receiverValidationStatusSchema,
  source: receiverValidationSourceSchema,
  checkedAt: z.string(),
  warning: z.string().optional(),
});
export type ReceiverValidationResult = z.infer<
  typeof receiverValidationResultSchema
>;

/** The subset of `hacienda/registry-client.ts`'s `RegistryClient` this module depends on. */
export interface ReceiverRegistryClient {
  lookup(identification: string): Promise<RegistryCheckResult>;
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * True when `numero` matches what `identificacionSchema` already
 * accepts (1..20 alphanumeric characters). Exported standalone so the local
 * pre-check is independently testable and reusable outside `validateReceiver`.
 */
export function hasPlausibleIdentificacionFormat(numero: string): boolean {
  return identificacionSchema.shape.numero.safeParse(numero).success;
}

/**
 * Validate a Receptor identification per the given policy.
 *
 * `identificacion` is accepted as `unknown` and re-validated against
 * `identificacionSchema` here (rather than trusting an already-typed
 * `Identificacion`), so this function is safe to call directly -- e.g. from
 * `routes/receivers.ts` or a future document-issuance path -- without
 * depending on some other layer having already run the same check.
 */
export async function validateReceiver(
  identificacion: unknown,
  policy: ReceiverValidationPolicy,
  registryClient: ReceiverRegistryClient,
): Promise<ReceiverValidationResult> {
  const parsed = identificacionSchema.safeParse(identificacion);
  if (!parsed.success) {
    return {
      status: "invalid",
      source: "local",
      checkedAt: nowIso(),
      warning:
        "Identification does not match the expected local format (Tipo 01-06, Numero 1-20 alphanumeric characters)",
    };
  }

  if (policy === "disabled") {
    return {
      status: "unknown",
      source: "local",
      checkedAt: nowIso(),
      warning:
        "Registry lookup is disabled by policy; only the local format was validated",
    };
  }

  const registryResult = await registryClient.lookup(parsed.data.numero);

  if (registryResult.status === "unknown") {
    if (policy === "best_effort") {
      return {
        status: registryResult.status,
        source: registryResult.source,
        checkedAt: registryResult.checkedAt,
        warning:
          "Hacienda registry was unreachable or timed out; proceeding without confirmation (best_effort policy)",
      };
    }

    // policy === "required": still return the honest "unknown" status (we
    // did not confirm the receiver is invalid, only that we could not check)
    // -- the caller is responsible for treating anything other than "valid"
    // as rejected under the "required" policy.
    return {
      status: registryResult.status,
      source: registryResult.source,
      checkedAt: registryResult.checkedAt,
      warning:
        "Hacienda registry was unreachable or timed out; the receiver could not be confirmed (required policy)",
    };
  }

  return {
    status: registryResult.status,
    source: registryResult.source,
    checkedAt: registryResult.checkedAt,
  };
}
