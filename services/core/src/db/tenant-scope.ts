import { sql } from "drizzle-orm"
import type { CoreDatabase } from "./client"

/*
 * The real transaction type `db.transaction`'s own callback receives --
 * pulled out generically rather than imported from drizzle-orm's pg driver
 * directly, so this file doesn't have to name that type itself. Callers
 * downstream (`invoices/repository.ts`) pass this `tx` on into helpers typed
 * against the actual Drizzle transaction (e.g. `NumberingTransaction`); an
 * earlier version of this helper narrowed to `CoreDatabase` via a cast and
 * broke every one of those call sites at compile time.
 */
type CoreTransaction = Parameters<Parameters<CoreDatabase["transaction"]>[0]>[0]

/**
 * Runs `fn` inside a transaction with `app.account_id` set for that
 * transaction's lifetime only (`set_config`'s third argument, `true`, makes
 * it transaction-local). Required because a transaction-mode
 * pooler (PgBouncer and similar) hands different logical transactions different physical backend
 * connections -- a session-local setting would either not apply to the
 * connection the pooler gives this transaction, or would outlive it and
 * leak into the next tenant's transaction on that same backend.
 */
export async function withTenant<T>(
  db: CoreDatabase,
  accountId: string,
  fn: (tx: CoreTransaction) => Promise<T>
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.account_id', ${accountId}, true)`)
    return fn(tx)
  })
}
