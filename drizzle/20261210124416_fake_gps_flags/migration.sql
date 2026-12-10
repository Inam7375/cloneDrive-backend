CREATE TABLE "fake_gps_flags" (
	"id" bigserial PRIMARY KEY,
	"driver_id" uuid NOT NULL,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "fake_gps_flags_driver_idx" ON "fake_gps_flags" ("driver_id","at");--> statement-breakpoint
ALTER TABLE "fake_gps_flags" ADD CONSTRAINT "fake_gps_flags_driver_id_users_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id");