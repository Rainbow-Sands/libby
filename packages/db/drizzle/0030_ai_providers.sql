CREATE TABLE "ai_model_assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"campaign_id" uuid,
	"job" varchar(20) NOT NULL,
	"provider_id" uuid NOT NULL,
	"model" varchar(200) NOT NULL,
	"reasoning_effort" varchar(10),
	"updated_by_user_id" varchar(20),
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ai_model_assignments_scope_job_key" UNIQUE NULLS NOT DISTINCT("campaign_id","job"),
	CONSTRAINT "ai_model_assignments_job_check" CHECK ("ai_model_assignments"."job" in ('recaps', 'chat', 'transcription')),
	CONSTRAINT "ai_model_assignments_effort_check" CHECK ("ai_model_assignments"."reasoning_effort" is null or "ai_model_assignments"."reasoning_effort" in ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'))
);
--> statement-breakpoint
CREATE TABLE "ai_providers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(100) NOT NULL,
	"kind" varchar(20) NOT NULL,
	"base_url" text,
	"api_key_ciphertext" text,
	"api_key_hint" varchar(8),
	"discovered_models" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled_models" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checked_at" timestamp with time zone,
	"check_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ai_providers_kind_check" CHECK ("ai_providers"."kind" in ('anthropic', 'openai', 'openai-compatible'))
);
--> statement-breakpoint
ALTER TABLE "ai_model_assignments" ADD CONSTRAINT "ai_model_assignments_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_model_assignments" ADD CONSTRAINT "ai_model_assignments_provider_id_ai_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."ai_providers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_model_assignments" ADD CONSTRAINT "ai_model_assignments_updated_by_user_id_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_model_assignments_provider_idx" ON "ai_model_assignments" USING btree ("provider_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_providers_name_idx" ON "ai_providers" USING btree ("name");