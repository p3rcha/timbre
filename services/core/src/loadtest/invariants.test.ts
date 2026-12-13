import { describe, expect, test } from "bun:test";

import {
  checkFiscalInvariants,
  type InvariantInput,
  type LoadInvoiceRow,
  type LoadSequenceRow,
} from "./invariants";

/**
 * The adjudicator for a load or chaos run.
 *
 * Throughput is the secondary output of those runs; THIS is the primary one. A
 * run that is fast and violates one of these has failed, and a run that is slow
 * and violates none has passed. So the checker is unit-tested against
 * hand-built rows rather than only exercised by the runs themselves: a checker
 * that silently returns `[]` would turn every overnight run into a green light
 * that means nothing.
 *
 * Every test below builds the violation it is looking for on purpose. There is
 * no test here that asserts a clean input is clean and stops — each invariant
 * is proven to FIRE, because an assertion that only ever sees the passing case
 * cannot tell a working check from an absent one.
 */

function invoice(overrides: Partial<LoadInvoiceRow> = {}): LoadInvoiceRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    documentType: "FE",
    environment: "sandbox",
    branchCode: "001",
    terminalCode: "00001",
    consecutive: 1,
    numeroConsecutivo: "00100001010000000001",
    clave: "506".padEnd(50, "1"),
    status: "accepted",
    ...overrides,
  };
}

/** A row `n` in the same sequence group, consistently numbered. */
function nth(n: number, overrides: Partial<LoadInvoiceRow> = {}): LoadInvoiceRow {
  return invoice({
    id: `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`,
    consecutive: n,
    numeroConsecutivo: `0010000101${String(n).padStart(10, "0")}`,
    clave: `506${String(n).padStart(47, "0")}`,
    ...overrides,
  });
}

function sequence(overrides: Partial<LoadSequenceRow> = {}): LoadSequenceRow {
  return {
    environment: "sandbox",
    branchCode: "001",
    terminalCode: "00001",
    documentType: "FE",
    nextConsecutiveNumber: 4,
    ...overrides,
  };
}

function input(overrides: Partial<InvariantInput> = {}): InvariantInput {
  return {
    invoices: [nth(1), nth(2), nth(3)],
    sequences: [sequence()],
    ...overrides,
  };
}

function names(violations: ReturnType<typeof checkFiscalInvariants>): string[] {
  return violations.map((violation) => violation.invariant);
}

describe("fiscal invariants - a clean run", () => {
  test("a contiguous, fully terminal run reports nothing", () => {
    expect(checkFiscalInvariants(input())).toEqual([]);
  });
});

describe("fiscal invariants - numbering", () => {
  test("two invoices sharing a consecutive is a collision, not a duplicate row", () => {
    // The whole point of the SELECT ... FOR UPDATE on the sequences row. There
    // is no unique index behind it, so this check is the only thing standing
    // between a lost lock and two documents filed under one number.
    const violations = checkFiscalInvariants(
      input({
        invoices: [nth(1), nth(2), { ...nth(3), consecutive: 2 }],
        sequences: [sequence({ nextConsecutiveNumber: 4 })],
      }),
    );

    expect(names(violations)).toContain("no_duplicate_consecutive");
  });

  test("a duplicate consecutive in a DIFFERENT terminal is not a collision", () => {
    // Sequences are per (issuer, environment, branch, terminal, type). Two
    // terminals both holding consecutive 1 is normal and must not be reported,
    // or every multi-terminal run would drown in false positives.
    const violations = checkFiscalInvariants({
      invoices: [
        nth(1),
        // Consecutive 1 again, but everything that identifies it as a
        // different document differs: its own terminal, its own clave, and a
        // NumeroConsecutivo carrying that terminal.
        nth(1, {
          id: "second-terminal",
          terminalCode: "00002",
          numeroConsecutivo: "00100002010000000001",
          clave: `507${String(1).padStart(47, "0")}`,
        }),
      ],
      sequences: [
        sequence({ nextConsecutiveNumber: 2 }),
        sequence({ terminalCode: "00002", nextConsecutiveNumber: 2 }),
      ],
    });

    expect(names(violations)).toEqual([]);
  });

  test("a hole inside the consumed range is a permanent gap in a fiscal sequence", () => {
    const violations = checkFiscalInvariants(
      input({
        invoices: [nth(1), nth(3)],
        sequences: [sequence({ nextConsecutiveNumber: 4 })],
      }),
    );

    expect(names(violations)).toContain("no_gap_in_consumed_range");
  });

  test("a sequence advanced past its last persisted invoice means a number was consumed and lost", () => {
    // The failure mode the codebase's "refuse before allocating" rule exists to
    // prevent: the counter moved, no document carries the number, and the hole
    // is permanent.
    const violations = checkFiscalInvariants(
      input({
        invoices: [nth(1), nth(2), nth(3)],
        sequences: [sequence({ nextConsecutiveNumber: 6 })],
      }),
    );

    expect(names(violations)).toContain("sequence_matches_consumed");
  });

  test("a sequence BEHIND its invoices is reported too", () => {
    // Physically stranger than a gap -- it would mean the counter was rolled
    // back under a persisted document, and the next issue would collide.
    const violations = checkFiscalInvariants(
      input({ sequences: [sequence({ nextConsecutiveNumber: 3 })] }),
    );

    expect(names(violations)).toContain("sequence_matches_consumed");
  });

  test("two invoices sharing a clave is a document-identity collision", () => {
    const violations = checkFiscalInvariants(
      input({
        invoices: [nth(1), { ...nth(2), clave: nth(1).clave }],
        sequences: [sequence({ nextConsecutiveNumber: 3 })],
      }),
    );

    expect(names(violations)).toContain("no_duplicate_clave");
  });

  test("a NumeroConsecutivo whose digits disagree with the consecutive it claims is caught", () => {
    // A formatting bug that only appears under concurrency would otherwise pass
    // every check above: the numbers would be unique, contiguous, and wrong.
    const violations = checkFiscalInvariants(
      input({
        invoices: [nth(1), nth(2), { ...nth(3), numeroConsecutivo: "00100001010000000009" }],
      }),
    );

    expect(names(violations)).toContain("numero_consecutivo_matches_consecutive");
  });

  test("a NumeroConsecutivo carrying the wrong terminal is caught", () => {
    const violations = checkFiscalInvariants(
      input({
        invoices: [nth(1), nth(2), { ...nth(3), numeroConsecutivo: "00199999010000000003" }],
      }),
    );

    expect(names(violations)).toContain("numero_consecutivo_matches_consecutive");
  });
});

