CREATE TABLE "discord_ask_answers" (
	"message_id" varchar(20) PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "discord_ask_answers_created_idx" ON "discord_ask_answers" USING btree ("created_at");