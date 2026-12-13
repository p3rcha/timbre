CREATE TYPE "public"."allowed_environment" AS ENUM('sandbox', 'production', 'both');--> statement-breakpoint
CREATE TYPE "public"."document_status" AS ENUM('pending', 'signed', 'submitted', 'accepted', 'rejected', 'duplicate_rejected', 'permanent_error');--> statement-breakpoint
CREATE TYPE "public"."document_type" AS ENUM('FE', 'TE', 'NC', 'ND');--> statement-breakpoint
CREATE TYPE "public"."environment" AS ENUM('sandbox', 'production');--> statement-breakpoint
CREATE TABLE "documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"issuer_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"type" "document_type" NOT NULL,
	"status" "document_status" DEFAULT 'pending' NOT NULL,
	"payload" jsonb NOT NULL,
	"hacienda_key" text,
	"signed_xml" "bytea",
	"hacienda_response" jsonb,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "issuers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"identification" text NOT NULL,
	"trade_name" text NOT NULL,
	"certificate_p12" "bytea" NOT NULL,
	"certificate_password" text NOT NULL,
	"hacienda_credentials" jsonb NOT NULL,
	"environment" "environment" NOT NULL,
	"active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"api_key_hash" text NOT NULL,
	"webhook_url" text NOT NULL,
	"allowed_environment" "allowed_environment" NOT NULL,
	"rate_limit" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_issuer_id_issuers_id_fk" FOREIGN KEY ("issuer_id") REFERENCES "public"."issuers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issuers" ADD CONSTRAINT "issuers_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "documents_idempotency_key_unique" ON "documents" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "documents_issuer_id_idx" ON "documents" USING btree ("issuer_id");--> statement-breakpoint
CREATE INDEX "issuers_project_id_idx" ON "issuers" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "projects_api_key_hash_unique" ON "projects" USING btree ("api_key_hash");