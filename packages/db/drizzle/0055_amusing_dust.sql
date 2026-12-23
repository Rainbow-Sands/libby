CREATE TABLE "deleted_sessions" (
	"id" varchar(30) PRIMARY KEY NOT NULL,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "recording_stopped_at" timestamp with time zone;