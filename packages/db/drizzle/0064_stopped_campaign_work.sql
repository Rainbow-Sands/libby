CREATE TABLE "stopped_campaign_work" (
	"campaign_id" uuid NOT NULL,
	"work" varchar(20) NOT NULL,
	"error" text NOT NULL,
	"stopped_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stopped_campaign_work_campaign_id_work_pk" PRIMARY KEY("campaign_id","work"),
	CONSTRAINT "stopped_campaign_work_work_check" CHECK ("stopped_campaign_work"."work" in ('links', 'backfill'))
);
--> statement-breakpoint
ALTER TABLE "stopped_campaign_work" ADD CONSTRAINT "stopped_campaign_work_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;