ALTER TABLE "campaigns" ADD COLUMN "recording_control" varchar(10) DEFAULT 'members' NOT NULL;--> statement-breakpoint
ALTER TABLE "processing_runs" ADD COLUMN "recording_notice_message_id" varchar(20);--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_recording_control_check" CHECK ("campaigns"."recording_control" in ('members', 'dm'));