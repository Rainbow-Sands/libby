import { sql, type SQL } from "drizzle-orm";

// Which names a room recording's transcript and recap were written with. A
// naming is a fingerprint of every voice's name in Who's who, so names
// compare by what they are, never by when they were saved: saving the same
// ones again, or changing one and changing it back, is no change. Each run
// keeps the naming of its transcript and of its recap
// (processing_runs.transcript_naming, recap_naming).

// The names of a session now. Null for a session with no voices to name.
// Migration 0056 works out the same expression: keep them alike.
export function sessionNamingSql(sessionId: SQL): SQL<string | null> {
  return sql<string | null>`(
    select md5(jsonb_agg(jsonb_build_array("voice"."label", "voice"."user_id",
      "voice"."guest_name", "voice"."ignored") order by "voice"."label")::text)
    from "session_speakers" "voice" where "voice"."session_id" = ${sessionId}
  )`;
}

// Whether the run in scope as processing_runs is past its transcript and that
// has other names than its session has now.
export function namesChangedSql(): SQL<boolean> {
  const naming = sessionNamingSql(sql`"processing_runs"."session_id"`);
  return sql<boolean>`(
    "processing_runs"."status" in ('summarizing', 'recapping', 'titling')
    and ${naming} is not null
    and "processing_runs"."transcript_naming" is distinct from ${naming}
  )`;
}

// Something about the run whose results the session in scope as sessions
// shows: the newest one that finished.
const published = (value: SQL) => sql`(
  select ${value} from "processing_runs" "published"
  where "published"."session_id" = "sessions"."id" and "published"."status" = 'done'
  order by "published"."created_at" desc limit 1
)`;
const current = sessionNamingSql(sql`"sessions"."id"`);

// Whether the recap a finished session shows was written with other names
// than it has now. False when it isn't known what names it was written with.
export function recapNamesBehindSql(): SQL<boolean> {
  return sql<boolean>`("sessions"."source" = 'room' and "sessions"."status" = 'done'
    and "sessions"."recap" is not null
    and coalesce(${published(sql`"published"."recap_naming"`)} <> ${current}, false))`;
}

// The same for the recap or the transcript.
export function namesBehindSql(): SQL<boolean> {
  return sql<boolean>`(${recapNamesBehindSql()} or ("sessions"."source" = 'room'
    and "sessions"."status" = 'done'
    and coalesce(${published(sql`"published"."transcript_naming"`)} <> ${current}, false)))`;
}

// Whether a finished session's transcript and recap are known to have the
// names it has now, so there is nothing to write again. Not when its notes were
// retired because everyone was left out (failProcessingRun): a voice brought
// back then needs new ones.
export function namesInUseSql(): SQL<boolean> {
  return sql<boolean>`("sessions"."status" = 'done' and coalesce(${published(
    sql`"published"."transcript_naming" = ${current} and "published"."recap_naming" = ${current}`,
  )}, false) and exists (
    select 1 from "session_artifacts" "notes" where "notes"."session_id" = "sessions"."id"
      and "notes"."is_current" and "notes"."kind" = 'session_ledger'
  ))`;
}
