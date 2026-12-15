CREATE TABLE "firebase_sign_ins" (
	"token_hash" text PRIMARY KEY,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
