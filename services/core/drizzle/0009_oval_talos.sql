CREATE TABLE "issuer_branding" (
	"issuer_profile_id" uuid PRIMARY KEY NOT NULL,
	"logo" "bytea",
	"logo_content_type" text,
	"logo_sha256" text,
	"accent_color" text,
	"contact_phone" text,
	"contact_email" text,
	"contact_website" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "representation_renders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "issuer_branding" ADD CONSTRAINT "issuer_branding_issuer_profile_id_issuer_profiles_id_fk" FOREIGN KEY ("issuer_profile_id") REFERENCES "public"."issuer_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "representation_renders" ADD CONSTRAINT "representation_renders_invoice_id_electronic_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."electronic_invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "representation_renders_invoice_unique" ON "representation_renders" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "representation_renders_due_idx" ON "representation_renders" USING btree ("status","next_attempt_at");