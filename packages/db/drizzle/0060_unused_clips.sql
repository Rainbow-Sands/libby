CREATE TABLE "unused_clips" (
	"session_id" varchar(30) PRIMARY KEY NOT NULL,
	"clips" integer NOT NULL,
	"segment_ids" text[] NOT NULL,
	"found_at" timestamp with time zone DEFAULT now() NOT NULL,
	"handled_at" timestamp with time zone,
	"handled_by_user_id" varchar(20),
	CONSTRAINT "unused_clips_clips_check" CHECK ("unused_clips"."clips" >= 0 and cardinality("unused_clips"."segment_ids") > 0)
);
--> statement-breakpoint
ALTER TABLE "unused_clips" ADD CONSTRAINT "unused_clips_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "unused_clips" ADD CONSTRAINT "unused_clips_handled_by_user_id_users_id_fk" FOREIGN KEY ("handled_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;