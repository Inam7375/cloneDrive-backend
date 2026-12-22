CREATE TYPE "vehicle_status" AS ENUM('draft', 'pending', 'approved', 'rejected');--> statement-breakpoint
CREATE TABLE "ride_request_ignores" (
	"ride_request_id" uuid,
	"driver_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ride_request_ignores_pkey" PRIMARY KEY("ride_request_id","driver_id")
);
--> statement-breakpoint
CREATE TABLE "vehicle_documents" (
	"vehicle_id" uuid,
	"type" "driver_document_type",
	"storage_key" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"uploaded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vehicle_documents_pkey" PRIMARY KEY("vehicle_id","type")
);
--> statement-breakpoint
CREATE TABLE "vehicles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"driver_id" uuid NOT NULL,
	"status" "vehicle_status" DEFAULT 'draft'::"vehicle_status" NOT NULL,
	"vehicle_type" "vehicle_type" NOT NULL,
	"plate" text NOT NULL,
	"make" text NOT NULL,
	"model" text NOT NULL,
	"color" text NOT NULL,
	"year" integer NOT NULL,
	"rejection_reason" text,
	"rejected_documents" "driver_document_type"[],
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"submitted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "driver_applications" ADD COLUMN "active_vehicle_id" uuid;--> statement-breakpoint
ALTER TABLE "driver_applications" ADD COLUMN "vehicle_locked_until" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "vehicles_driver_plate" ON "vehicles" ("driver_id","plate");--> statement-breakpoint
CREATE INDEX "vehicles_status_idx" ON "vehicles" ("status","submitted_at");--> statement-breakpoint
ALTER TABLE "ride_request_ignores" ADD CONSTRAINT "ride_request_ignores_ride_request_id_ride_requests_id_fkey" FOREIGN KEY ("ride_request_id") REFERENCES "ride_requests"("id");--> statement-breakpoint
ALTER TABLE "ride_request_ignores" ADD CONSTRAINT "ride_request_ignores_driver_id_users_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "vehicle_documents" ADD CONSTRAINT "vehicle_documents_vehicle_id_vehicles_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id");--> statement-breakpoint
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_driver_id_users_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_reviewed_by_users_id_fkey" FOREIGN KEY ("reviewed_by") REFERENCES "users"("id");--> statement-breakpoint
-- Approved drivers already have one vehicle, in their application: make it their first, active vehicle.
INSERT INTO "vehicles" ("driver_id", "status", "vehicle_type", "plate", "make", "model", "color", "year", "reviewed_by", "reviewed_at", "submitted_at")
SELECT "user_id", 'approved', "vehicle_type", "vehicle_plate", "vehicle_make", "vehicle_model", "vehicle_color", "vehicle_year", "reviewed_by", "reviewed_at", "submitted_at"
FROM "driver_applications" WHERE "status" = 'approved';
--> statement-breakpoint
UPDATE "driver_applications" a SET "active_vehicle_id" = v."id" FROM "vehicles" v WHERE v."driver_id" = a."user_id";
--> statement-breakpoint
INSERT INTO "vehicle_documents" ("vehicle_id", "type", "storage_key", "content_type", "size_bytes", "uploaded_at")
SELECT v."id", d."type", d."storage_key", d."content_type", d."size_bytes", d."uploaded_at"
FROM "driver_documents" d JOIN "vehicles" v ON v."driver_id" = d."user_id"
WHERE d."type" IN ('vehicle_registration', 'vehicle_photo');
