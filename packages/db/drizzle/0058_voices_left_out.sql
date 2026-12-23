CREATE TABLE "session_namings" (
	"session_id" varchar(30) NOT NULL,
	"naming" text NOT NULL,
	"names" jsonb NOT NULL,
	CONSTRAINT "session_namings_session_id_naming_pk" PRIMARY KEY("session_id","naming")
);
--> statement-breakpoint
ALTER TABLE "processing_runs" ADD COLUMN "ledger_naming" text;--> statement-breakpoint
ALTER TABLE "session_namings" ADD CONSTRAINT "session_namings_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;