import type { CalculatedElectronicInvoiceV44 } from "../fiscal/v4.4/calculator";
import type { ElectronicInvoiceV44Input } from "../fiscal/v4.4/invoice-schema";
import { generateElectronicDocumentXml } from "../fiscal/v4.4/xml-generator";
import type { TimbreDocumentType } from "../fiscal/numbering";
import type { SignatureProvider } from "../fiscal/signature/signature-provider";
import { HaciendaAuthError, type HaciendaAuthClient } from "../hacienda/auth-client";
import type { HaciendaEnvironment } from "../hacienda/config";
import {
  HaciendaAuthenticationError,
  HaciendaFiscalRejectionError,
  HaciendaRateLimitError,
  HaciendaReceptionError,
  truncateDetail,
} from "../hacienda/errors";
import type {
  HaciendaReceptionClient,
  ReceptionParty,
  ReceptionStatus,
} from "../hacienda/reception-client";
import type { KeyProvider } from "../lib/key-provider";
import {
  GENERATED_XML_ARTIFACT,
  HACIENDA_RESPONSE_ARTIFACT,
  SIGNED_XML_ARTIFACT,
} from "./artifacts";
import {
  classifyVerificationFailure,
  type IssuerRepository,
} from "../issuers/service";
import type { Environment } from "../issuers/schemas";
import type { InvoiceStatus } from "./service";

/**
 * The idempotent fiscal state machine.
 *
 * This is the first production caller of the fiscal building blocks Tasks 5-13
 * built in isolation: it drives one `queued` invoice all the way to a terminal
 * Hacienda outcome (`accepted` / `rejected`), or to a bounded, auditable
 * failure state (`retry_pending` → `permanent_error`).
 *
 * ```
 * finalized ─┐ (lost hand-off, self-healed)
 *            ▼
 * queued ──generate──▶ generated ──sign──▶ signed ──mark──▶ submitted ──POST/GET──▶ processing
 *                                                                                      │
 *                                             ind-estado: aceptado ─────────────▶ accepted   (terminal)
 *                                             ind-estado: rechazado ────────────▶ rejected   (terminal, NEVER retried)
 *                                                                                      │
 *  retryable failure at any stage ────────────────────────────────────────▶ retry_pending ──backoff──▶ (resume at the recorded stage)
 *  non-retryable failure / budget exhausted / polling window exhausted ───▶ permanent_error (terminal)
 * ```
 *
 * The invariants this file exists to guarantee:
 *
 * 1. **Every transition is a compare-and-set.** A CAS that matches no row means
 *    a concurrent or duplicate worker already advanced this invoice, so we
 *    re-read the row and resume from whatever the persisted status now is —
 *    never an error, never a repeated side effect.
 * 2. **The signed XML is produced exactly once and reused forever.** Once a
 *    `signed_xml` artifact exists, no code path re-signs: re-signing would mint
 *    a new XAdES `SigningTime`/signature for a `Clave` Hacienda may already
 *    hold.
 * 3. **`signed → submitted` is committed BEFORE the first POST.** That row
 *    state, not the reception client's in-memory ambiguity set (which does not
 *    survive a restart — a design note on idempotent submission), is what carries "submitted,
 *    outcome unknown" across process boundaries. Only the invocation that won
 *    that CAS may POST blind; every later invocation that finds the invoice
 *    already `submitted` MUST query by key first and may only re-POST when
 *    Hacienda definitively answers 404.
 * 4. **A `rechazado` never re-enters retry.** It is branched on by error type
 *    (`HaciendaFiscalRejectionError`) and by `state === "rechazado"`, never on
 *    a generic success boolean.
 * 5. **Polling never blocks the worker.** A non-terminal poll persists its
 *    progress and schedules a delayed follow-up job; the invocation returns.
 *
 * Failures that this machine understands are *persisted*, not thrown: the job
 * completes normally and the follow-up work is a scheduled job. Only genuinely
 * unexpected errors (a database outage, a bug) propagate out, where BullMQ's own
 * retry takes over — which the CAS/resume design above makes safe.
 */

// ---------------------------------------------------------------------------
// Artifact taxonomy (`electronic_invoice_artifacts.artifact_type`)
// ---------------------------------------------------------------------------

// Defined in `invoices/artifacts.ts` and re-exported here, where they were
// originally introduced, so the API's download route can share the
// taxonomy without importing this module's Hacienda clients and signer.
export {
  GENERATED_XML_ARTIFACT,
  HACIENDA_RESPONSE_ARTIFACT,
  SIGNED_XML_ARTIFACT,
} from "./artifacts";

/** Upper bound on state transitions per invocation; a cheap infinite-loop guard. */
const MAX_STEPS_PER_INVOCATION = 12;

// ---------------------------------------------------------------------------
// Persistence boundary
// ---------------------------------------------------------------------------

/**
 * Everything the worker needs about one invoice. Keyed by `invoiceId` alone:
 * unlike the HTTP routes, a BullMQ job carries no project context.
 */
export interface ProcessorInvoiceRow {
  id: string;
  status: InvoiceStatus;
  issuerId: string;
  environment: Environment;
  documentType: TimbreDocumentType;
  clave: string | null;
  numeroConsecutivo: string | null;
  input: ElectronicInvoiceV44Input | null;
  calculated: CalculatedElectronicInvoiceV44 | null;
  /** Retryable failures consumed so far (see `policy.maxAttempts`). */
  attempts: number;
  /** Non-terminal polls performed so far (see `policy.pollMaxAttempts`). */
  pollAttempts: number;
  /** Not-before instant for a scheduled retry; null when no retry is pending. */
  nextAttemptAt: Date | null;
  /** The stage a `retry_pending` invoice must resume at. */
  retryFromStatus: InvoiceStatus | null;
}

