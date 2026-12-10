CREATE TYPE "driver_application_status" AS ENUM('draft', 'submitted', 'approved', 'rejected');--> statement-breakpoint
CREATE TYPE "driver_document_type" AS ENUM('cnic_front', 'cnic_back', 'selfie', 'driving_license', 'vehicle_registration', 'vehicle_photo', 'police_certificate');--> statement-breakpoint
CREATE TYPE "gender" AS ENUM('male', 'female');--> statement-breakpoint
CREATE TYPE "user_role" AS ENUM('user', 'ops', 'admin');--> statement-breakpoint
CREATE TYPE "vehicle_type" AS ENUM('car', 'bike');--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" bigserial PRIMARY KEY,
	"actor_id" uuid NOT NULL,
	"action" text NOT NULL,
	"target" text NOT NULL,
	"ip" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "driver_applications" (
	"user_id" uuid PRIMARY KEY,
	"status" "driver_application_status" DEFAULT 'draft'::"driver_application_status" NOT NULL,
	"vehicle_type" "vehicle_type" NOT NULL,
	"full_name" text NOT NULL,
	"gender" "gender" NOT NULL,
	"cnic_encrypted" text NOT NULL,
	"cnic_hash" text NOT NULL UNIQUE,
	"license_number" text NOT NULL,
	"vehicle_plate" text NOT NULL,
	"vehicle_make" text NOT NULL,
	"vehicle_model" text NOT NULL,
	"vehicle_color" text NOT NULL,
	"vehicle_year" integer NOT NULL,
	"recording_consent_at" timestamp with time zone NOT NULL,
	"rejection_reason" text,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"submitted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "driver_documents" (
	"user_id" uuid,
	"type" "driver_document_type",
	"storage_key" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"uploaded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "driver_documents_pkey" PRIMARY KEY("user_id","type")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"phone" text NOT NULL UNIQUE,
	"role" "user_role" DEFAULT 'user'::"user_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "driver_applications_status_idx" ON "driver_applications" ("status","submitted_at");--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_actor_id_users_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "driver_applications" ADD CONSTRAINT "driver_applications_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "driver_applications" ADD CONSTRAINT "driver_applications_reviewed_by_users_id_fkey" FOREIGN KEY ("reviewed_by") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "driver_documents" ADD CONSTRAINT "driver_documents_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id");