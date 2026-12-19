CREATE TABLE "handled_world_heads" (
	"campaign_id" uuid PRIMARY KEY NOT NULL,
	"session_id" varchar(30) NOT NULL,
	"handled_by_user_id" varchar(20),
	"handled_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "handled_world_heads" ADD CONSTRAINT "handled_world_heads_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handled_world_heads" ADD CONSTRAINT "handled_world_heads_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handled_world_heads" ADD CONSTRAINT "handled_world_heads_handled_by_user_id_users_id_fk" FOREIGN KEY ("handled_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;