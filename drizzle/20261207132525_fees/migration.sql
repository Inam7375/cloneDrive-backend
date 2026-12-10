CREATE TYPE "fee_bill_status" AS ENUM('unpaid', 'paid', 'waived');--> statement-breakpoint
CREATE TABLE "fee_alerts" (
	"driver_id" uuid,
	"alert_date" date,
	"unpaid_total" integer NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fee_alerts_pkey" PRIMARY KEY("driver_id","alert_date")
);
--> statement-breakpoint
CREATE TABLE "fee_bills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"driver_id" uuid NOT NULL,
	"shift_date" date NOT NULL,
	"vehicle_type" "vehicle_type" NOT NULL,
	"earnings" integer NOT NULL,
	"fee" integer NOT NULL,
	"bill_ref" text NOT NULL UNIQUE,
	"status" "fee_bill_status" DEFAULT 'unpaid'::"fee_bill_status" NOT NULL,
	"paid_at" timestamp with time zone,
	"waived_by" uuid,
	"waived_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fee_bills_one_per_shift" UNIQUE("driver_id","shift_date")
);
--> statement-breakpoint
CREATE TABLE "fee_config" (
	"id" bigserial PRIMARY KEY,
	"vehicle_type" "vehicle_type" NOT NULL,
	"half_threshold" integer NOT NULL,
	"half_fee" integer NOT NULL,
	"full_threshold" integer NOT NULL,
	"full_fee" integer NOT NULL,
	"effective_from" date NOT NULL,
	CONSTRAINT "fee_config_vehicle_date" UNIQUE("vehicle_type","effective_from")
);
--> statement-breakpoint
CREATE TABLE "payment_events" (
	"id" bigserial PRIMARY KEY,
	"provider" text NOT NULL,
	"provider_txn_id" text NOT NULL UNIQUE,
	"bill_ref" text NOT NULL,
	"amount" integer NOT NULL,
	"outcome" text NOT NULL,
	"payload" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "fee_bills_status_idx" ON "fee_bills" ("status","driver_id");--> statement-breakpoint
ALTER TABLE "fee_alerts" ADD CONSTRAINT "fee_alerts_driver_id_users_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "fee_bills" ADD CONSTRAINT "fee_bills_driver_id_users_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "fee_bills" ADD CONSTRAINT "fee_bills_waived_by_users_id_fkey" FOREIGN KEY ("waived_by") REFERENCES "users"("id");