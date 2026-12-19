ALTER TABLE "processing_runs" ADD COLUMN "waiting_for" varchar(40);--> statement-breakpoint
ALTER TABLE "processing_runs" ADD COLUMN "waiting_since" timestamp;--> statement-breakpoint
ALTER TABLE "world_updates" ADD COLUMN "waiting_for" varchar(40);--> statement-breakpoint
ALTER TABLE "world_updates" ADD COLUMN "waiting_since" timestamp;--> statement-breakpoint
ALTER TABLE "processing_runs" ADD CONSTRAINT "processing_runs_waiting_for_check" CHECK ("processing_runs"."waiting_for" in ('transcription_no_model', 'transcription_unsupported', 'transcription_refused', 'recaps_no_model'));--> statement-breakpoint
ALTER TABLE "world_updates" ADD CONSTRAINT "world_updates_waiting_for_check" CHECK ("world_updates"."waiting_for" in ('transcription_no_model', 'transcription_unsupported', 'transcription_refused', 'recaps_no_model'));