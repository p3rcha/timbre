#!/usr/bin/env bash
#
# The unattended load-and-failure run.
#
#   ./scripts/overnight.sh
#
# Writes one report per phase into ./load-runs/ and a summary at the end. Exits
# non-zero if ANY phase failed, so the morning's first question -- "did it hold?"
# -- is answered by `echo $?` without reading anything.
#
# ## Why it restarts the stub between phases
#
# Twice during development a phase reported success over a fault that never
# fired, because the stub container was still serving the code it had been
# started with. A restart per phase costs a second and removes the entire class
# of "the harness was stale" result, which is the one kind of green light that
# is worse than a red one.
#
# ## Why each phase gets its own branch code
#
# Numbering is per (issuer, environment, branch, terminal, document type). A
# phase with its own branch has its own sequences, so a gap or a collision it
# reports is its own and cannot be inherited from the phase before it.
#
# ## Do not run the database integration suite while this is running
#
# `RUN_DATABASE_INTEGRATION_TESTS=true bun test` wipes `electronic_invoices`
# wholesale (see `testing/cabys-reset.ts`). Doing that mid-phase deletes the rows
# the phase is about to adjudicate, and every fiscal invariant then holds
# vacuously over an empty table. The driver now fails a run whose accepted
# creates left no rows behind, so this is caught rather than believed -- but the
# phase is still wasted.
#
# ## Nothing here reaches Hacienda
#
# Every phase runs against `compose.load.yaml`, whose only substitution is the
# three Hacienda addresses. Volume is driven at Timbre's own stub.

set -uo pipefail

cd "$(dirname "$0")/.." || exit 1

COMPOSE=(docker compose -f compose.yaml -f compose.load.yaml)
REPORTS=./load-runs
mkdir -p "$REPORTS"

SUMMARY="$REPORTS/overnight-$(date -u +%Y-%m-%dT%H-%M-%SZ).md"
FAILED=0

say() { printf '%s\n' "$*" | tee -a "$SUMMARY"; }

say "# Overnight run"
say ""
say "Started $(date -u +%Y-%m-%dT%H:%M:%SZ)."
say ""
say "| phase | verdict | detail |"
say "| --- | --- | --- |"

phase() {
  local name="$1"; shift
  echo ">>> phase: $name" >&2

  # A fresh stub per phase: same code, no inherited state, no inherited policy.
  "${COMPOSE[@]}" restart hacienda-stub >/dev/null 2>&1
  sleep 3

  if "$@" >"$REPORTS/.$name.log" 2>&1; then
    say "| \`$name\` | pass | — |"
  else
    FAILED=1
    local why
    why=$(grep -m1 -o '"message":"[A-Z ]*"' "$REPORTS/.$name.log" | head -1)
    say "| \`$name\` | **FAIL** | ${why:-see .$name.log} |"
  fi
}

# 1. The failure suite first: it is the fastest and the most likely to reveal a
#    broken harness, and there is no point spending an hour on load if the
#    pipeline cannot survive a 500.
phase chaos "${COMPOSE[@]}" run --rm chaos

# 2. Baseline at the SHIPPED rate limit, deliberately. This is the only phase
#    that measures what a default deployment actually does, ceiling included.
phase load-baseline "${COMPOSE[@]}" run --rm \
  -e LOAD_TOTAL=500 -e LOAD_CONCURRENCY=8 -e LOAD_DOCUMENT_TYPES=FE \
  -e LOAD_BRANCH_CODE=930 -e LOAD_TERMINAL_CODE=93001 loadgen

# 3. The whole document family, so numbering is contended on four sequences at
#    once rather than one. From here on the project rate limit is raised: the
#    seeded 1000-per-60s ceiling is ~17 req/s, and a phase that spends the night
#    measuring a limiter learns nothing about the database or the row lock.
#    Every raised report says so in its own configuration section.
phase load-family "${COMPOSE[@]}" run --rm \
  -e LOAD_TOTAL=1000 -e LOAD_CONCURRENCY=16 -e LOAD_DOCUMENT_TYPES=FE,TE,NC,ND \
  -e LOAD_BRANCH_CODE=931 -e LOAD_TERMINAL_CODE=93101 \
  -e LOAD_RAISE_RATE_LIMIT=1000000 loadgen

# 4. High contention on ONE sequence. This is the phase that actually attacks
#    the `SELECT ... FOR UPDATE`, because every request wants the same row.
phase load-contention "${COMPOSE[@]}" run --rm \
  -e LOAD_TOTAL=2000 -e LOAD_CONCURRENCY=48 -e LOAD_DOCUMENT_TYPES=FE \
  -e LOAD_BRANCH_CODE=932 -e LOAD_TERMINAL_CODE=93201 \
  -e LOAD_DRAIN_TIMEOUT_MS=1800000 -e LOAD_RAISE_RATE_LIMIT=1000000 loadgen

# 5. Sustained load with a Hacienda that is misbehaving throughout: slow, and
#    dropping or declining a share of submissions. The combination is what a bad
#    afternoon actually looks like, and neither driver tests it alone.
#
#    The faults go in through LOAD_STUB_POLICY, which the driver applies to the
#    stub's control endpoint and then VERIFIES actually fired. Passing `STUB_*`
#    here instead does nothing at all -- those are read by the stub container at
#    its own startup, not by this one -- and the first version of this phase did
#    exactly that and reported PASSED against a Hacienda that behaved perfectly.
phase load-under-faults "${COMPOSE[@]}" run --rm \
  -e LOAD_TOTAL=1000 -e LOAD_CONCURRENCY=16 -e LOAD_DOCUMENT_TYPES=FE,TE \
  -e LOAD_BRANCH_CODE=933 -e LOAD_TERMINAL_CODE=93301 \
  -e LOAD_DRAIN_TIMEOUT_MS=1800000 -e LOAD_RAISE_RATE_LIMIT=1000000 \
  -e LOAD_STUB_POLICY='{"latencyMs":150,"submitLostRate":0.05,"submitThrottleRate":0.05,"queryErrorRate":0.1,"processingQueries":2}' \
  loadgen

# 6. A soak: the same shape as the baseline but long, to surface anything that
#    only appears with time -- a leaking connection, an unbounded cache, a
#    sequence counter that drifts.
phase load-soak "${COMPOSE[@]}" run --rm \
  -e LOAD_TOTAL="${SOAK_TOTAL:-20000}" -e LOAD_CONCURRENCY=12 \
  -e LOAD_DOCUMENT_TYPES=FE,TE,NC,ND \
  -e LOAD_BRANCH_CODE=934 -e LOAD_TERMINAL_CODE=93401 \
  -e LOAD_DRAIN_TIMEOUT_MS=3600000 -e LOAD_RAISE_RATE_LIMIT=1000000 loadgen

say ""
say "Finished $(date -u +%Y-%m-%dT%H:%M:%SZ)."
say ""
if [ "$FAILED" -eq 0 ]; then
  say "**Every phase held.** Per-phase reports are the \`load-*.md\` and \`chaos-*.md\` files next to this one."
else
  say "**At least one phase failed.** Read its report before anything else; the \`.log\` files hold the raw driver output."
fi

exit "$FAILED"
