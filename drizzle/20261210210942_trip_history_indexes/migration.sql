CREATE INDEX "trips_rider_history_idx" ON "trips" ("rider_id","created_at");--> statement-breakpoint
CREATE INDEX "trips_driver_history_idx" ON "trips" ("driver_id","created_at");