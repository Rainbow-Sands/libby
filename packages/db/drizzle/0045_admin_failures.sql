CREATE TABLE "handled_session_problems" (
	"run_id" uuid NOT NULL,
	"kind" varchar(20) NOT NULL,
	"handled_by_user_id" varchar(20),
	"handled_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "handled_session_problems_run_id_kind_pk" PRIMARY KEY("run_id","kind"),
	CONSTRAINT "handled_session_problems_kind_check" CHECK ("handled_session_problems"."kind" in ('failed', 'partial', 'stuck'))
);
--> statement-breakpoint
CREATE TABLE "handled_world_updates" (
	"session_id" varchar(30) PRIMARY KEY NOT NULL,
	"failed_at" timestamp NOT NULL,
	"handled_by_user_id" varchar(20),
	"handled_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "processing_runs" ADD COLUMN "failed_step" varchar(20);--> statement-breakpoint
ALTER TABLE "handled_session_problems" ADD CONSTRAINT "handled_session_problems_run_id_processing_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."processing_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handled_session_problems" ADD CONSTRAINT "handled_session_problems_handled_by_user_id_users_id_fk" FOREIGN KEY ("handled_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handled_world_updates" ADD CONSTRAINT "handled_world_updates_session_id_world_updates_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."world_updates"("session_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handled_world_updates" ADD CONSTRAINT "handled_world_updates_handled_by_user_id_users_id_fk" FOREIGN KEY ("handled_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;