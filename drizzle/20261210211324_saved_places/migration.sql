CREATE TYPE "place_kind" AS ENUM('home', 'work', 'other');--> statement-breakpoint
CREATE TABLE "saved_places" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" uuid NOT NULL,
	"kind" "place_kind" NOT NULL,
	"sealed" text NOT NULL,
	"position" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX "saved_places_user_idx" ON "saved_places" ("user_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "saved_places_one_home_work" ON "saved_places" ("user_id","kind") WHERE kind <> 'other';--> statement-breakpoint
ALTER TABLE "saved_places" ADD CONSTRAINT "saved_places_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id");