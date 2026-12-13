ALTER TABLE "accounts" ADD COLUMN "representation_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "issuer_branding" ADD COLUMN "header_style" text;--> statement-breakpoint
ALTER TABLE "issuer_branding" ADD COLUMN "logo_position" text;--> statement-breakpoint
ALTER TABLE "issuer_branding" ADD COLUMN "footer_note" text;--> statement-breakpoint
ALTER TABLE "issuer_branding" ADD COLUMN "payment_instructions" text;--> statement-breakpoint
ALTER TABLE "issuer_branding" ADD COLUMN "show_line_codes" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "issuer_branding" ADD COLUMN "qr_enabled" boolean DEFAULT false NOT NULL;