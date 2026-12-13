DROP POLICY IF EXISTS tenant_isolation ON projects;--> statement-breakpoint
CREATE POLICY tenant_isolation ON projects
  USING (account_id = current_setting('app.account_id', true)::uuid);--> statement-breakpoint
DROP POLICY IF EXISTS tenant_isolation ON electronic_invoices;--> statement-breakpoint
CREATE POLICY tenant_isolation ON electronic_invoices
  USING (
    project_id IN (
      SELECT id FROM projects
      WHERE account_id = current_setting('app.account_id', true)::uuid
    )
  );
