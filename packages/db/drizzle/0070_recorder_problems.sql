CREATE TABLE "recorder_problems" (
	"kind" varchar(20) PRIMARY KEY NOT NULL,
	"state" varchar(20) NOT NULL,
	"since" timestamp with time zone NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "recorder_problems_kind_check" CHECK ("recorder_problems"."kind" in ('recordings-folder')),
	CONSTRAINT "recorder_problems_state_check" CHECK ("recorder_problems"."state" in ('none', 'none-waiting', 'fallback', 'waiting', 'unread'))
);
