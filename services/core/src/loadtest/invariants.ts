/**
 * The adjudicator for a load or chaos run.
 *
 * ## Why this is separate from the driver
 *
 * Three reasons, all of them about trusting the answer:
 *
 * 1. **A crashed run is still adjudicable.** The checks read rows, not the
 *    driver's memory, so a run killed at 3am can still be judged in the
 *    morning.
 * 2. **They are unit-testable.** A checker that silently returns `[]` turns
 *    every overnight run into a green light that means nothing, so each check
 *    is proven to fire against a hand-built violation.
 * 3. **They outlive the runs.** These are the invariants the system must hold
 *    always; the load run is merely the most likely place to catch them
 *    breaking.
 *
 * ## What is NOT enforced by the database
 *
 * `clave` has a unique index. **The consecutive does not.** Nothing in the
 * schema prevents two invoices in the same (issuer, environment, branch,
 * terminal, documentType) group from carrying the same `consecutive` — the only
 * thing standing between a lost row lock and two documents filed under one
 * fiscal number is the `SELECT ... FOR UPDATE` in `allocateNumbering`. That is
 * precisely why `no_duplicate_consecutive` is checked here rather than assumed,
 * and why a load run is the thing that can prove it.
 */

/** One invoice row, projected to the columns the invariants reason about. */
export interface LoadInvoiceRow {
  id: string;
  documentType: string;
  environment: string;
  branchCode: string;
  terminalCode: string;
  /** Raw sequence value consumed at finalization; null while still a draft. */
  consecutive: number | null;
  numeroConsecutivo: string | null;
  clave: string | null;
  status: string;
}

/** One sequences row: the counter the invoices above were drawn from. */
export interface LoadSequenceRow {
  environment: string;
  branchCode: string;
  terminalCode: string;
  documentType: string;
  nextConsecutiveNumber: number;
}

export interface InvariantViolation {
  /** Stable identifier, so a report can be diffed between runs. */
  invariant: string;
  /** One sentence, written for someone reading the report cold. */
  detail: string;
  /** Enough to find the offending rows without re-running anything. */
  evidence: Record<string, unknown>;
}

export interface InvariantInput {
  invoices: readonly LoadInvoiceRow[];
  sequences: readonly LoadSequenceRow[];
  /**
   * Creates the API accepted. Supplied by the driver so the database can be
   * held to what the client was told, not merely to internal consistency.
   */
  acceptedCreates?: number;
  /** Creates the API refused. Every one of them must have consumed nothing. */
  refusedCreates?: number;
  /** POSTs the Hacienda stub received, per clave. */
  submissionsByClave?: Readonly<Record<string, number>>;
  /**
   * How many of THAT clave's POSTs Hacienda answered 5xx without recording.
   * Each one is a confirmed "never received" and legitimises exactly one
   * re-POST of that clave.
   *
   * Per clave, not in aggregate. A global budget cannot tell "clave A was lost
   * twice" apart from "A and B were each lost once, and A was re-POSTed twice"
   * -- and the second of those is a duplicate fiscal filing.
   */
  lostByClave?: Readonly<Record<string, number>>;
  /**
   * How many of that clave's POSTs Hacienda ANSWERED and declined without
   * taking the document -- a 429, and by the same reasoning a 400/401.
   *
   * These licence a re-POST too, and for a stronger reason than a loss does:
   * nothing was ever ambiguous. `reception-client.ts` treats them as
   * non-ambiguous explicitly. Omitting this category made the checker report a
   * throttled-then-retried document as a duplicate filing, which it is not.
   */
  refusedByClave?: Readonly<Record<string, number>>;
  /**
   * Whether the run reached a quiescent state. A run stopped at its deadline
   * has a legitimate reason for stragglers, and reporting them as fiscal
   * violations would bury the real ones. Defaults to true.
   */
  drained?: boolean;
}

/** Statuses from which an invoice will never move again. */
const TERMINAL_STATUSES = new Set(["accepted", "rejected", "permanent_error"]);

/** Statuses that legitimately hold no consecutive: nothing has been allocated yet. */
const PRE_ALLOCATION_STATUSES = new Set(["draft"]);

/** The composite key one `sequences` row governs. */
function groupKey(row: {
  environment: string;
  branchCode: string;
  terminalCode: string;
  documentType: string;
}): string {
  return [row.environment, row.branchCode, row.terminalCode, row.documentType].join("|");
}

function groupEvidence(key: string): Record<string, string> {
  const [environment, branchCode, terminalCode, documentType] = key.split("|");
  return {
    environment: environment ?? "",
    branchCode: branchCode ?? "",
    terminalCode: terminalCode ?? "",
    documentType: documentType ?? "",
  };
}

