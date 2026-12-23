CREATE TABLE "campaign_billing_waits" (
	"campaign_id" uuid NOT NULL,
	"work" varchar(20) NOT NULL,
	"session_id" varchar(30),
	"since" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "campaign_billing_waits_campaign_id_work_pk" PRIMARY KEY("campaign_id","work"),
	CONSTRAINT "campaign_billing_waits_work_check" CHECK ("campaign_billing_waits"."work" in ('world', 'links', 'backfill'))
);
--> statement-breakpoint
ALTER TABLE "processing_runs" ADD COLUMN "billing_waiting_since" timestamp;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "billing_basis" varchar(10);--> statement-breakpoint
ALTER TABLE "campaign_billing_waits" ADD CONSTRAINT "campaign_billing_waits_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaign_billing_waits" ADD CONSTRAINT "campaign_billing_waits_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "campaign_billing_waits_session_idx" ON "campaign_billing_waits" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "processing_runs_billing_waiting_idx" ON "processing_runs" USING btree ("billing_waiting_since") WHERE "processing_runs"."billing_waiting_since" is not null;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_billing_basis_check" CHECK ("sessions"."billing_basis" in ('access', 'trial'));--> statement-breakpoint
-- Every session so far was let through under the old rule (billing was checked
-- before recording), so it keeps counting towards the trial as it did. One
-- still being processed was promised it would finish, so it does, whatever
-- its DM's billing says now.
UPDATE "sessions" SET "billing_basis" = CASE WHEN "active_run_id" IS NOT NULL THEN 'trial' ELSE 'access' END;
