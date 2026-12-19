CREATE TABLE "world_edit_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"campaign_id" uuid NOT NULL,
	"user_id" varchar(20) NOT NULL,
	"edit" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"applied_edit_id" uuid,
	"applied_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "world_edit_proposals" ADD CONSTRAINT "world_edit_proposals_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "world_edit_proposals" ADD CONSTRAINT "world_edit_proposals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "world_edit_proposals" ADD CONSTRAINT "world_edit_proposals_applied_edit_id_world_edits_id_fk" FOREIGN KEY ("applied_edit_id") REFERENCES "public"."world_edits"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "world_edit_proposals_campaign_idx" ON "world_edit_proposals" USING btree ("campaign_id","created_at");