/** Retry/polling bookkeeping written alongside a transition. */
export interface TransitionBookkeeping {
  attempts?: number;
  pollAttempts?: number;
  nextAttemptAt?: Date | null;
  retryFromStatus?: InvoiceStatus | null;
  lastError?: string | null;
}

export interface TransitionRequest {
  invoiceId: string;
  /** Expected current status — the compare half of the compare-and-set. */
  from: InvoiceStatus;
  to: InvoiceStatus;
  eventType: string;
  detail?: unknown;
  bookkeeping?: TransitionBookkeeping | undefined;
}

export interface InvoiceProcessorRepository {
  loadForProcessing(invoiceId: string): Promise<ProcessorInvoiceRow | null>;
  findArtifact(
    invoiceId: string,
    artifactType: string,
  ): Promise<Uint8Array | null>;
  /**
   * Persist an artifact. A conflict on the `(invoice_id, artifact_type)` unique
   * index means a previous (crashed or concurrent) attempt already wrote it —
   * that is a successful no-op, not an error.
   */
  saveArtifact(
    invoiceId: string,
    artifactType: string,
    content: Uint8Array,
  ): Promise<void>;
  /**
   * Compare-and-set the status and append the matching lifecycle event in ONE
   * transaction. Resolves to the updated row, or `null` when the row's status
   * no longer matched `from` (someone else already advanced it).
   */
  transition(request: TransitionRequest): Promise<ProcessorInvoiceRow | null>;
}

/**
 * The issuer methods the worker needs; keyed by issuerId, not accountId.
 *
 * The last two are writes, and they exist as a pair on purpose: filing is
 * where a credential that was green when it was saved is discovered to have
 * rotted, and it is equally where a credential we accused is discovered to be
 * working again. Recording the first without the second would leave the
 * engine able to make a durable claim about a customer and unable to withdraw
 * it. See `recordDefinitiveAuthRejection` and
 * `withdrawStaleCredentialRejection`.
 */
export type InvoiceProcessorIssuerLookup = Pick<
  IssuerRepository,
  | "findIssuerProfileById"
  | "findEnvironmentCredential"
  | "recordCredentialVerification"
  | "clearCredentialRejection"
>;

// ---------------------------------------------------------------------------
// Policy, dependencies and result
// ---------------------------------------------------------------------------

export interface InvoiceProcessorPolicy {
  /** Bounded retry budget for retryable failures (transport/429/401/auth). */
  maxAttempts: number;
  /** First retry delay; doubles per attempt. */
  backoffMs: number;
  /** Ceiling for the exponential backoff (a `Retry-After` may still exceed it). */
  maxBackoffMs: number;
  /** Fraction of the delay that is randomized, in [0, 1]. */
  jitterRatio: number;
  /** Delay between `procesando` polls. */
  pollIntervalMs: number;
  /** Maximum non-terminal polls before the invoice is surfaced for attention. */
  pollMaxAttempts: number;
}

export interface InvoiceProcessorDependencies {
  repository: InvoiceProcessorRepository;
  issuers: InvoiceProcessorIssuerLookup;
  /** Seals/opens secrets at rest (see `lib/key-provider.ts`). */
  keyProvider: KeyProvider;
  /** The signature provider. Both buffers handed to `signXml` are consumed/zeroed. */
  signatureProvider: Pick<SignatureProvider, "signXml">;
  authClient: HaciendaAuthClient;
  receptionClient: HaciendaReceptionClient;
  /**
   * Schedule a delayed follow-up job for this invoice. `token` is a
   * deterministic discriminator (e.g. `retry-2`, `poll-7`) so duplicate
   * scheduling of the same step collapses onto one queue job.
   */
  scheduleFollowUp(
    invoiceId: string,
    delayMs: number,
    token: string,
  ): Promise<void>;
  policy: InvoiceProcessorPolicy;
  /**
   * Injectable for tests; defaults to the real generator, dispatched by
   * the row's document type. A row carries the type its consecutive was drawn
   * against, so rendering it as anything else would put an FE body behind an
   * NC number.
   */
  generateXml?: (
    documentType: TimbreDocumentType,
    input: ElectronicInvoiceV44Input,
    calculated: CalculatedElectronicInvoiceV44,
  ) => string;
  /**
   * Optional pre-signature XSD check. Defence in depth only: the
   * inputs were already validated at finalization, so a failure here means the
   * generator is buggy — which is a permanent error, never a retry.
   */
  validateXml?: (
    documentType: TimbreDocumentType,
    xml: string,
  ) => Promise<{ valid: boolean; errors: string[] }>;
  now?: () => Date;
  random?: () => number;
}

export type InvoiceProcessIgnoredReason =
  | "invoice_not_found"
  | "not_ready"
  | "step_limit";

export interface InvoiceProcessResult {
  invoiceId: string;
  /** Status the invoice holds when this invocation returned; null if it vanished. */
  status: InvoiceStatus | null;
  outcome: "terminal" | "scheduled" | "ignored";
  /** Transitions this invocation actually committed (0 for a duplicate no-op). */
  transitions: number;
  scheduled?: { reason: "retry" | "poll"; delayMs: number } | undefined;
  reason?: InvoiceProcessIgnoredReason | undefined;
}

