CREATE TABLE "ai_busy_providers" (
	"provider_id" uuid PRIMARY KEY NOT NULL,
	"base_url" text NOT NULL,
	"error" text NOT NULL,
	"strikes" integer NOT NULL,
	"holds" integer DEFAULT 0 NOT NULL,
	"last_rejected_at" timestamp NOT NULL,
	"held_since" timestamp,
	"busy_until" timestamp,
	"release_at" timestamp,
	"queued_until" timestamp
);
--> statement-breakpoint
ALTER TABLE "processing_runs" DROP CONSTRAINT "processing_runs_waiting_for_check";--> statement-breakpoint
ALTER TABLE "world_updates" DROP CONSTRAINT "world_updates_waiting_for_check";--> statement-breakpoint
ALTER TABLE "ai_busy_providers" ADD CONSTRAINT "ai_busy_providers_provider_id_ai_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."ai_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "processing_runs" ADD CONSTRAINT "processing_runs_waiting_for_check" CHECK ("processing_runs"."waiting_for" in ('transcription_no_model', 'transcription_unsupported', 'transcription_refused', 'recaps_no_model', 'transcription_unreachable', 'recaps_unreachable', 'transcription_busy', 'recaps_busy'));--> statement-breakpoint
ALTER TABLE "world_updates" ADD CONSTRAINT "world_updates_waiting_for_check" CHECK ("world_updates"."waiting_for" in ('transcription_no_model', 'transcription_unsupported', 'transcription_refused', 'recaps_no_model', 'transcription_unreachable', 'recaps_unreachable', 'transcription_busy', 'recaps_busy'));