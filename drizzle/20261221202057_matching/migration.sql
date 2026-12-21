ALTER TABLE "ride_offers" ADD COLUMN "counter_amount" integer;--> statement-breakpoint
ALTER TABLE "ride_offers" ADD COLUMN "counter_status" text;--> statement-breakpoint
ALTER TABLE "ride_requests" ADD COLUMN "auto_match" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ride_requests" ADD COLUMN "exact_pickup" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "show_location_to_drivers" boolean DEFAULT true NOT NULL;