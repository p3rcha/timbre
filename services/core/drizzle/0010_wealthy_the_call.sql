-- Added by hand to a generated migration: ADD CONSTRAINT revalidates, so any
-- render row orphaned before this point (test teardowns delete invoices under
-- `session_replication_role = replica`, which disables the foreign key along
-- with every other trigger) makes the statement below fail with 23503. Those
-- rows are unreferenced debt for documents that no longer exist and nothing
-- can ever render them. Idempotent, and a no-op on a database that has none --
-- production included, where invoices are never deleted.
delete from representation_renders r where not exists (select 1 from electronic_invoices i where i.id = r.invoice_id);
--> statement-breakpoint
ALTER TABLE "representation_renders" DROP CONSTRAINT "representation_renders_invoice_id_electronic_invoices_id_fk";
--> statement-breakpoint
ALTER TABLE "representation_renders" ADD CONSTRAINT "representation_renders_invoice_id_electronic_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."electronic_invoices"("id") ON DELETE cascade ON UPDATE no action;