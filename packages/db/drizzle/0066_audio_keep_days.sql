CREATE TABLE "service_settings" (
	"service" varchar(20) PRIMARY KEY NOT NULL,
	"audio_keep_days" integer,
	"started_at" timestamp with time zone NOT NULL,
	CONSTRAINT "service_settings_service_check" CHECK ("service_settings"."service" in ('web', 'worker', 'discord'))
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "audio_reminded_at" timestamp with time zone;