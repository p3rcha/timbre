DROP INDEX "issuer_profiles_account_id_unique";--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "max_issuers" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE INDEX "issuer_profiles_account_id_idx" ON "issuer_profiles" USING btree ("account_id");