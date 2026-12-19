ALTER TABLE "processing_runs" ADD COLUMN "waiting_reason_since" timestamp;--> statement-breakpoint
ALTER TABLE "world_updates" ADD COLUMN "waiting_reason_since" timestamp;