CREATE TYPE "sos_outcome" AS ENUM('false_alarm', 'warning', 'ban', 'police_case');--> statement-breakpoint
CREATE TYPE "sos_status" AS ENUM('open', 'accepted', 'closed');--> statement-breakpoint
CREATE TABLE "recordings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"incident_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"r2_key" text NOT NULL UNIQUE,
	"content_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"legal_hold" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sos_incidents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"trip_id" uuid NOT NULL,
	"rider_id" uuid NOT NULL,
	"driver_id" uuid NOT NULL,
	"triggered_by" uuid NOT NULL,
	"status" "sos_status" DEFAULT 'open'::"sos_status" NOT NULL,
	"agent_id" uuid,
	"outcome" "sos_outcome",
	"notes" text,
	"track_token_hash" text NOT NULL UNIQUE,
	"driver_stream_seen_at" timestamp with time zone,
	"driver_suspended_at" timestamp with time zone,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_at" timestamp with time zone,
	"closed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "sos_locations" (
	"id" bigserial PRIMARY KEY,
	"incident_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "trusted_contacts" (
	"user_id" uuid,
	"phone" text,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trusted_contacts_pkey" PRIMARY KEY("user_id","phone")
);
--> statement-breakpoint
ALTER TABLE "driver_applications" ADD COLUMN "suspended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "driver_applications" ADD COLUMN "suspended_reason" text;--> statement-breakpoint
CREATE INDEX "recordings_expiry_idx" ON "recordings" ("legal_hold","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sos_one_live_per_trip" ON "sos_incidents" ("trip_id") WHERE status <> 'closed';--> statement-breakpoint
CREATE INDEX "sos_status_idx" ON "sos_incidents" ("status","opened_at");--> statement-breakpoint
CREATE INDEX "sos_locations_incident_idx" ON "sos_locations" ("incident_id","at");--> statement-breakpoint
ALTER TABLE "recordings" ADD CONSTRAINT "recordings_incident_id_sos_incidents_id_fkey" FOREIGN KEY ("incident_id") REFERENCES "sos_incidents"("id");--> statement-breakpoint
ALTER TABLE "recordings" ADD CONSTRAINT "recordings_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "sos_incidents" ADD CONSTRAINT "sos_incidents_trip_id_trips_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("id");--> statement-breakpoint
ALTER TABLE "sos_incidents" ADD CONSTRAINT "sos_incidents_rider_id_users_id_fkey" FOREIGN KEY ("rider_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "sos_incidents" ADD CONSTRAINT "sos_incidents_driver_id_users_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "sos_incidents" ADD CONSTRAINT "sos_incidents_triggered_by_users_id_fkey" FOREIGN KEY ("triggered_by") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "sos_incidents" ADD CONSTRAINT "sos_incidents_agent_id_users_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "sos_locations" ADD CONSTRAINT "sos_locations_incident_id_sos_incidents_id_fkey" FOREIGN KEY ("incident_id") REFERENCES "sos_incidents"("id");--> statement-breakpoint
ALTER TABLE "sos_locations" ADD CONSTRAINT "sos_locations_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "trusted_contacts" ADD CONSTRAINT "trusted_contacts_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id");