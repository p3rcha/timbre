/**
 * Await something that is expected to fail, and hand back whatever it threw.
 *
 * ## Why this exists instead of `expect(...).rejects.toThrow()`
 *
 * The trigger is NOT "the rejection is a real `PostgresError`" -- that is too
 * narrow, and reading it that way leads to exactly the wrong conclusion.
 * The trigger is: **a real `db.transaction()` has run against the connection
 * under test, anywhere earlier in the same test** -- committed or rolled
 * back, it doesn't matter. Once that has happened, `bun:test`'s `.rejects`
 * matcher stops settling for the REST of that test, even for an assertion
 * whose own rejection has nothing to do with Postgres: a plain JS `Error`
 * thrown by application code, after the queries on its way to that throw all
 * succeeded, hangs exactly the same way, as long as some transaction ran
 * earlier in the test. Confirmed by reproduction, not just by reading the
 * code: `expect(...).rejects.toThrow(SomeAppError)` on a call whose own
 * failure path is a synchronous application throw after a successful
 * `SELECT` still hung, solely because an unrelated `db.transaction()` had
 * already run earlier in that same test.
 *
 * The clearest instance of the trap is a query that itself fails against the
 * database -- e.g. a unique-index violation raised inside a transaction.
 * There the statement reaches the server and the connection is left
 * mid-exchange (visible as `state=active, wait_event=ClientRead` in
 * `pg_stat_activity`), so the test times out at five seconds AND the runner
 * never exits, taking every later test in the file down with it. Awaiting
 * the query directly rejects in milliseconds. But that is the easiest
 * reproduction, not the boundary of the bug -- don't use "is this rejection a
 * raw `PostgresError`?" as the test for whether a site needs `rejectionOf`.
 * The right question is "has a `db.transaction()` run anywhere earlier in
 * this test's BODY?": if yes, convert; if a test never runs a transaction at
 * all before the site in question, a bare `.rejects` settles fine. A
 * transaction run in a `beforeEach` (or other hook) does NOT count -- the
 * scope is the test body, not the hooks around it. Verified, not assumed:
 * `ingest.integration.test.ts`'s `beforeEach` runs a real `db.transaction()`
 * (via `resetCabysCoupledTables`) before every test in that file, and the
 * two sites there left as bare `.rejects` still pass in ~126ms. When in
 * doubt, convert anyway -- the cost is asymmetric: an unnecessary
 * `rejectionOf` costs nothing, while skipping a needed one hangs the file.
 *
 * That failure mode is invisible in the default `bun test` run, because the
 * files it affects are gated behind `RUN_DATABASE_INTEGRATION_TESTS`. A suite
 * that only passes because nobody runs it is not passing, so the pattern lives
 * here once rather than being re-derived (and re-broken) per file.
 *
 * Drizzle's query builders are thenable but not native promises, so the
 * parameter is typed as `PromiseLike` and awaited rather than adopted.
 *
 * ```ts
 * expect(await rejectionOf(db.insert(branches).values(duplicate))).toBeInstanceOf(Error);
 * ```
 *
 * @returns the thrown value, or `undefined` if the operation unexpectedly
 * succeeded -- which fails the `toBeInstanceOf(Error)` the caller writes, so a
 * silent success can never pass as a rejection.
 */
export async function rejectionOf(
  operation: PromiseLike<unknown>,
): Promise<unknown> {
  try {
    await operation;
    return undefined;
  } catch (error) {
    return error;
  }
}
