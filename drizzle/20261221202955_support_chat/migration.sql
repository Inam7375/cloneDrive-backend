CREATE TABLE "support_messages" (
	"id" bigserial PRIMARY KEY,
	"user_id" uuid NOT NULL,
	"staff_id" uuid,
	"sealed" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "support_messages_user_idx" ON "support_messages" ("user_id","id");--> statement-breakpoint
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_staff_id_users_id_fkey" FOREIGN KEY ("staff_id") REFERENCES "users"("id");