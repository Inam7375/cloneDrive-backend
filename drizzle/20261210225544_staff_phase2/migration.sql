ALTER TABLE "audit_log" ADD COLUMN "details" text;--> statement-breakpoint
ALTER TABLE "fee_bills" ADD COLUMN "due_extended_to" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "trip_reports" ADD COLUMN "resolution" text;--> statement-breakpoint
ALTER TABLE "trip_reports" ADD COLUMN "closed_by" uuid;--> statement-breakpoint
ALTER TABLE "trip_reports" ADD COLUMN "closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "trip_reports" ADD CONSTRAINT "trip_reports_closed_by_users_id_fkey" FOREIGN KEY ("closed_by") REFERENCES "users"("id");