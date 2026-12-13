-- The signed webhook outbox (services/core/src/webhooks/).
--
-- Purely additive: three new tables and one new enum, no existing table or
-- column is touched, so this migration is safe to apply to a database already
-- holding fiscal invoices.
--
--   webhook_endpoints         per-project delivery targets
--   webhook_endpoint_secrets  one row per secret GENERATION, which is what makes
--                             rotation overlap possible: the superseded row keeps
--                             a bounded `expires_at` in the future and keeps
--                             signing until it lapses
--   webhook_deliveries        the outbox. Rows are created in the SAME
--                             transaction as the `electronic_invoice_events` row
--                             they report, so a terminal fiscal state can never
--                             be committed without its notification being owed.
--
-- `payload` is `text`, not `jsonb`, deliberately: those exact bytes are what the
-- HMAC covers, and a jsonb round-trip may reorder keys or renormalize numbers,
-- which would invalidate the signature the consumer recomputes.
CREATE TYPE "public"."webhook_delivery_status" AS ENUM('pending', 'delivered', 'failed');--> statement-breakpoint
CREATE TABLE "webhook_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"endpoint_id" uuid NOT NULL,
	"invoice_id" uuid,
	"event_id" uuid,
	"event_type" text NOT NULL,
	"status" "webhook_delivery_status" DEFAULT 'pending' NOT NULL,
	"payload" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_status_code" integer,
	"last_response_sample" text,
	"last_error" text,
	"last_duration_ms" integer,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webhook_endpoint_secrets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"endpoint_id" uuid NOT NULL,
	"secret" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "webhook_endpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"url" text NOT NULL,
	"description" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disabled_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_endpoint_id_webhook_endpoints_id_fk" FOREIGN KEY ("endpoint_id") REFERENCES "public"."webhook_endpoints"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_invoice_id_electronic_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."electronic_invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_event_id_electronic_invoice_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."electronic_invoice_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoint_secrets" ADD CONSTRAINT "webhook_endpoint_secrets_endpoint_id_webhook_endpoints_id_fk" FOREIGN KEY ("endpoint_id") REFERENCES "public"."webhook_endpoints"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_deliveries_endpoint_event_unique" ON "webhook_deliveries" USING btree ("endpoint_id","event_id") WHERE "webhook_deliveries"."event_id" is not null;--> statement-breakpoint
CREATE INDEX "webhook_deliveries_due_idx" ON "webhook_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_invoice_id_idx" ON "webhook_deliveries" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "webhook_endpoint_secrets_endpoint_id_idx" ON "webhook_endpoint_secrets" USING btree ("endpoint_id");--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_endpoints_project_url_unique" ON "webhook_endpoints" USING btree ("project_id","url");--> statement-breakpoint
CREATE INDEX "webhook_endpoints_project_id_idx" ON "webhook_endpoints" USING btree ("project_id");--> statement-breakpoint
-- The identity of a delivery -- which endpoint, which event, and the exact bytes
-- the HMAC covers -- is fixed at insert. Only delivery BOOKKEEPING (status,
-- attempts, next_attempt_at, response evidence) may change afterwards, so a
-- retry provably re-sends and re-signs identical bytes under an identifier the
-- consumer has already deduplicated on. Enforced here rather than by repository
-- convention, as with migration 0002's snapshot/event triggers.
CREATE OR REPLACE FUNCTION enforce_webhook_delivery_payload_immutable()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.endpoint_id IS DISTINCT FROM OLD.endpoint_id
     OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id
     OR NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.event_type IS DISTINCT FROM OLD.event_type
     OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION
      'webhook delivery identity and payload are immutable once created';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER webhook_deliveries_payload_immutable
BEFORE UPDATE ON "webhook_deliveries"
FOR EACH ROW EXECUTE FUNCTION enforce_webhook_delivery_payload_immutable();