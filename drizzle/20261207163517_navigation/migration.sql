CREATE TABLE "fare_config" (
	"id" bigserial PRIMARY KEY,
	"vehicle_type" "vehicle_type" NOT NULL,
	"base" integer NOT NULL,
	"per_km" integer NOT NULL,
	"per_min" integer NOT NULL,
	"minimum" integer NOT NULL,
	"effective_from" date NOT NULL,
	CONSTRAINT "fare_config_vehicle_date" UNIQUE("vehicle_type","effective_from")
);
--> statement-breakpoint
CREATE TABLE "landmarks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"name" text NOT NULL,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "landmarks_name_idx" ON "landmarks" (lower("name"));--> statement-breakpoint
ALTER TABLE "landmarks" ADD CONSTRAINT "landmarks_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id");