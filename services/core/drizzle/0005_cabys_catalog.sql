-- CAByS catalog service: schema and migration
-- (services/core/src/db/schema.ts).
--
-- Additive with one exception: three new tables and one new nullable column
-- on electronic_invoices, plus a CREATE OR REPLACE of
-- enforce_electronic_invoice_snapshot_immutable() that extends the
-- frozen-snapshot guard to cover the new column. No existing table, column,
-- or row is otherwise touched, so this migration is safe to apply to a
-- database already holding fiscal invoices.
--
--   cabys_catalog_versions   one row per ingested catalog revision. Versions
--                            are immutable, and `active` defaults to false so
--                            an ingest can be inspected before it goes live.
--   cabys_codes              the catalog itself, one row per code per
--                            version; `rate` is the raw IVA percentage, not a
--                            tariff code -- that mapping is a later piece of work.
--   cabys_drift_events       findings from the drift detector: a signal for
--                            an operator, not an instruction to the system.
--
-- `electronic_invoices.cabys_catalog_version_id` pins the catalog version
-- that produced an invoice's tax. It is part of the frozen fiscal snapshot,
-- which is why the immutability trigger function is restated in full below:
-- Postgres has no way to amend a single predicate of an existing function.
CREATE TABLE "cabys_catalog_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_uri" text NOT NULL,
	"source_sha256" text NOT NULL,
	"effective_from" date NOT NULL,
	"code_count" integer NOT NULL,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"active" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabys_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version_id" uuid NOT NULL,
	"code" text NOT NULL,
	"description" text NOT NULL,
	"rate" numeric(5, 2) NOT NULL,
	"is_service" boolean NOT NULL,
	"status" text DEFAULT '' NOT NULL,
	"categories" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabys_drift_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version_id" uuid NOT NULL,
	"code" text NOT NULL,
	"kind" text NOT NULL,
	"snapshot_rate" numeric(5, 2) NOT NULL,
	"live_rate" numeric(5, 2),
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "electronic_invoices" ADD COLUMN "cabys_catalog_version_id" uuid;--> statement-breakpoint
ALTER TABLE "cabys_codes" ADD CONSTRAINT "cabys_codes_version_id_cabys_catalog_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."cabys_catalog_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cabys_drift_events" ADD CONSTRAINT "cabys_drift_events_version_id_cabys_catalog_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."cabys_catalog_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "cabys_catalog_versions_source_sha256_unique" ON "cabys_catalog_versions" USING btree ("source_sha256");--> statement-breakpoint
CREATE UNIQUE INDEX "cabys_catalog_versions_active_effective_from_unique" ON "cabys_catalog_versions" USING btree ("effective_from") WHERE "cabys_catalog_versions"."active";--> statement-breakpoint
CREATE UNIQUE INDEX "cabys_codes_version_code_unique" ON "cabys_codes" USING btree ("version_id","code");--> statement-breakpoint
CREATE INDEX "cabys_drift_events_version_id_idx" ON "cabys_drift_events" USING btree ("version_id");--> statement-breakpoint
ALTER TABLE "electronic_invoices" ADD CONSTRAINT "electronic_invoices_cabys_catalog_version_id_cabys_catalog_versions_id_fk" FOREIGN KEY ("cabys_catalog_version_id") REFERENCES "public"."cabys_catalog_versions"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- Extend the frozen-snapshot guard to cover the CAByS catalog pin. Without
-- this, the column that makes a calculation reproducible would itself be
-- mutable after finalization, which is strictly worse than not recording it:
-- the invoice would claim a provenance it no longer has.
CREATE OR REPLACE FUNCTION "enforce_electronic_invoice_snapshot_immutable"() RETURNS trigger AS $$
BEGIN
	IF OLD."status" <> 'draft' THEN
		IF NEW."input_snapshot" IS DISTINCT FROM OLD."input_snapshot"
			OR NEW."calculated_snapshot" IS DISTINCT FROM OLD."calculated_snapshot"
			OR NEW."receiver_validation" IS DISTINCT FROM OLD."receiver_validation"
			OR NEW."cabys_catalog_version_id" IS DISTINCT FROM OLD."cabys_catalog_version_id"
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
$$ LANGUAGE plpgsql;