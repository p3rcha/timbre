-- The fiscal invoice state machine (services/core/src/invoices/processor.ts).
--
-- Eight additive `invoice_status` values extend the lifecycle forward from
-- 'queued' (the invoice service stopped there deliberately). Enum values are append-only in
-- Postgres and no existing row changes status here, so this migration is purely
-- additive and safe to re-run through the journal.
--
-- The five new `electronic_invoices` columns are worker bookkeeping, NOT part of
-- the frozen fiscal snapshot: the `electronic_invoices_snapshot_immutable`
-- trigger from migration 0002 deliberately does not guard them, so the state
-- machine can update them on a finalized invoice.
--   attempts          consumed retry budget (retryable failures only)
--   poll_attempts     non-terminal Hacienda polls performed so far
--   next_attempt_at   not-before instant for a scheduled retry
--   retry_from_status the stage a 'retry_pending' invoice resumes at, recorded
--                     explicitly so a resume never has to guess whether a
--                     submission was already attempted
--   last_error        sanitized, truncated summary of the most recent failure
ALTER TYPE "public"."invoice_status" ADD VALUE 'generated';--> statement-breakpoint
ALTER TYPE "public"."invoice_status" ADD VALUE 'signed';--> statement-breakpoint
ALTER TYPE "public"."invoice_status" ADD VALUE 'submitted';--> statement-breakpoint
ALTER TYPE "public"."invoice_status" ADD VALUE 'processing';--> statement-breakpoint
ALTER TYPE "public"."invoice_status" ADD VALUE 'accepted';--> statement-breakpoint
ALTER TYPE "public"."invoice_status" ADD VALUE 'rejected';--> statement-breakpoint
ALTER TYPE "public"."invoice_status" ADD VALUE 'retry_pending';--> statement-breakpoint
ALTER TYPE "public"."invoice_status" ADD VALUE 'permanent_error';--> statement-breakpoint
ALTER TABLE "electronic_invoices" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "electronic_invoices" ADD COLUMN "poll_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "electronic_invoices" ADD COLUMN "next_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "electronic_invoices" ADD COLUMN "retry_from_status" "invoice_status";--> statement-breakpoint
ALTER TABLE "electronic_invoices" ADD COLUMN "last_error" text;