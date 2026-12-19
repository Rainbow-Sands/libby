CREATE TABLE "ai_outages" (
	"provider_id" uuid PRIMARY KEY NOT NULL,
	"base_url" text NOT NULL,
	"error" text NOT NULL,
	"started_at" timestamp NOT NULL,
	"probes" integer DEFAULT 0 NOT NULL,
	"next_probe_at" timestamp NOT NULL,
	"probe_started_at" timestamp,
	"answered_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "processing_runs" DROP CONSTRAINT "processing_runs_waiting_for_check";--> statement-breakpoint
ALTER TABLE "world_updates" DROP CONSTRAINT "world_updates_waiting_for_check";--> statement-breakpoint
ALTER TABLE "ai_outages" ADD CONSTRAINT "ai_outages_provider_id_ai_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."ai_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "processing_runs" ADD CONSTRAINT "processing_runs_waiting_for_check" CHECK ("processing_runs"."waiting_for" in ('transcription_no_model', 'transcription_unsupported', 'transcription_refused', 'recaps_no_model', 'transcription_unreachable', 'recaps_unreachable'));--> statement-breakpoint
ALTER TABLE "world_updates" ADD CONSTRAINT "world_updates_waiting_for_check" CHECK ("world_updates"."waiting_for" in ('transcription_no_model', 'transcription_unsupported', 'transcription_refused', 'recaps_no_model', 'transcription_unreachable', 'recaps_unreachable'));