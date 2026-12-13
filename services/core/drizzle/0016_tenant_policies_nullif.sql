-- Fixes 0015: `current_setting('app.account_id', true)` is `NULL` only on a
-- backend that has NEVER run `set_config` for that GUC. Once any transaction
-- on a physical backend has scoped a tenant, the value left behind after
-- COMMIT is `""` (Postgres's placeholder default for a custom-namespace GUC),
-- and `""::uuid` raises `invalid input syntax for type uuid` rather than
-- comparing as NULL -- so a pooled connection reused for an unscoped query
-- right after a scoped one would error instead of returning no rows.
-- `NULLIF(..., '')` folds the placeholder-default case back to NULL before
-- the `::uuid` cast, so both "never touched" and "touched, now unscoped"
-- backends behave identically: no rows, never an error.
DROP POLICY IF EXISTS tenant_isolation ON projects;--> statement-breakpoint
CREATE POLICY tenant_isolation ON projects
  USING (account_id = NULLIF(current_setting('app.account_id', true), '')::uuid);--> statement-breakpoint
DROP POLICY IF EXISTS tenant_isolation ON electronic_invoices;--> statement-breakpoint
CREATE POLICY tenant_isolation ON electronic_invoices
  USING (
    project_id IN (
      SELECT id FROM projects
      WHERE account_id = NULLIF(current_setting('app.account_id', true), '')::uuid
    )
  );
