-- Outages and busy periods are now kept per provider and job. A row from before
-- does not say which job it was for, so it is dropped: held work finds no row
-- when it next wakes, sends a real request, and records its own job's outage or
-- busy period again if the provider is still down or busy.
DELETE FROM "ai_busy_providers";--> statement-breakpoint
DELETE FROM "ai_outages";--> statement-breakpoint
ALTER TABLE "ai_busy_providers" DROP CONSTRAINT "ai_busy_providers_pkey";--> statement-breakpoint
ALTER TABLE "ai_outages" DROP CONSTRAINT "ai_outages_pkey";--> statement-breakpoint
ALTER TABLE "ai_busy_providers" ADD COLUMN "job" varchar(20) NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_outages" ADD COLUMN "job" varchar(20) NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_busy_providers" ADD CONSTRAINT "ai_busy_providers_provider_id_job_pk" PRIMARY KEY("provider_id","job");--> statement-breakpoint
ALTER TABLE "ai_outages" ADD CONSTRAINT "ai_outages_provider_id_job_pk" PRIMARY KEY("provider_id","job");--> statement-breakpoint
ALTER TABLE "ai_busy_providers" ADD CONSTRAINT "ai_busy_providers_job_check" CHECK ("ai_busy_providers"."job" in ('transcription', 'recaps', 'diarization'));--> statement-breakpoint
ALTER TABLE "ai_outages" ADD CONSTRAINT "ai_outages_job_check" CHECK ("ai_outages"."job" in ('transcription', 'recaps', 'diarization'));
