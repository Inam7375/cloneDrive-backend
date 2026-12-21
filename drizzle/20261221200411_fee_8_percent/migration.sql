CREATE TABLE "fee_topups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"driver_id" uuid NOT NULL,
	"ref" text NOT NULL UNIQUE,
	"amount" integer NOT NULL,
	"bill_ids" uuid[] NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paid_at" timestamp with time zone
);
--> statement-breakpoint
-- The earnings-tier rows can't become percent rows: replaced by the owner's 8% plan (22 Dec 2026).
DELETE FROM "fee_config";--> statement-breakpoint
ALTER TABLE "fee_config" ADD COLUMN "percent" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "fee_config" ADD COLUMN "daily_cap" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "fee_config" DROP COLUMN "half_threshold";--> statement-breakpoint
ALTER TABLE "fee_config" DROP COLUMN "half_fee";--> statement-breakpoint
ALTER TABLE "fee_config" DROP COLUMN "full_threshold";--> statement-breakpoint
ALTER TABLE "fee_config" DROP COLUMN "full_fee";--> statement-breakpoint
CREATE INDEX "fee_topups_driver_idx" ON "fee_topups" ("driver_id","status");--> statement-breakpoint
ALTER TABLE "fee_topups" ADD CONSTRAINT "fee_topups_driver_id_users_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id");--> statement-breakpoint
INSERT INTO "fee_config" ("vehicle_type", "percent", "daily_cap", "effective_from") VALUES
  ('bike', 8, 200, '2026-01-01'),
  ('rickshaw', 8, 300, '2026-01-01'),
  ('car', 8, 400, '2026-01-01'),
  ('premium', 8, 500, '2026-01-01');