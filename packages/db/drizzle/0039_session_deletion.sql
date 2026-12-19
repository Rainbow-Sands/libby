CREATE TABLE "orphaned_objects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" varchar(20) NOT NULL,
	"bucket" text,
	"object_key" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_try_at" timestamp DEFAULT (now() at time zone 'UTC') NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "world_updates" ADD COLUMN "pages_before" jsonb;--> statement-breakpoint
CREATE INDEX "orphaned_objects_next_try_idx" ON "orphaned_objects" USING btree ("next_try_at");