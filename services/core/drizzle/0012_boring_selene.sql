ALTER TABLE "issuer_profiles" ADD COLUMN "certificate_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issuer_profiles" ADD COLUMN "certificate_not_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issuer_profiles" ADD COLUMN "certificate_fingerprint" text;