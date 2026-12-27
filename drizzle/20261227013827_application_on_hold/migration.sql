ALTER TYPE "driver_application_status" ADD VALUE 'on_hold';--> statement-breakpoint
ALTER TABLE "driver_applications" ADD COLUMN "hold_note" text;--> statement-breakpoint
ALTER TABLE "driver_applications" ADD COLUMN "held_by" uuid;--> statement-breakpoint
ALTER TABLE "driver_applications" ADD COLUMN "held_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "driver_applications" ADD CONSTRAINT "driver_applications_held_by_users_id_fkey" FOREIGN KEY ("held_by") REFERENCES "users"("id");