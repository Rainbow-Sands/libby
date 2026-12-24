ALTER TABLE "campaign_reminders" ADD COLUMN "posted_session_at" timestamp with time zone;--> statement-breakpoint
-- Until now a claimed reminder was never posted again, so the deploy itself repeats none.
UPDATE "campaign_reminders" SET "posted_session_at" = "recap_session_at";