describe("fiscal invariants - allocation happens only after every refusal", () => {
  test("a draft holding a consecutive means a number was taken before the refusal could fire", () => {
    const violations = checkFiscalInvariants(
      input({
        invoices: [nth(1), nth(2), nth(3), { ...nth(4), status: "draft" }],
        sequences: [sequence({ nextConsecutiveNumber: 5 })],
      }),
    );

    expect(names(violations)).toContain("draft_holds_no_consecutive");
  });

  test("a draft with no consecutive is exactly right and reports nothing", () => {
    const violations = checkFiscalInvariants(
      input({
        invoices: [
          nth(1),
          nth(2),
          nth(3),
          invoice({ id: "draft", status: "draft", consecutive: null, numeroConsecutivo: null, clave: null }),
        ],
      }),
    );

    expect(names(violations)).toEqual([]);
  });

  test("a finalized row missing its clave is an incomplete allocation", () => {
    const violations = checkFiscalInvariants(
      input({ invoices: [nth(1), nth(2), { ...nth(3), clave: null }] }),
    );

    expect(names(violations)).toContain("finalized_row_is_complete");
  });

  test("the sequence must advance by exactly the number of accepted creates", () => {
    // The driver counts what the API accepted; the database must agree. A
    // mismatch means either a refusal consumed a number or an accepted create
    // never persisted.
    const violations = checkFiscalInvariants(
      input({ acceptedCreates: 5, refusedCreates: 2 }),
    );

    expect(names(violations)).toContain("accepted_creates_match_invoices");
  });

  test("counts that agree report nothing", () => {
    const violations = checkFiscalInvariants(
      input({ acceptedCreates: 3, refusedCreates: 2 }),
    );

    expect(names(violations)).toEqual([]);
  });
});

describe("fiscal invariants - after the drain", () => {
  test("an invoice left non-terminal is an unfiled document", () => {
    const violations = checkFiscalInvariants(
      input({ invoices: [nth(1), nth(2), { ...nth(3), status: "processing" }] }),
    );

    expect(names(violations)).toContain("all_invoices_terminal");
  });

  test("non-terminal rows are tolerated when the run says it did not drain", () => {
    // A run stopped at its deadline has a legitimate reason for stragglers, and
    // reporting them as fiscal violations would bury the real ones.
    const violations = checkFiscalInvariants(
      input({
        invoices: [nth(1), nth(2), { ...nth(3), status: "processing" }],
        drained: false,
      }),
    );

    expect(names(violations)).not.toContain("all_invoices_terminal");
  });
});

