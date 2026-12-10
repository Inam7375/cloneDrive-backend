CREATE TYPE "ride_offer_status" AS ENUM('pending', 'accepted', 'rejected');--> statement-breakpoint
CREATE TYPE "ride_request_status" AS ENUM('open', 'accepted', 'cancelled', 'expired');--> statement-breakpoint
CREATE TYPE "trip_status" AS ENUM('driver_assigned', 'driver_arrived', 'in_progress', 'completed', 'cancelled');--> statement-breakpoint
CREATE TABLE "driver_locations" (
	"driver_id" uuid PRIMARY KEY,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"online" boolean NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ride_offers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"ride_request_id" uuid NOT NULL,
	"driver_id" uuid NOT NULL,
	"amount" integer NOT NULL,
	"status" "ride_offer_status" DEFAULT 'pending'::"ride_offer_status" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ride_offers_one_per_driver" UNIQUE("ride_request_id","driver_id")
);
--> statement-breakpoint
CREATE TABLE "ride_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"rider_id" uuid NOT NULL,
	"vehicle_type" "vehicle_type" NOT NULL,
	"women_only" boolean DEFAULT false NOT NULL,
	"pickup_lat" double precision NOT NULL,
	"pickup_lng" double precision NOT NULL,
	"pickup_address" text NOT NULL,
	"dropoff_lat" double precision NOT NULL,
	"dropoff_lng" double precision NOT NULL,
	"dropoff_address" text NOT NULL,
	"offered_fare" integer NOT NULL,
	"status" "ride_request_status" DEFAULT 'open'::"ride_request_status" NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "trips" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"ride_request_id" uuid NOT NULL UNIQUE,
	"rider_id" uuid NOT NULL,
	"driver_id" uuid NOT NULL,
	"agreed_fare" integer NOT NULL,
	"status" "trip_status" DEFAULT 'driver_assigned'::"trip_status" NOT NULL,
	"cancelled_by" uuid,
	"rider_confirmed_end" boolean DEFAULT false NOT NULL,
	"arrived_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "driver_locations_online_idx" ON "driver_locations" ("online","lat","lng");--> statement-breakpoint
CREATE INDEX "ride_requests_open_idx" ON "ride_requests" ("status","vehicle_type","pickup_lat","pickup_lng");--> statement-breakpoint
CREATE UNIQUE INDEX "ride_requests_one_open_per_rider" ON "ride_requests" ("rider_id") WHERE status = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "trips_one_active_per_driver" ON "trips" ("driver_id") WHERE status IN ('driver_assigned', 'driver_arrived', 'in_progress');--> statement-breakpoint
CREATE UNIQUE INDEX "trips_one_active_per_rider" ON "trips" ("rider_id") WHERE status IN ('driver_assigned', 'driver_arrived', 'in_progress');--> statement-breakpoint
CREATE INDEX "trips_driver_ended_idx" ON "trips" ("driver_id","ended_at");--> statement-breakpoint
ALTER TABLE "driver_locations" ADD CONSTRAINT "driver_locations_driver_id_users_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "ride_offers" ADD CONSTRAINT "ride_offers_ride_request_id_ride_requests_id_fkey" FOREIGN KEY ("ride_request_id") REFERENCES "ride_requests"("id");--> statement-breakpoint
ALTER TABLE "ride_offers" ADD CONSTRAINT "ride_offers_driver_id_users_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "ride_requests" ADD CONSTRAINT "ride_requests_rider_id_users_id_fkey" FOREIGN KEY ("rider_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "trips" ADD CONSTRAINT "trips_ride_request_id_ride_requests_id_fkey" FOREIGN KEY ("ride_request_id") REFERENCES "ride_requests"("id");--> statement-breakpoint
ALTER TABLE "trips" ADD CONSTRAINT "trips_rider_id_users_id_fkey" FOREIGN KEY ("rider_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "trips" ADD CONSTRAINT "trips_driver_id_users_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "trips" ADD CONSTRAINT "trips_cancelled_by_users_id_fkey" FOREIGN KEY ("cancelled_by") REFERENCES "users"("id");