CREATE TABLE "admin_role_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" varchar(20) NOT NULL,
	"actor_user_id" varchar(20),
	"action" varchar(10) NOT NULL,
	"source" varchar(20) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admin_role_changes_action_check" CHECK ("admin_role_changes"."action" in ('grant', 'revoke')),
	CONSTRAINT "admin_role_changes_source_check" CHECK ("admin_role_changes"."source" in ('env', 'dev_sign_in', 'admin_page'))
);
--> statement-breakpoint
ALTER TABLE "admin_role_changes" ADD CONSTRAINT "admin_role_changes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_role_changes" ADD CONSTRAINT "admin_role_changes_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admin_role_changes_created_idx" ON "admin_role_changes" USING btree ("created_at");