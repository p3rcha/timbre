-- 1. New tenant root: one account can own many projects and exactly one issuer profile.
CREATE TABLE "accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- 2. Give every existing scaffold issuer row its own account (no production tenants exist yet).
ALTER TABLE "issuers" ADD COLUMN "account_id" uuid;
--> statement-breakpoint
UPDATE "issuers" SET "account_id" = gen_random_uuid();
--> statement-breakpoint
INSERT INTO "accounts" ("id", "name") SELECT "account_id", "trade_name" FROM "issuers";
--> statement-breakpoint
ALTER TABLE "issuers" ALTER COLUMN "account_id" SET NOT NULL;
--> statement-breakpoint
-- 3. Point every existing project at the account of its oldest issuer, or a fresh account when it has none.
ALTER TABLE "projects" ADD COLUMN "account_id" uuid;
--> statement-breakpoint
UPDATE "projects" AS p SET "account_id" = (
	SELECT i."account_id" FROM "issuers" AS i WHERE i."project_id" = p."id" ORDER BY i."id" LIMIT 1
);
--> statement-breakpoint
UPDATE "projects" SET "account_id" = gen_random_uuid() WHERE "account_id" IS NULL;
--> statement-breakpoint
INSERT INTO "accounts" ("id", "name")
	SELECT p."account_id", p."name" FROM "projects" AS p
	WHERE NOT EXISTS (SELECT 1 FROM "accounts" AS a WHERE a."id" = p."account_id");
--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "account_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "projects_account_id_idx" ON "projects" USING btree ("account_id");
--> statement-breakpoint
-- 4. Projects now pin exactly one environment; the 'both' option is removed (scaffold rows with 'both' default to sandbox).
ALTER TABLE "projects" ADD COLUMN "environment" "environment";
--> statement-breakpoint
UPDATE "projects" SET "environment" = CASE WHEN "allowed_environment" = 'production' THEN 'production'::"environment" ELSE 'sandbox'::"environment" END;
--> statement-breakpoint
ALTER TABLE "projects" ALTER COLUMN "environment" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "allowed_environment";
--> statement-breakpoint
DROP TYPE "public"."allowed_environment";
--> statement-breakpoint
-- 5. API keys become their own revocable entities instead of a single hash column on projects.
CREATE TABLE "api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"key_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "api_keys_key_hash_unique" ON "api_keys" USING btree ("key_hash");
--> statement-breakpoint
CREATE INDEX "api_keys_project_id_idx" ON "api_keys" USING btree ("project_id");
--> statement-breakpoint
INSERT INTO "api_keys" ("project_id", "key_hash") SELECT "id", "api_key_hash" FROM "projects";
--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "api_key_hash";
--> statement-breakpoint
-- 6. Detach issuers from their originating project; the legacy per-project link is replaced by account ownership.
ALTER TABLE "issuers" DROP CONSTRAINT "issuers_project_id_projects_id_fk";
--> statement-breakpoint
DROP INDEX "issuers_project_id_idx";
--> statement-breakpoint
-- 7. Rename the scaffold issuers table to issuer_profiles: account-owned, environment-agnostic identity + certificate.
ALTER TABLE "issuers" RENAME TO "issuer_profiles";
--> statement-breakpoint
ALTER TABLE "documents" RENAME CONSTRAINT "documents_issuer_id_issuers_id_fk" TO "documents_issuer_id_issuer_profiles_id_fk";
--> statement-breakpoint
ALTER TABLE "issuer_profiles" ADD CONSTRAINT "issuer_profiles_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "issuer_profiles_account_id_unique" ON "issuer_profiles" USING btree ("account_id");
--> statement-breakpoint
-- 8. Hacienda credentials move to a per-issuer-per-environment table before the source columns are dropped.
CREATE TABLE "issuer_environment_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"issuer_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"hacienda_username" text NOT NULL,
	"hacienda_password" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "issuer_environment_credentials" ADD CONSTRAINT "issuer_environment_credentials_issuer_id_issuer_profiles_id_fk" FOREIGN KEY ("issuer_id") REFERENCES "public"."issuer_profiles"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "issuer_environment_credentials_issuer_env_unique" ON "issuer_environment_credentials" USING btree ("issuer_id","environment");
--> statement-breakpoint
INSERT INTO "issuer_environment_credentials" ("issuer_id", "environment", "hacienda_username", "hacienda_password")
	SELECT "id", "environment", COALESCE("hacienda_credentials"->>'username', ''), COALESCE("hacienda_credentials"->>'password', '')
	FROM "issuer_profiles";
--> statement-breakpoint
ALTER TABLE "issuer_profiles" DROP COLUMN "project_id";
--> statement-breakpoint
ALTER TABLE "issuer_profiles" DROP COLUMN "hacienda_credentials";
--> statement-breakpoint
ALTER TABLE "issuer_profiles" DROP COLUMN "environment";
--> statement-breakpoint
-- 9. First-class economic activities, branches, and terminals scoped to the issuer.
CREATE TABLE "issuer_activities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"issuer_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "issuer_activities" ADD CONSTRAINT "issuer_activities_issuer_id_issuer_profiles_id_fk" FOREIGN KEY ("issuer_id") REFERENCES "public"."issuer_profiles"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "issuer_activities_issuer_id_code_unique" ON "issuer_activities" USING btree ("issuer_id","code");
--> statement-breakpoint
CREATE TABLE "branches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"issuer_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
ALTER TABLE "branches" ADD CONSTRAINT "branches_issuer_id_issuer_profiles_id_fk" FOREIGN KEY ("issuer_id") REFERENCES "public"."issuer_profiles"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "branches_issuer_id_code_unique" ON "branches" USING btree ("issuer_id","code");
--> statement-breakpoint
CREATE TABLE "terminals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"branch_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
ALTER TABLE "terminals" ADD CONSTRAINT "terminals_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "terminals_branch_id_code_unique" ON "terminals" USING btree ("branch_id","code");
--> statement-breakpoint
-- 10. Numbering sequences: one running consecutive per issuer, environment, branch, terminal, and document type.
CREATE TABLE "sequences" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"issuer_id" uuid NOT NULL,
	"environment" "environment" NOT NULL,
	"branch_code" text NOT NULL,
	"terminal_code" text NOT NULL,
	"document_type" "document_type" NOT NULL,
	"next_consecutive_number" bigint DEFAULT 1 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sequences" ADD CONSTRAINT "sequences_issuer_id_issuer_profiles_id_fk" FOREIGN KEY ("issuer_id") REFERENCES "public"."issuer_profiles"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "sequences_issuer_env_branch_terminal_doctype_unique" ON "sequences" USING btree ("issuer_id","environment","branch_code","terminal_code","document_type");
