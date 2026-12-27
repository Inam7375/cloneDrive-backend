CREATE TYPE "app_mode" AS ENUM('rider', 'driver');--> statement-breakpoint
ALTER TABLE "trips" ADD COLUMN "rider_rating_skipped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "last_role" "app_mode" DEFAULT 'rider'::"app_mode" NOT NULL;--> statement-breakpoint
-- Approved drivers keep working after the deploy: they open in driver mode.
UPDATE "users" SET "last_role" = 'driver' WHERE "id" IN (SELECT "user_id" FROM "driver_applications" WHERE "status" = 'approved');
