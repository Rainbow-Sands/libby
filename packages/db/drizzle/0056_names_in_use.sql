ALTER TABLE "handled_session_problems" DROP CONSTRAINT "handled_session_problems_kind_check";--> statement-breakpoint
ALTER TABLE "processing_runs" ADD COLUMN "transcript_naming" text;--> statement-breakpoint
ALTER TABLE "processing_runs" ADD COLUMN "recap_naming" text;--> statement-breakpoint
ALTER TABLE "handled_session_problems" ADD CONSTRAINT "handled_session_problems_kind_check" CHECK ("handled_session_problems"."kind" in ('failed', 'partial', 'stuck', 'names'));
--> statement-breakpoint
-- Which names each room recording's transcripts and recaps were written with,
-- for runs from before it was kept: the session's names now (the same
-- expression as sessionNamingSql) when they were last confirmed before the
-- run read them, or before its transcript was made; otherwise 'earlier',
-- which matches no naming.
UPDATE "processing_runs" "run"
SET "transcript_naming" = "known"."naming",
  "recap_naming" = CASE WHEN "run"."recap" IS NOT NULL THEN "known"."naming" END
FROM (
  SELECT "r"."id",
    CASE WHEN CASE
      WHEN "r"."speakers_confirmed_at" IS NOT NULL
        THEN "r"."speakers_confirmed_at" >= date_trunc('milliseconds', "s"."speakers_confirmed_at")
      ELSE "s"."speakers_confirmed_at" <= "made"."created_at" AT TIME ZONE 'UTC'
    END THEN "now"."naming" ELSE 'earlier' END AS "naming"
  FROM "processing_runs" "r"
  JOIN "sessions" "s" ON "s"."id" = "r"."session_id"
  CROSS JOIN LATERAL (
    SELECT "a"."created_at" FROM "session_artifacts" "a"
    WHERE "a"."session_id" = "s"."id" AND "a"."kind" = 'transcript'
      AND ("a"."generated_by_run_id" = "r"."id" OR "a"."id" = "r"."source_transcript_artifact_id")
    ORDER BY ("a"."generated_by_run_id" = "r"."id") DESC NULLS LAST
    LIMIT 1
  ) "made"
  CROSS JOIN LATERAL (
    SELECT md5(jsonb_agg(jsonb_build_array("v"."label", "v"."user_id", "v"."guest_name", "v"."ignored")
      ORDER BY "v"."label")::text) AS "naming"
    FROM "session_speakers" "v" WHERE "v"."session_id" = "s"."id"
  ) "now"
  WHERE "s"."source" = 'room' AND "s"."speakers_confirmed_at" IS NOT NULL
    AND "now"."naming" IS NOT NULL
) "known"
WHERE "known"."id" = "run"."id";
