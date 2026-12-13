CREATE TYPE "public"."invoice_status" AS ENUM('draft', 'finalized', 'queued');--> statement-breakpoint
CREATE TABLE "electronic_invoice_artifacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"artifact_type" text NOT NULL,
	"content" "bytea" NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "electronic_invoice_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"invoice_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"from_status" "invoice_status",
	"to_status" "invoice_status",
	"detail" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "electronic_invoice_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"numero_linea" integer NOT NULL,
	"codigo_cabys" text NOT NULL,
	"detalle" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"monto_total_linea" numeric(18, 5) NOT NULL,
	"line_snapshot" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "electronic_invoices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"issuer_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"document_type" "document_type" NOT NULL,
	"status" "invoice_status" DEFAULT 'draft' NOT NULL,
	"branch_code" text NOT NULL,
	"terminal_code" text NOT NULL,
	"idempotency_key" text,
	"request_fingerprint" text,
	"clave" text,
	"numero_consecutivo" text,
	"consecutive" bigint,
	"emission_date" timestamp with time zone,
	"total_comprobante" numeric(18, 5),
	"currency" text,
	"snapshot_version" integer DEFAULT 1 NOT NULL,
	"input_snapshot" jsonb,
	"calculated_snapshot" jsonb,
	"receiver_validation" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finalized_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "electronic_invoice_artifacts" ADD CONSTRAINT "electronic_invoice_artifacts_invoice_id_electronic_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."electronic_invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_invoice_events" ADD CONSTRAINT "electronic_invoice_events_invoice_id_electronic_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."electronic_invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_invoice_lines" ADD CONSTRAINT "electronic_invoice_lines_invoice_id_electronic_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."electronic_invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_invoices" ADD CONSTRAINT "electronic_invoices_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electronic_invoices" ADD CONSTRAINT "electronic_invoices_issuer_id_issuer_profiles_id_fk" FOREIGN KEY ("issuer_id") REFERENCES "public"."issuer_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "electronic_invoice_artifacts_invoice_id_idx" ON "electronic_invoice_artifacts" USING btree ("invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "electronic_invoice_artifacts_invoice_type_unique" ON "electronic_invoice_artifacts" USING btree ("invoice_id","artifact_type");--> statement-breakpoint
CREATE INDEX "electronic_invoice_events_invoice_id_idx" ON "electronic_invoice_events" USING btree ("invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "electronic_invoice_lines_invoice_linea_unique" ON "electronic_invoice_lines" USING btree ("invoice_id","numero_linea");--> statement-breakpoint
CREATE INDEX "electronic_invoice_lines_codigo_cabys_idx" ON "electronic_invoice_lines" USING btree ("codigo_cabys");--> statement-breakpoint
CREATE UNIQUE INDEX "electronic_invoices_project_idempotency_key_unique" ON "electronic_invoices" USING btree ("project_id","idempotency_key") WHERE "electronic_invoices"."idempotency_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "electronic_invoices_clave_unique" ON "electronic_invoices" USING btree ("clave") WHERE "electronic_invoices"."clave" is not null;--> statement-breakpoint
CREATE INDEX "electronic_invoices_project_id_idx" ON "electronic_invoices" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "electronic_invoices_issuer_id_idx" ON "electronic_invoices" USING btree ("issuer_id");--> statement-breakpoint
CREATE INDEX "electronic_invoices_status_idx" ON "electronic_invoices" USING btree ("status");--> statement-breakpoint
-- Immutability, enforced by the database rather than by convention: once an
-- invoice leaves 'draft', its frozen fiscal snapshot (input, calculation,
-- Clave/NumeroConsecutivo, total, emission instant, receiver validation) can
-- never be rewritten. The only mutation still permitted on a non-draft row is
-- the forward status hand-off finalized -> queued, which touches none of these
-- columns.
CREATE FUNCTION "enforce_electronic_invoice_snapshot_immutable"() RETURNS trigger AS $$
BEGIN
	IF OLD."status" <> 'draft' THEN
		IF NEW."input_snapshot" IS DISTINCT FROM OLD."input_snapshot"
			OR NEW."calculated_snapshot" IS DISTINCT FROM OLD."calculated_snapshot"
			OR NEW."receiver_validation" IS DISTINCT FROM OLD."receiver_validation"
			OR NEW."clave" IS DISTINCT FROM OLD."clave"
			OR NEW."numero_consecutivo" IS DISTINCT FROM OLD."numero_consecutivo"
			OR NEW."consecutive" IS DISTINCT FROM OLD."consecutive"
			OR NEW."total_comprobante" IS DISTINCT FROM OLD."total_comprobante"
			OR NEW."currency" IS DISTINCT FROM OLD."currency"
			OR NEW."snapshot_version" IS DISTINCT FROM OLD."snapshot_version"
			OR NEW."emission_date" IS DISTINCT FROM OLD."emission_date"
			OR NEW."document_type" IS DISTINCT FROM OLD."document_type"
			OR NEW."environment" IS DISTINCT FROM OLD."environment" THEN
			RAISE EXCEPTION 'electronic invoice % fiscal snapshot is immutable once finalized', OLD."id";
		END IF;
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "electronic_invoices_snapshot_immutable"
	BEFORE UPDATE ON "electronic_invoices"
	FOR EACH ROW EXECUTE FUNCTION "enforce_electronic_invoice_snapshot_immutable"();--> statement-breakpoint
-- The audit trail is strictly append-only: recorded transitions can never be
-- altered or erased.
CREATE FUNCTION "reject_electronic_invoice_event_mutation"() RETURNS trigger AS $$
BEGIN
	RAISE EXCEPTION 'electronic invoice events are append-only and cannot be updated or deleted';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "electronic_invoice_events_append_only"
	BEFORE UPDATE OR DELETE ON "electronic_invoice_events"
	FOR EACH ROW EXECUTE FUNCTION "reject_electronic_invoice_event_mutation"();