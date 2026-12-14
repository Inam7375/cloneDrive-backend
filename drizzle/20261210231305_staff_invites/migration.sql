CREATE TABLE "staff_invites" (
	"user_id" uuid PRIMARY KEY,
	"created_by" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ticket_hash" text UNIQUE,
	"ticket_expires_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "staff_invites" ADD CONSTRAINT "staff_invites_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "staff_invites" ADD CONSTRAINT "staff_invites_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id");