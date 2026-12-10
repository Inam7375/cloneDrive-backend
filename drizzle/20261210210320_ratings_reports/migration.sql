CREATE TYPE "report_category" AS ENUM('unsafe_driving', 'harassment', 'rude_behaviour', 'asked_more_money', 'wrong_vehicle_or_driver', 'other');--> statement-breakpoint
CREATE TYPE "report_status" AS ENUM('open', 'closed');--> statement-breakpoint
CREATE TABLE "trip_ratings" (
	"trip_id" uuid PRIMARY KEY,
	"driver_id" uuid NOT NULL,
	"rider_id" uuid NOT NULL,
	"stars" integer NOT NULL,
	"comment" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "trip_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"trip_id" uuid NOT NULL,
	"reporter_id" uuid NOT NULL,
	"category" "report_category" NOT NULL,
	"details" text NOT NULL,
	"status" "report_status" DEFAULT 'open'::"report_status" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trip_reports_one_per_reporter" UNIQUE("trip_id","reporter_id")
);
--> statement-breakpoint
CREATE INDEX "trip_ratings_driver_idx" ON "trip_ratings" ("driver_id");--> statement-breakpoint
CREATE INDEX "trip_reports_status_idx" ON "trip_reports" ("status","created_at");--> statement-breakpoint
ALTER TABLE "trip_ratings" ADD CONSTRAINT "trip_ratings_trip_id_trips_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("id");--> statement-breakpoint
ALTER TABLE "trip_ratings" ADD CONSTRAINT "trip_ratings_driver_id_users_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "trip_ratings" ADD CONSTRAINT "trip_ratings_rider_id_users_id_fkey" FOREIGN KEY ("rider_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "trip_reports" ADD CONSTRAINT "trip_reports_trip_id_trips_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("id");--> statement-breakpoint
ALTER TABLE "trip_reports" ADD CONSTRAINT "trip_reports_reporter_id_users_id_fkey" FOREIGN KEY ("reporter_id") REFERENCES "users"("id");