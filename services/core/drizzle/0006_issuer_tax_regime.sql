-- Issuer tax regime for authoritative tax derivation: schema
-- and migration (services/core/src/db/schema.ts).
--
-- Additive: one new enum type and one new NOT NULL column on
-- issuer_profiles, defaulted. No existing table, column, or row is
-- otherwise touched, so this migration is safe to apply to a database
-- already holding issuer profiles -- every row that predates this column
-- backfills into 'normal', which is the regime that preserves its current
-- (undifferentiated) tax behaviour. `zona_franca` is accepted here as a
-- storable value only; the derivation engine (fiscal/v4.4/tax/derive.ts)
-- refuses to derive tax for it until a source establishes whether its sales
-- are exento or exonerado.
CREATE TYPE "public"."tax_regime" AS ENUM('normal', 'simplificado', 'zona_franca');--> statement-breakpoint
ALTER TABLE "issuer_profiles" ADD COLUMN "tax_regime" "tax_regime" DEFAULT 'normal' NOT NULL;