CREATE TABLE "billing_events" (
	"id" varchar(255) PRIMARY KEY NOT NULL,
	"type" varchar(100) NOT NULL,
	"customer_id" varchar(255),
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "dm_access_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" varchar(20) NOT NULL,
	"action" varchar(20) NOT NULL,
	"source" varchar(20) NOT NULL,
	"months" integer,
	"actor_user_id" varchar(20),
	"campaign_id" uuid,
	"checkout_id" varchar(255),
	"credit_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dm_access_grants_action_check" CHECK ("dm_access_grants"."action" in ('credit', 'revoke_credit', 'free_access', 'revoke_free_access')),
	CONSTRAINT "dm_access_grants_source_check" CHECK ("dm_access_grants"."source" in ('admin', 'sponsor', 'grandfathered'))
);
--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_subscription_status_check";--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "dm_free_access_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "dm_credit_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "dm_trial_sessions_deleted" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "billing_customer_id" varchar(255);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "billing_subscription_id" varchar(255);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "subscription_renews_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "subscription_cancels_at_period_end" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "subscription_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dm_access_grants" ADD CONSTRAINT "dm_access_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dm_access_grants" ADD CONSTRAINT "dm_access_grants_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dm_access_grants" ADD CONSTRAINT "dm_access_grants_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dm_access_grants_user_idx" ON "dm_access_grants" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "dm_access_grants_checkout_idx" ON "dm_access_grants" USING btree ("checkout_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_billing_customer_id_idx" ON "users" USING btree ("billing_customer_id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_subscription_status_check" CHECK ("users"."subscription_status" in ('none', 'active', 'trialing', 'past_due', 'canceled'));--> statement-breakpoint
-- Existing DMs keep running their games for good. Until now an admin set
-- 'active' by hand; that, and being the DM of any campaign that already
-- exists, becomes indefinite free access, recorded in the audit trail as
-- grandfathered. subscription_status only mirrors the billing provider from
-- here on. Nobody is paused by this migration.
WITH "granted" AS (
  UPDATE "users" SET "dm_free_access_since" = now()
  WHERE "subscription_status" = 'active'
    OR "id" IN (SELECT "user_id" FROM "campaign_members" WHERE "role" = 'dm')
  RETURNING "id"
)
INSERT INTO "dm_access_grants" ("user_id", "action", "source")
SELECT "id", 'free_access', 'grandfathered' FROM "granted";--> statement-breakpoint
UPDATE "users" SET "subscription_status" = 'none' WHERE "subscription_status" = 'active';