export interface InvoiceJob {
  invoiceId: string;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Exponential backoff with bounded jitter, floored by any `Retry-After` the
 * server asked for.
 *
 * The jitter window is `[delay * (1 - jitterRatio), delay]` — it only ever
 * shortens the nominal delay, so the cap and the `Retry-After` floor both stay
 * honest. `retryAfterSeconds` is applied AFTER the cap: when Hacienda asks us
 * to wait longer than our own ceiling, we wait as asked rather than hammering.
 */
export function computeBackoffDelayMs(
  attempt: number,
  policy: Pick<
    InvoiceProcessorPolicy,
    "backoffMs" | "maxBackoffMs" | "jitterRatio"
  >,
  random: () => number,
  retryAfterSeconds?: number | undefined,
): number {
  const exponent = Math.max(0, attempt - 1);
  const nominal = Math.min(
    policy.backoffMs * 2 ** exponent,
    policy.maxBackoffMs,
  );
  const jittered = Math.round(
    nominal * (1 - policy.jitterRatio) + nominal * policy.jitterRatio * random(),
  );
  const retryAfterMs =
    retryAfterSeconds === undefined ? 0 : Math.max(0, retryAfterSeconds) * 1000;
  return Math.max(jittered, retryAfterMs);
}

/** Poll cadence with the same bounded jitter, so many invoices do not sync up. */
export function computePollDelayMs(
  policy: Pick<InvoiceProcessorPolicy, "pollIntervalMs" | "jitterRatio">,
  random: () => number,
): number {
  return Math.round(
    policy.pollIntervalMs * (1 - policy.jitterRatio) +
      policy.pollIntervalMs * policy.jitterRatio * random(),
  );
}

/** A short, already-redacted, bounded description of a failure for the event log. */
export function summarizeError(error: unknown): string {
  if (error instanceof Error) {
    return truncateDetail(`${error.name}: ${error.message}`);
  }
  return truncateDetail(String(error));
}

const TERMINAL_STATUSES: readonly InvoiceStatus[] = [
  "accepted",
  "rejected",
  "permanent_error",
];

function encodeXml(xml: string): Uint8Array {
  return new TextEncoder().encode(xml);
}

function decodeXml(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function toReceptionParty(identificacion: {
  tipo: string;
  numero: string;
}): ReceptionParty {
  return {
    tipoIdentificacion: identificacion.tipo,
    numeroIdentificacion: identificacion.numero,
  };
}

// ---------------------------------------------------------------------------
// Processor
// ---------------------------------------------------------------------------

/**
 * How often one credential may cost this worker a verdict write or a log line.
 *
 * A taxpayer whose ATV password was changed has a queue of documents behind
 * it, and every one of them fails authentication. Without a window, one
 * broken credential rewrites the same verdict onto the same row once per
 * document -- and once per retry of each document -- every write contending
 * for that single row's lock to say what the row already says. The same
 * arithmetic applies to the withdrawal on the accepting path, which runs on
 * EVERY successful filing, and to the log line for a misconfiguration that
 * can last hours.
 *
 * A minute rather than remembering forever, because the row is not ours
 * alone: the taxpayer can repair the credential from the panel at any moment,
 * and a permanent memo would swallow the next genuine rejection for as long
 * as the worker process lived. The window's own cost is bounded in the
 * harmless direction -- at worst the row lags a minute behind, and it lags
 * towards "nothing written yet", never towards an accusation this worker did
 * not observe.
 */
export const CREDENTIAL_NOTICE_INTERVAL_MS = 60_000;

type StepResult =
  | { kind: "continue"; row: ProcessorInvoiceRow }
  /** A CAS lost its race: re-read the row and resume from the persisted status. */
  | { kind: "reload" }
  | { kind: "done"; result: Omit<InvoiceProcessResult, "invoiceId" | "transitions"> };

export function createInvoiceProcessor(
  dependencies: InvoiceProcessorDependencies,
): (job: InvoiceJob) => Promise<InvoiceProcessResult> {
  const {
    repository,
    issuers,
    keyProvider,
    signatureProvider,
    authClient,
    receptionClient,
    scheduleFollowUp,
    policy,
  } = dependencies;
  const generateXml = dependencies.generateXml ?? generateElectronicDocumentXml;
  const validateXml = dependencies.validateXml;
  const now = dependencies.now ?? (() => new Date());
  const random = dependencies.random ?? Math.random;

  /**
   * When each `issuerId:environment` last had its verdict written -- either a
   * rejection recorded or one withdrawn -- and, separately, when it last
   * produced a log line. Both are keyed outside `processInvoice` so they span
   * the jobs of one worker process, which is the whole point: the churn being
   * avoided is a queue of documents sharing one credential.
   *
   * Two maps rather than one "we did something about this credential" stamp,
   * because they gate different things and merging them would let a log line
   * about our own misconfiguration swallow the write of a real rejection
   * arriving moments later. Both are pruned on use (see
   * {@link CREDENTIAL_NOTICE_INTERVAL_MS}), so they hold only the credentials
   * seen in the last window rather than every issuer the process ever saw.
   */
  const verdictWrittenAt = new Map<string, number>();
  const unjudgeableLoggedAt = new Map<string, number>();

  return async function processInvoice(
    job: InvoiceJob,
  ): Promise<InvoiceProcessResult> {
    const invoiceId = job.invoiceId;
    let transitions = 0;

    /** Commit one CAS transition, counting it when it wins. */
    async function commit(
      row: ProcessorInvoiceRow,
      to: InvoiceStatus,
      eventType: string,
      detail?: unknown,
      bookkeeping?: TransitionBookkeeping,
    ): Promise<ProcessorInvoiceRow | null> {
      const updated = await repository.transition({
        invoiceId: row.id,
        from: row.status,
        to,
        eventType,
        detail,
        bookkeeping,
      });
      if (updated) {
        transitions += 1;
      }
      return updated;
    }

    function done(
      result: Omit<InvoiceProcessResult, "invoiceId" | "transitions">,
    ): StepResult {
      return { kind: "done", result };
    }

    // -- terminal / failure outcomes -------------------------------------

    async function terminal(
      row: ProcessorInvoiceRow,
      to: "accepted" | "rejected",
      detail: unknown,
    ): Promise<StepResult> {
      const updated = await commit(row, to, to, detail);
      if (!updated) {
        return { kind: "reload" };
      }
      return done({ status: to, outcome: "terminal" });
    }

    async function permanentError(
      row: ProcessorInvoiceRow,
      stage: string,
      reason: string,
    ): Promise<StepResult> {
      const updated = await commit(
        row,
        "permanent_error",
        "permanent_error",
        { stage, reason },
        { lastError: reason },
      );
      if (!updated) {
        return { kind: "reload" };
      }
      return done({ status: "permanent_error", outcome: "terminal" });
    }

    async function scheduleRetry(
      row: ProcessorInvoiceRow,
      stage: string,
      error: unknown,
    ): Promise<StepResult> {
      const summary = summarizeError(error);
      const attempts = row.attempts + 1;
      if (attempts > policy.maxAttempts) {
        return permanentError(
          row,
          stage,
          `retry budget exhausted after ${row.attempts} attempts: ${summary}`,
        );
      }

      const retryAfterSeconds =
        error instanceof HaciendaRateLimitError
          ? error.retryAfterSeconds
          : undefined;
      const delayMs = computeBackoffDelayMs(
        attempts,
        policy,
        random,
        retryAfterSeconds,
      );
      const nextAttemptAt = new Date(now().getTime() + delayMs);
      const updated = await commit(
        row,
        "retry_pending",
        "retry_scheduled",
        { stage, attempts, delayMs, error: summary },
        {
          attempts,
          nextAttemptAt,
          retryFromStatus: row.status,
          lastError: summary,
        },
      );
      if (!updated) {
        return { kind: "reload" };
      }
      await scheduleFollowUp(row.id, delayMs, `retry-${attempts}`);
      return done({
        status: "retry_pending",
        outcome: "scheduled",
        scheduled: { reason: "retry", delayMs },
      });
    }

    /**
     * Classify a failure raised while talking to Hacienda.
     *
     * A fiscal rejection is matched FIRST and by its own type, so no future
     * refactor of the generic retryable/non-retryable branches below can ever
     * put a `rechazado` document back into automatic retry.
     */
    async function handleFailure(
      row: ProcessorInvoiceRow,
      stage: string,
      error: unknown,
    ): Promise<StepResult> {
      if (error instanceof HaciendaFiscalRejectionError) {
        await saveResponseXml(row, error.responseXml);
        return terminal(row, "rejected", {
          stage,
          state: "rechazado",
          error: summarizeError(error),
        });
      }
      if (error instanceof HaciendaReceptionError) {
        return error.retryable
          ? scheduleRetry(row, stage, error)
          : permanentError(row, stage, summarizeError(error));
      }
      if (error instanceof HaciendaAuthError) {
        // Token acquisition failed (IdP down, credentials rejected). Bounded
        // retryable: a rejected credential simply exhausts the budget -- and
        // is now recorded, so the panel stops calling it green.
        await recordDefinitiveAuthRejection(row, error);
        return scheduleRetry(row, stage, error);
      }
      // Not a fiscal failure at all (database outage, programming error):
      // surface it so BullMQ retries the job. Resuming is safe by design.
      throw error;
    }

    /**
     * Whether this credential may cost a write (or a log line) again yet.
     */
    function withinNoticeWindow(
      memo: Map<string, number>,
      key: string,
      at: number,
    ): boolean {
      const last = memo.get(key);
      return last !== undefined && at - last < CREDENTIAL_NOTICE_INTERVAL_MS;
    }

    /**
     * Stamp a notice, pruning the ones that have aged out of the window --
     * which is what keeps the memo bounded to the credentials seen recently
     * rather than every issuer the process has ever filed for.
     */
    function rememberNotice(
      memo: Map<string, number>,
      key: string,
      at: number,
    ): void {
      for (const [seen, noticedAt] of memo) {
        if (at - noticedAt >= CREDENTIAL_NOTICE_INTERVAL_MS) {
          memo.delete(seen);
        }
      }
      memo.set(key, at);
    }

    /** The credential a row files against, as both memos key it. */
    function credentialKey(row: ProcessorInvoiceRow): string {
      return `${row.issuerId}:${row.environment}`;
    }

    /**
     * Follows the `errorName`-only convention in `worker.ts` / `server.ts`:
     * no message, no response body, no username. That our bookkeeping failed
     * is worth an operator's attention; the text of the failure is not worth
     * the risk of carrying a credential into a log line.
     */
    function logCredentialBookkeepingFailure(
      row: ProcessorInvoiceRow,
      message: string,
      error: unknown,
    ): void {
      console.error(message, {
        invoiceId: row.id,
        issuerId: row.issuerId,
        environment: row.environment,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }

    /**
     * Record a rejection Hacienda issued while this document was being filed.
     *
     * Credentials verified once can rot afterwards -- a password rotated in
     * ATV, an account locked. Nothing re-checks them on a schedule, so the
     * panel would go on showing the verdict from the day they were saved
     * while every document silently failed at authentication. Filing is where
     * that is discovered, so filing is where it is written down.
     *
     * ## The verdict is the preflight's, not a second opinion
     *
     * `classifyVerificationFailure` (`issuers/service.ts`) decides, because
     * both paths write the same two columns on the same row: a rule of our
     * own would let a save and a filing disagree about what a taxpayer is
     * accused of, depending only on which observed the refusal. A rejection
     * is therefore only ever Hacienda's own `invalid_grant`; an IdP that was
     * unreachable, or that refused OUR request, has judged nobody and leaves
     * the row alone.
     *
     * ## A success writes only to withdraw an accusation
     *
     * The accepting path does not record a success -- see
     * `withdrawStaleCredentialRejection`, whose write is a no-op on any row
     * that is not currently accusing the taxpayer.
     *
     * ## The write may fail, and the filing must not
     *
     * The document's fate belongs to Hacienda, not to our bookkeeping. A
     * verdict we could not store is a worse panel, never a worse invoice, so
     * a failed write is logged and swallowed and the caller goes on to
     * schedule the retry it was always going to schedule.
     */
    async function recordDefinitiveAuthRejection(
      row: ProcessorInvoiceRow,
      error: HaciendaAuthError,
    ): Promise<void> {
      const key = credentialKey(row);
      const at = now().getTime();

      // Classified unconditionally, with only the ANNOUNCEMENT gated: an
      // `invalid_client` lasts as long as the misconfiguration does and would
      // otherwise write one log line per document for hours. Deciding the
      // verdict first, and quietly, is what keeps going silent from ever
      // changing what we conclude the failure was.
      const mayLog = !withinNoticeWindow(unjudgeableLoggedAt, key, at);
      const verdict = classifyVerificationFailure(error, {
        issuerId: row.issuerId,
        environment: row.environment,
        logUnjudgeable: mayLog,
      });
      if (mayLog) {
        // Stamped whether or not the classifier had anything to announce. A
        // minute of silence about a credential that merely timed out costs
        // nothing, and tracking which failures actually logged would mean
        // reimplementing the classifier's own rule out here.
        rememberNotice(unjudgeableLoggedAt, key, at);
      }

      // `detail` is non-null for a rejection by construction. Checking it
      // keeps a later change to the classifier from writing a null error --
      // which the column reads as "accepted", the one direction that must
      // never happen by accident.
      if (verdict.outcome !== "rejected" || verdict.detail === null) {
        return;
      }
      if (withinNoticeWindow(verdictWrittenAt, key, at)) {
        return;
      }

      try {
        await issuers.recordCredentialVerification(
          row.issuerId,
          row.environment,
          {
            verifiedAt: new Date(at),
            // Redacted where it was thrown (`hacienda/auth-client.ts`) and
            // length-capped by the classifier, so no secret and no unbounded
            // IdP page reaches the column.
            error: verdict.detail,
          },
        );
      } catch (writeError) {
        logCredentialBookkeepingFailure(
          row,
          "Could not record a Hacienda credential rejection",
          writeError,
        );
        // Deliberately not stamped: the verdict is still unwritten, so the
        // next document for this credential should try again.
        return;
      }

      rememberNotice(verdictWrittenAt, key, at);
    }

    /**
     * Withdraw a rejection -- this worker's or a save's -- once a bearer token
     * has been obtained for the same credential again.
     *
     * Only a credential save ever writes an ACCEPTANCE. Without this, a
     * rejection recorded at filing time is a claim the engine can make and
     * never take back: a taxpayer whose ATV account locked for an hour would
     * go on being told "Hacienda refused your credentials" while every
     * document filed perfectly well. That is the mirror image of the failure
     * `recordDefinitiveAuthRejection` exists to prevent, and the worse half,
     * because the accusation is the durable one.
     *
     * ## What the caller has actually established, and what it has not
     *
     * `getAccessToken` (`hacienda/auth-client.ts`) answers from a cache keyed
     * on `(environment, username)`, refreshes a near-expiry token with a
     * `refresh_token` grant, and falls back to a full password grant only
     * when there is no usable refresh token or the refresh itself is refused.
     * So reaching here proves a token exists for this credential right now --
     * that filing works -- and NOT that the stored password was presented to
     * Hacienda and accepted.
     *
     * The gap is real and bounded. An ATV account locks; the save path's
     * preflight records `rejected` and is right to (it calls `invalidate`
     * first, so it made a password grant and saw the truth); this worker,
     * still holding a live refresh token, keeps minting access tokens and
     * withdrawing that rejection. That lasts until the cached refresh token
     * expires (`refresh_expires_in`, less the 30s early-refresh margin) or a
     * reception 401 makes `withAccessToken` call `invalidate`. The next
     * password grant is refused, and `recordDefinitiveAuthRejection` records
     * the rejection again.
     *
     * That window is deliberate, not tolerated. The question this feeds is
     * "can this taxpayer invoice", and throughout the window the answer is
     * genuinely yes -- documents are being filed and accepted. It is also the
     * forgiving direction: the engine withdraws an accusation slightly too
     * eagerly and never makes one it did not observe, which is the right way
     * round for machinery whose failure mode is defaming a customer.
     *
     * ## Still not a write on the hot path
     *
     * `clearCredentialRejection` is conditional on a rejection actually being
     * stored, so in the ordinary case it matches no row and changes nothing.
     * The notice window holds even that statement to once a minute per
     * credential rather than once per document.
     *
     * A failure is swallowed for the same reason as above: a filing Hacienda
     * accepted must not be undone by our bookkeeping.
     */
    async function withdrawStaleCredentialRejection(
      row: ProcessorInvoiceRow,
    ): Promise<void> {
      const key = credentialKey(row);
      const at = now().getTime();
      if (withinNoticeWindow(verdictWrittenAt, key, at)) {
        return;
      }

      try {
        await issuers.clearCredentialRejection(
          row.issuerId,
          row.environment,
          new Date(at),
        );
      } catch (writeError) {
        logCredentialBookkeepingFailure(
          row,
          "Could not withdraw a Hacienda credential rejection",
          writeError,
        );
        return;
      }

      rememberNotice(verdictWrittenAt, key, at);
    }

    async function saveResponseXml(
      row: ProcessorInvoiceRow,
      responseXml: Uint8Array | undefined,
    ): Promise<void> {
      if (responseXml === undefined || responseXml.length === 0) {
        return;
      }
      await repository.saveArtifact(
        row.id,
        HACIENDA_RESPONSE_ARTIFACT,
        responseXml,
      );
    }

    // -- stage: queued -> generated --------------------------------------

    async function runGenerate(row: ProcessorInvoiceRow): Promise<StepResult> {
      const existing = await repository.findArtifact(
        row.id,
        GENERATED_XML_ARTIFACT,
      );
      if (!existing) {
        if (!row.input || !row.calculated) {
          return permanentError(
            row,
            "generate",
            "the invoice has no frozen input/calculated snapshot to generate from",
          );
        }
        let xml: string;
        try {
          xml = generateXml(row.documentType, row.input, row.calculated);
        } catch (error) {
          return permanentError(row, "generate", summarizeError(error));
        }
        if (validateXml) {
          const validation = await validateXml(row.documentType, xml);
          if (!validation.valid) {
            return permanentError(
              row,
              "generate",
              `generated document failed pre-signature XSD validation: ${validation.errors.join("; ")}`,
            );
          }
        }
        await repository.saveArtifact(
          row.id,
          GENERATED_XML_ARTIFACT,
          encodeXml(xml),
        );
      }

      const updated = await commit(row, "generated", "generated", {
        artifact: GENERATED_XML_ARTIFACT,
        reused: existing !== null,
      });
      return updated ? { kind: "continue", row: updated } : { kind: "reload" };
    }

    // -- stage: generated -> signed --------------------------------------

    async function runSign(row: ProcessorInvoiceRow): Promise<StepResult> {
      const alreadySigned = await repository.findArtifact(
        row.id,
        SIGNED_XML_ARTIFACT,
      );

      if (!alreadySigned) {
        const generated = await repository.findArtifact(
          row.id,
          GENERATED_XML_ARTIFACT,
        );
        if (!generated) {
          return permanentError(
            row,
            "sign",
            "the generated_xml artifact is missing for a generated invoice",
          );
        }
        const profile = await issuers.findIssuerProfileById(row.issuerId);
        if (!profile) {
          return permanentError(
            row,
            "sign",
            "the issuer profile holding the signing certificate no longer exists",
          );
        }

        // Fresh buffers per signing attempt: the provider zeroes both in a
        // `finally`, so a cached copy would be unusable on any later call.
        let pkcs12: Uint8Array;
        let password: Uint8Array;
        try {
          [pkcs12, password] = await Promise.all([
            keyProvider.open(profile.certificateP12),
            keyProvider.open(profile.certificatePassword),
          ]);
        } catch (error) {
          // A decrypt failure is deterministic: the stored envelope does not
          // open under this master key (rotated key, corrupted row, or a value
          // stored unencrypted). Retrying the identical bytes cannot help, so it
          // is terminal — letting it escape here would instead throw out of the
          // processor and leave BullMQ retrying forever.
          return permanentError(
            row,
            "sign",
            `the stored signing certificate could not be decrypted with the configured master key: ${summarizeError(error)}`,
          );
        }

        let signedXml: string;
        try {
          signedXml = await signatureProvider.signXml(
            decodeXml(generated),
            pkcs12,
            password,
          );
        } catch (error) {
          // Signing failures are deterministic (wrong password, expired or
          // malformed certificate): retrying the identical inputs cannot help.
          return permanentError(row, "sign", summarizeError(error));
        }

        await repository.saveArtifact(
          row.id,
          SIGNED_XML_ARTIFACT,
          encodeXml(signedXml),
        );
      }

      const updated = await commit(row, "signed", "signed", {
        artifact: SIGNED_XML_ARTIFACT,
        reused: alreadySigned !== null,
      });
      return updated ? { kind: "continue", row: updated } : { kind: "reload" };
    }

    // -- Hacienda access ---------------------------------------------------

    /**
     * Run one reception-API operation with a bearer token, recovering from a
     * 401 exactly once by invalidating the cached token and re-authenticating
     * (authentication recovery). A second 401 is surfaced as the retryable error
     * it is.
     */
    async function withAccessToken<T>(
      row: ProcessorInvoiceRow,
      operation: (accessToken: string) => Promise<T>,
    ): Promise<T> {
      const credential = await issuers.findEnvironmentCredential(
        row.issuerId,
        row.environment,
      );
      if (!credential) {
        throw new MissingCredentialError(row.environment);
      }
      const environment = row.environment as HaciendaEnvironment;
      const username = credential.haciendaUsername;

      const authenticate = async (): Promise<string> => {
        // Decrypted fresh on every attempt, and the plaintext buffer is zeroed
        // as soon as the auth client's string-typed contract has consumed it
        // (the string itself is unscrubbable — see `HaciendaAuthClient`).
        let passwordBytes: Uint8Array;
        try {
          passwordBytes = await keyProvider.open(credential.haciendaPassword);
        } catch (error) {
          // Deterministic, exactly as at the signing stage: the stored envelope
          // does not open under this master key. Raised as a typed error so the
          // callers below turn it into a permanent error instead of letting it
          // escape into an unbounded BullMQ retry.
          throw new UndecryptableCredentialError(error);
        }
        let accessToken: string;
        try {
          accessToken = await authClient.getAccessToken(environment, {
            username,
            password: new TextDecoder().decode(passwordBytes),
          });
        } finally {
          passwordBytes.fill(0);
        }
        // A token exists for this credential, so filing works. The token may
        // have come from the cache or a refresh grant rather than a fresh
        // password check -- see `withdrawStaleCredentialRejection` for how far
        // that lets a withdrawal outrun the truth, and why that is the right
        // way round.
        await withdrawStaleCredentialRejection(row);
        return accessToken;
      };

      try {
        return await operation(await authenticate());
      } catch (error) {
        if (!(error instanceof HaciendaAuthenticationError)) {
          throw error;
        }
        authClient.invalidate(environment, username);
        return operation(await authenticate());
      }
    }

    // -- stage: signed -> submitted -> processing -------------------------

    /**
     * @param mayPostBlind Only the invocation that just won the
     * `signed -> submitted` CAS knows no POST has ever been made for this
     * clave. Every other entry point must query by key first.
     */
    async function runSubmission(
      row: ProcessorInvoiceRow,
      mayPostBlind: boolean,
    ): Promise<StepResult> {
      const signed = await repository.findArtifact(row.id, SIGNED_XML_ARTIFACT);
      if (!signed) {
        return permanentError(
          row,
          "submit",
          "the signed_xml artifact is missing for a signed invoice",
        );
      }
      const clave = row.clave;
      const input = row.input;
      if (!clave || !input) {
        return permanentError(
          row,
          "submit",
          "the invoice has no clave/input snapshot to submit",
        );
      }
      const environment = row.environment as HaciendaEnvironment;
      const receptor = input.receptor?.identificacion;

      try {
        return await withAccessToken(row, async (accessToken) => {
          if (!mayPostBlind) {
            const query = await receptionClient.queryByKey({
              environment,
              accessToken,
              clave,
            });
            if (query.found) {
              return handleReceptionStatus(row, query.status);
            }
            // A definitive 404: Hacienda never received it, so re-POSTing is
            // provably duplicate-free.
          }

          const result = await receptionClient.submit({
            environment,
            accessToken,
            clave,
            fecha: input.fechaEmision,
            emisor: toReceptionParty(input.emisor.identificacion),
            ...(receptor ? { receptor: toReceptionParty(receptor) } : {}),
            signedXml: decodeXml(signed),
          });
          if (result.status) {
            return handleReceptionStatus(row, result.status);
          }
          return enterPolling(row);
        });
      } catch (error) {
        if (
          error instanceof MissingCredentialError ||
          error instanceof UndecryptableCredentialError
        ) {
          return permanentError(row, "submit", error.message);
        }
        return handleFailure(row, "submit", error);
      }
    }

    // -- stage: processing (bounded polling) ------------------------------

    async function runPoll(row: ProcessorInvoiceRow): Promise<StepResult> {
      if (row.pollAttempts >= policy.pollMaxAttempts) {
        return permanentError(
          row,
          "poll",
          `Hacienda did not reach a terminal state within ${policy.pollMaxAttempts} polls; this invoice needs attention`,
        );
      }
      const clave = row.clave;
      if (!clave) {
        return permanentError(row, "poll", "the invoice has no clave to poll");
      }
      const environment = row.environment as HaciendaEnvironment;

      try {
        return await withAccessToken(row, async (accessToken) => {
          const query = await receptionClient.queryByKey({
            environment,
            accessToken,
            clave,
          });
          if (query.found) {
            return handleReceptionStatus(row, query.status);
          }
          // Hacienda has no record of a document we know we submitted. This is
          // most likely its documented eventual-consistency window, so treat it
          // exactly like a non-terminal poll: bounded, and it surfaces as
          // `permanent_error` if it never resolves.
          return enterPolling(row);
        });
      } catch (error) {
        if (
          error instanceof MissingCredentialError ||
          error instanceof UndecryptableCredentialError
        ) {
          return permanentError(row, "poll", error.message);
        }
        return handleFailure(row, "poll", error);
      }
    }

    /**
     * Terminal states are committed here; a non-terminal one persists progress
     * and hands the rest of the wait to a delayed queue job, so the worker is
     * never held open waiting on Hacienda.
     */
    async function handleReceptionStatus(
      row: ProcessorInvoiceRow,
      status: ReceptionStatus,
    ): Promise<StepResult> {
      if (status.state === "rechazado") {
        // Gated on the state itself, not on a success boolean: a rejection is a
        // terminal fiscal verdict and is never retried.
        await saveResponseXml(row, status.responseXml);
        return terminal(row, "rejected", { state: status.state });
      }
      if (status.state === "aceptado") {
        await saveResponseXml(row, status.responseXml);
        return terminal(row, "accepted", { state: status.state });
      }
      return enterPolling(row, status.state);
    }

    async function enterPolling(
      row: ProcessorInvoiceRow,
      state?: string,
    ): Promise<StepResult> {
      const delayMs = computePollDelayMs(policy, random);
      const alreadyPolling = row.status === "processing";
      const pollAttempts = alreadyPolling
        ? row.pollAttempts + 1
        : row.pollAttempts;

      const updated = await commit(
        row,
        "processing",
        alreadyPolling ? "poll_scheduled" : "processing",
        { state: state ?? "unknown", pollAttempts, delayMs },
        { pollAttempts },
      );
      if (!updated) {
        return { kind: "reload" };
      }
      // The token carries BOTH counters: a retry can bring an invoice back
      // through `submitted -> processing` with `pollAttempts` unchanged, and a
      // job id that repeated a previous one would be silently swallowed by
      // BullMQ's id-based dedup, stranding the invoice.
      await scheduleFollowUp(
        row.id,
        delayMs,
        `poll-${row.attempts}-${pollAttempts}`,
      );
      return done({
        status: "processing",
        outcome: "scheduled",
        scheduled: { reason: "poll", delayMs },
      });
    }

    // -- stage: retry_pending --------------------------------------------

    async function runRetryPending(
      row: ProcessorInvoiceRow,
    ): Promise<StepResult> {
      const nextAttemptAt = row.nextAttemptAt;
      const remainingMs =
        nextAttemptAt === null ? 0 : nextAttemptAt.getTime() - now().getTime();
      if (remainingMs > 0) {
        // Woken early (duplicate delivery, manual retry): re-arm and do nothing.
        await scheduleFollowUp(row.id, remainingMs, `retry-${row.attempts}`);
        return done({
          status: "retry_pending",
          outcome: "scheduled",
          scheduled: { reason: "retry", delayMs: remainingMs },
        });
      }

      const resumeAt = row.retryFromStatus ?? "queued";
      const updated = await commit(
        row,
        resumeAt,
        "retry_resumed",
        { attempts: row.attempts, resumeAt },
        { nextAttemptAt: null },
      );
      return updated ? { kind: "continue", row: updated } : { kind: "reload" };
    }

    // -- dispatch ---------------------------------------------------------

    async function runStage(row: ProcessorInvoiceRow): Promise<StepResult> {
      switch (row.status) {
        case "draft":
          // A draft has no clave, no number and no frozen snapshot: it must
          // never be processed, and no amount of retrying changes that.
          return done({ status: "draft", outcome: "ignored", reason: "not_ready" });
        case "finalized": {
          // The service enqueues and then flips finalized -> queued; a crash
          // between the two leaves a real job pointing at a `finalized` row.
          // Self-heal forward rather than stranding a numbered invoice.
          const updated = await commit(row, "queued", "queued");
          return updated
            ? { kind: "continue", row: updated }
            : { kind: "reload" };
        }
        case "queued":
          return runGenerate(row);
        case "generated":
          return runSign(row);
        case "signed": {
          // Durable "a POST is about to happen" marker, committed BEFORE the
          // first POST so a crash mid-submission can never lead to a blind
          // duplicate submission after a restart.
          const updated = await commit(row, "submitted", "submission_started");
          if (!updated) {
            return { kind: "reload" };
          }
          return runSubmission(updated, true);
        }
        case "submitted":
          return runSubmission(row, false);
        case "processing":
          return runPoll(row);
        case "retry_pending":
          return runRetryPending(row);
        case "accepted":
        case "rejected":
        case "permanent_error":
          return done({ status: row.status, outcome: "terminal" });
        default:
          return done({
            status: row.status,
            outcome: "ignored",
            reason: "not_ready",
          });
      }
    }

    // -- driver -----------------------------------------------------------

    let row = await repository.loadForProcessing(invoiceId);
    if (!row) {
      return {
        invoiceId,
        status: null,
        outcome: "ignored",
        transitions,
        reason: "invoice_not_found",
      };
    }

    for (let step = 0; step < MAX_STEPS_PER_INVOCATION; step += 1) {
      const outcome = await runStage(row);
      if (outcome.kind === "continue") {
        row = outcome.row;
        continue;
      }
      if (outcome.kind === "reload") {
        const reloaded = await repository.loadForProcessing(invoiceId);
        if (!reloaded) {
          return {
            invoiceId,
            status: null,
            outcome: "ignored",
            transitions,
            reason: "invoice_not_found",
          };
        }
        if (
          reloaded.status === row.status &&
          TERMINAL_STATUSES.includes(reloaded.status)
        ) {
          break;
        }
        row = reloaded;
        continue;
      }
      return { invoiceId, transitions, ...outcome.result };
    }

    return {
      invoiceId,
      status: row.status,
      outcome: TERMINAL_STATUSES.includes(row.status) ? "terminal" : "ignored",
      transitions,
      ...(TERMINAL_STATUSES.includes(row.status)
        ? {}
        : { reason: "step_limit" as const }),
    };
  };
}

/** The stored Hacienda password does not decrypt under the configured master key. */
class UndecryptableCredentialError extends Error {
  constructor(cause: unknown) {
    super(
      `the stored Hacienda credential could not be decrypted with the configured master key: ${summarizeError(cause)}`,
    );
    this.name = "UndecryptableCredentialError";
  }
}

/** No Hacienda credential is stored for this issuer/environment — unfixable by retrying. */
class MissingCredentialError extends Error {
  constructor(environment: string) {
    super(
      `no Hacienda credential is configured for this issuer in the '${environment}' environment`,
    );
    this.name = "MissingCredentialError";
  }
}