/**
 * `NumeroConsecutivo` = branchCode(3) + terminalCode(5) + tipoDocumento(2) +
 * consecutive(10), per `fiscal/numbering.ts`. Re-derived here rather than
 * imported so the check is an independent oracle: importing the formatter would
 * make this assert the formatter against itself.
 */
function consecutiveDisagrees(row: LoadInvoiceRow): string | undefined {
  const numero = row.numeroConsecutivo;
  if (numero === null || row.consecutive === null) return undefined;
  if (!/^\d{20}$/.test(numero)) return `is not 20 digits`;

  const branch = numero.slice(0, 3);
  const terminal = numero.slice(3, 8);
  const tail = numero.slice(10, 20);

  if (branch !== row.branchCode.padStart(3, "0")) {
    return `carries branch ${branch}, row says ${row.branchCode}`;
  }
  if (terminal !== row.terminalCode.padStart(5, "0")) {
    return `carries terminal ${terminal}, row says ${row.terminalCode}`;
  }
  if (tail !== String(row.consecutive).padStart(10, "0")) {
    return `carries consecutive ${tail}, row says ${row.consecutive}`;
  }
  return undefined;
}

export function checkFiscalInvariants(input: InvariantInput): InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  const drained = input.drained ?? true;

  const allocated = input.invoices.filter((row) => row.consecutive !== null);

  // -- Numbering, per sequence group ---------------------------------------

  const byGroup = new Map<string, LoadInvoiceRow[]>();
  for (const row of allocated) {
    const key = groupKey(row);
    const bucket = byGroup.get(key);
    if (bucket === undefined) byGroup.set(key, [row]);
    else bucket.push(row);
  }

  for (const [key, rows] of byGroup) {
    const seen = new Map<number, string[]>();
    for (const row of rows) {
      const ids = seen.get(row.consecutive ?? -1);
      if (ids === undefined) seen.set(row.consecutive ?? -1, [row.id]);
      else ids.push(row.id);
    }

    for (const [consecutive, ids] of seen) {
      if (ids.length > 1) {
        violations.push({
          invariant: "no_duplicate_consecutive",
          detail:
            `${ids.length} invoices share consecutive ${consecutive} in one sequence group. ` +
            `Two documents filed under one NumeroConsecutivo is a fiscal collision the tax ` +
            `authority resolves against the taxpayer.`,
          evidence: { ...groupEvidence(key), consecutive, invoiceIds: ids },
        });
      }
    }

    const values = [...seen.keys()].sort((a, b) => a - b);
    const min = values[0];
    const max = values[values.length - 1];
    if (min !== undefined && max !== undefined) {
      const missing: number[] = [];
      for (let value = min; value <= max; value += 1) {
        if (!seen.has(value)) missing.push(value);
      }
      if (missing.length > 0) {
        violations.push({
          invariant: "no_gap_in_consumed_range",
          detail:
            `${missing.length} consecutive value(s) between ${min} and ${max} belong to no ` +
            `invoice. A consumed-then-abandoned consecutive is a permanent hole in a fiscal ` +
            `sequence and cannot be backfilled.`,
          evidence: {
            ...groupEvidence(key),
            missing: missing.slice(0, 50),
            missingCount: missing.length,
          },
        });
      }

      const counter = input.sequences.find((row) => groupKey(row) === key);
      if (counter !== undefined && counter.nextConsecutiveNumber !== max + 1) {
        violations.push({
          invariant: "sequence_matches_consumed",
          detail:
            `The sequence counter is at ${counter.nextConsecutiveNumber} but the highest ` +
            `persisted consecutive is ${max}. ` +
            (counter.nextConsecutiveNumber > max + 1
              ? `${counter.nextConsecutiveNumber - max - 1} number(s) were consumed and lost.`
              : `The counter is behind its own documents; the next issue would collide.`),
          evidence: {
            ...groupEvidence(key),
            nextConsecutiveNumber: counter.nextConsecutiveNumber,
            highestPersisted: max,
          },
        });
      }
    }
  }

  // -- Document identity ----------------------------------------------------

  const byClave = new Map<string, string[]>();
  for (const row of input.invoices) {
    if (row.clave === null) continue;
    const ids = byClave.get(row.clave);
    if (ids === undefined) byClave.set(row.clave, [row.id]);
    else ids.push(row.id);
  }
  for (const [clave, ids] of byClave) {
    if (ids.length > 1) {
      violations.push({
        invariant: "no_duplicate_clave",
        detail: `${ids.length} invoices share clave ${clave}.`,
        evidence: { clave, invoiceIds: ids },
      });
    }
  }

  for (const row of allocated) {
    const disagreement = consecutiveDisagrees(row);
    if (disagreement !== undefined) {
      violations.push({
        invariant: "numero_consecutivo_matches_consecutive",
        detail:
          `Invoice ${row.id}'s NumeroConsecutivo ${disagreement}. The number on the document ` +
          `and the number the sequence handed out must be the same number.`,
        evidence: {
          invoiceId: row.id,
          numeroConsecutivo: row.numeroConsecutivo,
          consecutive: row.consecutive,
          branchCode: row.branchCode,
          terminalCode: row.terminalCode,
        },
      });
    }
  }

  // -- Allocation happens only after every refusal --------------------------

  for (const row of input.invoices) {
    if (PRE_ALLOCATION_STATUSES.has(row.status) && row.consecutive !== null) {
      violations.push({
        invariant: "draft_holds_no_consecutive",
        detail:
          `Invoice ${row.id} is a ${row.status} yet holds consecutive ${row.consecutive}. ` +
          `A number was allocated before every refusal had fired.`,
        evidence: { invoiceId: row.id, status: row.status, consecutive: row.consecutive },
      });
    }

    const parts = [row.consecutive, row.numeroConsecutivo, row.clave];
    const present = parts.filter((part) => part !== null).length;
    if (present !== 0 && present !== parts.length) {
      violations.push({
        invariant: "finalized_row_is_complete",
        detail:
          `Invoice ${row.id} carries only part of its fiscal identity. A row holding a ` +
          `consecutive without a clave (or the reverse) is a half-finished allocation.`,
        evidence: {
          invoiceId: row.id,
          status: row.status,
          consecutive: row.consecutive,
          numeroConsecutivo: row.numeroConsecutivo,
          clave: row.clave,
        },
      });
    }
  }

  if (input.acceptedCreates !== undefined) {
    const persisted = input.invoices.length;
    if (persisted !== input.acceptedCreates) {
      violations.push({
        invariant: "accepted_creates_match_invoices",
        detail:
          `The API reported accepting ${input.acceptedCreates} create(s) but ${persisted} ` +
          `invoice row(s) exist. Either a refusal consumed a row or an accepted create never ` +
          `persisted.`,
        evidence: {
          acceptedCreates: input.acceptedCreates,
          refusedCreates: input.refusedCreates ?? null,
          persisted,
        },
      });
    }
  }

  // -- After the drain ------------------------------------------------------

  if (drained) {
    const stragglers = input.invoices.filter(
      (row) => !TERMINAL_STATUSES.has(row.status) && !PRE_ALLOCATION_STATUSES.has(row.status),
    );
    if (stragglers.length > 0) {
      violations.push({
        invariant: "all_invoices_terminal",
        detail:
          `${stragglers.length} invoice(s) never reached a terminal status. A stuck document ` +
          `is an unfiled document.`,
        evidence: {
          count: stragglers.length,
          sample: stragglers.slice(0, 20).map((row) => ({ id: row.id, status: row.status })),
        },
      });
    }
  }

  // -- Submissions ----------------------------------------------------------

  if (input.submissionsByClave !== undefined) {
    const lostByClave = input.lostByClave ?? {};
    const refusedByClave = input.refusedByClave ?? {};
    const unexplained: {
      clave: string;
      posts: number;
      lost: number;
      refused: number;
    }[] = [];

    for (const [clave, posts] of Object.entries(input.submissionsByClave)) {
      const lost = lostByClave[clave] ?? 0;
      const refused = refusedByClave[clave] ?? 0;
      // One first attempt, plus one re-POST for every POST that definitively
      // did NOT leave the document with Hacienda: one it confirmed losing, or
      // one it explicitly declined. Anything above that was sent while the
      // document's fate was unknown, which is the duplicate filing.
      if (posts > lost + refused + 1) {
        unexplained.push({ clave, posts, lost, refused });
      }
    }

    if (unexplained.length > 0) {
      violations.push({
        invariant: "no_blind_resubmission",
        detail:
          `${unexplained.length} clave(s) were POSTed more times than Hacienda's confirmed ` +
          `losses account for. Re-POSTing a submission whose fate is unknown is a duplicate ` +
          `fiscal filing, which is the failure \`reception-client.ts\` exists to prevent.`,
        evidence: {
          count: unexplained.length,
          claves: unexplained.slice(0, 20),
        },
      });
    }
  }

  return violations;
}
