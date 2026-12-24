CREATE TABLE "undeleted_clips" (
	"session_id" varchar(30) NOT NULL,
	"segment_id" text NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	"handled_at" timestamp with time zone,
	"handled_by_user_id" varchar(20),
	CONSTRAINT "undeleted_clips_session_id_segment_id_pk" PRIMARY KEY("session_id","segment_id")
);
--> statement-breakpoint
ALTER TABLE "undeleted_clips" ADD CONSTRAINT "undeleted_clips_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "undeleted_clips" ADD CONSTRAINT "undeleted_clips_handled_by_user_id_users_id_fk" FOREIGN KEY ("handled_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;