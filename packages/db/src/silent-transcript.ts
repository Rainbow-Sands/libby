import { sql, type SQL } from "drizzle-orm";
import { sessionNamingSql } from "./speaker-naming.ts";

// Finished sessions with nothing to write a recap from: nobody spoke, or Who's
// who leaves out everyone who did. A run whose transcript has lines never
// finishes without a recap, and one without lines never keeps one
// (completeProcessingRun), so the run that made the transcript tells. In some
// old sessions it doesn't: it failed after its empty transcript was published,
// or finished with a recap from before it went back for names. There the
// session's newest finished run does, once one has ended without a recap.
const silentTranscript = (when: SQL) => sql<boolean>`(exists (
  select 1 from "session_artifacts" "silent"
  join "processing_runs" "maker" on "maker"."id" = "silent"."generated_by_run_id"
  where "silent"."session_id" = "sessions"."id" and "silent"."is_current"
    and "silent"."kind" = 'transcript'
    and "maker"."status" = 'done' and "maker"."recap" is null and ${when}
) or exists (
  select 1 from (
    select "finished"."recap", "finished"."transcript_naming" from "processing_runs" "finished"
    where "finished"."session_id" = "sessions"."id" and "finished"."status" = 'done'
    order by "finished"."created_at" desc limit 1
  ) "maker"
  where "maker"."recap" is null and ${when}
))`;

// Whether the current transcript of the session in scope as sessions is known
// to have no lines.
export function transcriptSilentSql(): SQL<boolean> {
  return silentTranscript(sql`true`);
}

// Whether it has no lines to write from either: no clip has a transcription,
// so no name can give it a recap.
export function withoutLinesSql(): SQL<boolean> {
  return sql<boolean>`(${transcriptSilentSql()} and not exists (
    select 1 from "session_segments" "heard"
    where "heard"."session_id" = "sessions"."id"
      and "heard"."transcription_status" = 'completed' and "heard"."transcript" is not null
  ))`;
}

// Whether writing its recap again can't give one either: it has no lines, and
// the names it was made with are the ones the session has now. With other names
// a voice may be back, and the run puts the transcript together again first
// (useNewNames).
export function nothingToRecapSql(): SQL<boolean> {
  const naming = sessionNamingSql(sql`"sessions"."id"`);
  return silentTranscript(
    sql`(${naming} is null or "maker"."transcript_naming" is not distinct from ${naming})`,
  );
}

// Whether Who's who says that no voice of the session in scope as sessions is
// part of the game, so every line of its transcript is hidden.
export function everyoneLeftOutSql(): SQL<boolean> {
  return sql<boolean>`("sessions"."speakers_confirmed_at" is not null and coalesce((
    select bool_and("voice"."ignored") from "session_speakers" "voice"
    where "voice"."session_id" = "sessions"."id"
  ), false))`;
}

// What a page may call safe of the session in scope as sessions: a recap, and
// a current transcript that has lines. Notes don't prove there is a recap: a
// re-transcription that heard no speech clears the recap and keeps old notes.
export interface KeptResults {
  hasRecap: boolean;
  hasTranscript: boolean;
}

export function transcriptHasLinesSql(): SQL<boolean> {
  return sql<boolean>`(exists (
    select 1 from "session_artifacts" "kept"
    where "kept"."session_id" = "sessions"."id" and "kept"."is_current"
      and "kept"."kind" = 'transcript'
  ) and not ${transcriptSilentSql()})`;
}

export function keptResultsSql(): { hasRecap: SQL<boolean>; hasTranscript: SQL<boolean> } {
  return {
    hasRecap: sql<boolean>`("sessions"."recap" is not null or "sessions"."recap_sections" is not null)`,
    hasTranscript: transcriptHasLinesSql(),
  };
}
