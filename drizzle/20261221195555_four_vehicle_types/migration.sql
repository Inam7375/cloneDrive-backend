ALTER TABLE "ride_requests" ADD COLUMN "suggested_fare" integer;--> statement-breakpoint
ALTER TABLE "driver_applications" ALTER COLUMN "vehicle_type" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "ride_requests" ALTER COLUMN "vehicle_type" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "fee_bills" ALTER COLUMN "vehicle_type" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "fee_config" ALTER COLUMN "vehicle_type" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "fare_config" ALTER COLUMN "vehicle_type" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "vehicle_type";--> statement-breakpoint
CREATE TYPE "vehicle_type" AS ENUM('bike', 'rickshaw', 'car', 'premium');--> statement-breakpoint
ALTER TABLE "driver_applications" ALTER COLUMN "vehicle_type" SET DATA TYPE "vehicle_type" USING "vehicle_type"::"vehicle_type";--> statement-breakpoint
ALTER TABLE "ride_requests" ALTER COLUMN "vehicle_type" SET DATA TYPE "vehicle_type" USING "vehicle_type"::"vehicle_type";--> statement-breakpoint
ALTER TABLE "fee_bills" ALTER COLUMN "vehicle_type" SET DATA TYPE "vehicle_type" USING "vehicle_type"::"vehicle_type";--> statement-breakpoint
ALTER TABLE "fee_config" ALTER COLUMN "vehicle_type" SET DATA TYPE "vehicle_type" USING "vehicle_type"::"vehicle_type";--> statement-breakpoint
ALTER TABLE "fare_config" ALTER COLUMN "vehicle_type" SET DATA TYPE "vehicle_type" USING "vehicle_type"::"vehicle_type";--> statement-breakpoint
-- Starting suggested-fare rates for the two new types (whole PKR), approved by the owner on 2026-12-22.
INSERT INTO "fare_config" ("vehicle_type", "base", "per_km", "per_min", "minimum", "effective_from") VALUES
  ('rickshaw', 70, 32, 3, 150, '2026-01-01'),
  ('premium', 150, 60, 7, 300, '2026-01-01');
