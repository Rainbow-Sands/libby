CREATE TABLE "storage_outages" (
	"bucket" text NOT NULL,
	"operation" varchar(5) NOT NULL,
	"error" text NOT NULL,
	"started_at" timestamp NOT NULL,
	"checked_at" timestamp NOT NULL,
	"ended_at" timestamp,
	"answered_at" timestamp,
	"answered_by" varchar(36),
	CONSTRAINT "storage_outages_bucket_operation_pk" PRIMARY KEY("bucket","operation"),
	CONSTRAINT "storage_outages_operation_check" CHECK ("storage_outages"."operation" in ('read', 'write'))
);
--> statement-breakpoint
ALTER TABLE "processing_runs" DROP CONSTRAINT "processing_runs_waiting_for_check";--> statement-breakpoint
ALTER TABLE "world_updates" DROP CONSTRAINT "world_updates_waiting_for_check";--> statement-breakpoint
ALTER TABLE "processing_runs" ADD COLUMN "kept_answer" jsonb;--> statement-breakpoint
ALTER TABLE "processing_runs" ADD CONSTRAINT "processing_runs_waiting_for_check" CHECK ("processing_runs"."waiting_for" in ('transcription_no_model', 'transcription_unsupported', 'transcription_refused', 'recaps_no_model', 'diarization_no_model', 'diarization_unsupported', 'diarization_refused', 'transcription_unreachable', 'recaps_unreachable', 'diarization_unreachable', 'transcription_busy', 'recaps_busy', 'diarization_busy', 'storage_unreachable'));--> statement-breakpoint
ALTER TABLE "world_updates" ADD CONSTRAINT "world_updates_waiting_for_check" CHECK ("world_updates"."waiting_for" in ('transcription_no_model', 'transcription_unsupported', 'transcription_refused', 'recaps_no_model', 'diarization_no_model', 'diarization_unsupported', 'diarization_refused', 'transcription_unreachable', 'recaps_unreachable', 'diarization_unreachable', 'transcription_busy', 'recaps_busy', 'diarization_busy', 'storage_unreachable'));