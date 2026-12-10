CREATE TABLE "trip_shares" (
	"token_hash" text PRIMARY KEY,
	"trip_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "trip_shares_trip_idx" ON "trip_shares" ("trip_id","created_by");--> statement-breakpoint
ALTER TABLE "trip_shares" ADD CONSTRAINT "trip_shares_trip_id_trips_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("id");--> statement-breakpoint
ALTER TABLE "trip_shares" ADD CONSTRAINT "trip_shares_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id");