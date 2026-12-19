CREATE TABLE "ask_libby_conversations" (
	"campaign_id" uuid NOT NULL,
	"user_id" varchar(20) NOT NULL,
	"conversation_id" uuid NOT NULL,
	"messages" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ask_libby_conversations_campaign_id_user_id_pk" PRIMARY KEY("campaign_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "ask_libby_conversations" ADD CONSTRAINT "ask_libby_conversations_campaign_id_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ask_libby_conversations" ADD CONSTRAINT "ask_libby_conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;