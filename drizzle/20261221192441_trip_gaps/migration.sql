CREATE TYPE "cancel_reason" AS ENUM('plans_changed', 'fare_wrong', 'wrong_pickup', 'long_wait', 'vehicle_problem', 'cant_do_ride', 'no_show', 'other');--> statement-breakpoint
ALTER TYPE "report_category" ADD VALUE 'pressured_to_cancel' BEFORE 'other';--> statement-breakpoint
CREATE TABLE "rider_ratings" (
	"trip_id" uuid PRIMARY KEY,
	"rider_id" uuid NOT NULL,
	"driver_id" uuid NOT NULL,
	"stars" integer NOT NULL,
	"comment" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ride_requests" ADD COLUMN "cancel_reason" "cancel_reason";--> statement-breakpoint
ALTER TABLE "ride_requests" ADD COLUMN "cancel_note" text;--> statement-breakpoint
ALTER TABLE "sos_incidents" ADD COLUMN "safe_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "trips" ADD COLUMN "cancel_reason" "cancel_reason";--> statement-breakpoint
ALTER TABLE "trips" ADD COLUMN "cancel_note" text;--> statement-breakpoint
CREATE INDEX "rider_ratings_rider_idx" ON "rider_ratings" ("rider_id");--> statement-breakpoint
ALTER TABLE "rider_ratings" ADD CONSTRAINT "rider_ratings_trip_id_trips_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("id");--> statement-breakpoint
ALTER TABLE "rider_ratings" ADD CONSTRAINT "rider_ratings_rider_id_users_id_fkey" FOREIGN KEY ("rider_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "rider_ratings" ADD CONSTRAINT "rider_ratings_driver_id_users_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id");