describe("fiscal invariants - submissions", () => {
  const claves = [nth(1).clave ?? "", nth(2).clave ?? "", nth(3).clave ?? ""];

  /**
   * The rule, stated per clave rather than in aggregate: a clave may be POSTed
   * once, plus once more for each POST Hacienda confirmed it threw away. A
   * global "how many were lost anywhere" budget cannot tell "clave A was lost
   * twice" from "A and B were each lost once, and A was re-POSTed twice".
   */
  function ledger(
    entries: Record<string, { posts: number; lost: number; refused?: number }>,
  ): Partial<InvariantInput> {
    return {
      submissionsByClave: Object.fromEntries(
        Object.entries(entries).map(([clave, record]) => [clave, record.posts]),
      ),
      lostByClave: Object.fromEntries(
        Object.entries(entries).map(([clave, record]) => [clave, record.lost]),
      ),
      refusedByClave: Object.fromEntries(
        Object.entries(entries).map(([clave, record]) => [clave, record.refused ?? 0]),
      ),
    };
  }

  test("one clave POSTed twice with nothing lost is a duplicate fiscal filing", () => {
    const violations = checkFiscalInvariants(
      input(ledger({ [claves[0] ?? ""]: { posts: 2, lost: 0 } })),
    );

    expect(names(violations)).toContain("no_blind_resubmission");
  });

  test("a re-POST is allowed on the clave that was actually lost", () => {
    // Hacienda answered 500 having kept nothing, the query then 404'd, and
    // exactly one confirmed-safe re-POST is the correct behaviour.
    const violations = checkFiscalInvariants(
      input(ledger({ [claves[0] ?? ""]: { posts: 2, lost: 1 } })),
    );

    expect(names(violations)).not.toContain("no_blind_resubmission");
  });

  test("repeated losses on one clave licence repeated re-POSTs", () => {
    // A retrying worker against a Hacienda that keeps dropping submissions.
    // Every POST after the first is paid for by a confirmed loss.
    const violations = checkFiscalInvariants(
      input(ledger({ [claves[0] ?? ""]: { posts: 4, lost: 3 } })),
    );

    expect(names(violations)).not.toContain("no_blind_resubmission");
  });

  test("one loss does not licence two extra POSTs", () => {
    const violations = checkFiscalInvariants(
      input(ledger({ [claves[0] ?? ""]: { posts: 3, lost: 1 } })),
    );

    expect(names(violations)).toContain("no_blind_resubmission");
  });

  test("another clave's losses do not licence THIS clave's re-POST", () => {
    // The failure a global budget cannot see: B was lost twice, A was never
    // lost, and A was POSTed twice anyway.
    const violations = checkFiscalInvariants(
      input(
        ledger({
          [claves[0] ?? ""]: { posts: 2, lost: 0 },
          [claves[1] ?? ""]: { posts: 3, lost: 2 },
        }),
      ),
    );

    expect(names(violations)).toContain("no_blind_resubmission");
  });

  test("a re-POST after a 429 is correct, not a duplicate filing", () => {
    // Hacienda ANSWERED and declined to take the document. Nothing was ever
    // ambiguous, so retrying is the right behaviour -- `reception-client.ts`
    // classifies 400/401/429 as non-ambiguous in as many words. Counting these
    // as duplicate filings was a false positive the chaos suite surfaced.
    const violations = checkFiscalInvariants(
      input(ledger({ [claves[0] ?? ""]: { posts: 2, lost: 0, refused: 1 } })),
    );

    expect(names(violations)).not.toContain("no_blind_resubmission");
  });

  test("a refusal still only licences ONE extra POST", () => {
    const violations = checkFiscalInvariants(
      input(ledger({ [claves[0] ?? ""]: { posts: 3, lost: 0, refused: 1 } })),
    );

    expect(names(violations)).toContain("no_blind_resubmission");
  });

  test("losses and refusals both count toward the same licence", () => {
    const violations = checkFiscalInvariants(
      input(ledger({ [claves[0] ?? ""]: { posts: 4, lost: 1, refused: 2 } })),
    );

    expect(names(violations)).not.toContain("no_blind_resubmission");
  });

  test("the violation names the offending clave, not just a count", () => {
    const violations = checkFiscalInvariants(
      input(ledger({ [claves[0] ?? ""]: { posts: 2, lost: 0 } })),
    );

    const violation = violations.find((v) => v.invariant === "no_blind_resubmission");
    expect(JSON.stringify(violation?.evidence ?? {})).toContain(claves[0] ?? "");
  });
});

describe("fiscal invariants - reporting", () => {
  test("a violation carries enough evidence to find the rows behind it", () => {
    const violations = checkFiscalInvariants(
      input({ invoices: [nth(1), nth(2), { ...nth(3), consecutive: 2 }] }),
    );

    const collision = violations.find(
      (violation) => violation.invariant === "no_duplicate_consecutive",
    );
    expect(collision).toBeDefined();
    expect(collision?.detail).not.toBe("");
    expect(JSON.stringify(collision?.evidence ?? {})).toContain("00001");
  });

  test("several independent violations are all reported, not just the first", () => {
    const violations = checkFiscalInvariants({
      invoices: [nth(1), { ...nth(3), clave: nth(1).clave, status: "processing" }],
      sequences: [sequence({ nextConsecutiveNumber: 9 })],
    });

    expect(new Set(names(violations)).size).toBeGreaterThan(2);
  });
});
