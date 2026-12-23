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
    select md5(${voiceNames}::text)
    from "session_speakers" "voice" where "voice"."session_id" = ${sessionId}
  )`;
}

const voiceNames = sql`jsonb_agg(jsonb_build_array("voice"."label", "voice"."user_id",
      "voice"."guest_name", "voice"."ignored") order by "voice"."label")`;

// Keeps what a session's naming stands for now (session_namings).
export function rememberNamingSql(sessionId: string): SQL {
  return sql`
    insert into "session_namings" ("session_id", "naming", "names")
    select "voice"."session_id", md5(${voiceNames}::text), ${voiceNames}
    from "session_speakers" "voice" where "voice"."session_id" = ${sessionId}
    group by "voice"."session_id"
    on conflict do nothing`;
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

// Whether a finished session has a recap but no notes, though a voice is in the
// game: they were retired when everyone was left out (failProcessingRun), and
// no run has written new ones since the voice came back.
export function notesLostSql(): SQL<boolean> {
  return sql<boolean>`("sessions"."source" = 'room' and "sessions"."status" = 'done'
    and "sessions"."recap" is not null and exists (
      select 1 from "session_speakers" "voice"
      where "voice"."session_id" = "sessions"."id" and not "voice"."ignored"
    ) and not exists (
      select 1 from "session_artifacts" "notes"
      where "notes"."session_id" = "sessions"."id" and "notes"."is_current"
        and "notes"."kind" in ('session_ledger', 'detailed_record')
    ))`;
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

// The naming of the recap a finished session shows, and of its notes. A run
// that went back for names can publish either as it was before.
const recapNaming = (session: SQL) => sql`(
  select "published"."recap_naming" from "processing_runs" "published"
  where "published"."session_id" = ${session}."id" and "published"."status" = 'done'
    and ${session}."recap" is not null
  order by "published"."created_at" desc limit 1
)`;
const ledgerNaming = (session: SQL) => sql`(
  select coalesce("writer"."ledger_naming", "writer"."recap_naming")
  from "session_artifacts" "notes"
  join "processing_runs" "writer" on "writer"."id" = "notes"."generated_by_run_id"
  where "notes"."session_id" = ${session}."id" and "notes"."is_current"
    and "notes"."kind" = 'session_ledger'
  limit 1
)`;

// How many voices are left out now that were in the game under `naming`, so
// what was written with it may hold what they said. 0 when it isn't known what
// that naming stood for (names saved before session_namings).
const leftOutSince = (session: SQL, naming: SQL) => sql<number>`(
  select count(*)::int from "session_namings" "then"
  join "session_speakers" "voice" on "voice"."session_id" = "then"."session_id"
    and "voice"."ignored"
  where "then"."session_id" = ${session}."id" and "then"."naming" = ${naming}
    and not exists (
      select 1 from jsonb_array_elements("then"."names") "was"
      where "was"->>0 = "voice"."label" and ("was"->>3)::boolean
    )
)`;

// Whether what was written with `naming` can't be told to be clean: the names
// are others now, a voice is left out, and nobody kept which were then.
const maybeLeftOutSince = (session: SQL, naming: SQL) => sql<boolean>`(
  coalesce(${naming} <> ${sessionNamingSql(sql`${session}."id"`)}, false)
  and exists (
    select 1 from "session_speakers" "voice"
    where "voice"."session_id" = ${session}."id" and "voice"."ignored"
  )
  and not exists (
    select 1 from "session_namings" "then"
    where "then"."session_id" = ${session}."id" and "then"."naming" = ${naming}
  )
)`;

const SESSIONS = sql`"sessions"`;

// The voices left out since the recap, or the notes, of the session in scope
// as sessions were written.
export function recapLeftOutSql(): SQL<number> {
  return leftOutSince(SESSIONS, recapNaming(SESSIONS));
}

export function ledgerLeftOutSql(): SQL<number> {
  return leftOutSince(SESSIONS, ledgerNaming(SESSIONS));
}

// Whether the voice in scope as "voice" was in the game in what the world took
// its session from: the notes or the recap it had when the world update was
// applied (recordWorldUpdate takes no older ones), which can have other names
// when a run that went back for new ones couldn't finish. False while the world
// doesn't have the session, or when it isn't known what names those had. The
// names it has now count too: session_namings has them only once they were
// saved since that table was added.
export function voiceInWorldSql(): SQL<boolean> {
  const had = sql`"writer"."status" = 'done' and "writer"."finished_at" <= "applied"."updated_at"`;
  return sql<boolean>`exists (
    select 1 from "world_updates" "applied"
    cross join lateral (
      select "naming", "names" from "session_namings"
      where "session_id" = "applied"."session_id"
      union all
      select md5(${voiceNames}::text), ${voiceNames}
      from "session_speakers" "voice" where "voice"."session_id" = "applied"."session_id"
    ) "then"
    cross join jsonb_array_elements("then"."names") "was"
    where "applied"."session_id" = "voice"."session_id" and "applied"."status" = 'done'
      and "was"->>0 = "voice"."label" and not ("was"->>3)::boolean
      and "then"."naming" in ((
        select coalesce("writer"."ledger_naming", "writer"."recap_naming")
        from "session_artifacts" "notes"
        join "processing_runs" "writer" on "writer"."id" = "notes"."generated_by_run_id"
        where "notes"."session_id" = "applied"."session_id"
          and "notes"."kind" = 'session_ledger' and ${had}
        order by "writer"."finished_at" desc limit 1
      ), (
        select "writer"."recap_naming" from "processing_runs" "writer"
        where "writer"."session_id" = "applied"."session_id" and ${had}
        order by "writer"."finished_at" desc limit 1
      ))
  )`;
}

// How many of those are left out now, for the session in scope as sessions.
export function worldLeftOutSql(): SQL<number> {
  return sql<number>`(
    select count(*)::int from "session_speakers" "voice"
    where "voice"."session_id" = "sessions"."id" and "voice"."ignored" and ${voiceInWorldSql()}
  )`;
}

// Whether a voice that is in the game, and was when the recap was written, has
// another name now.
export function recapRenamedSql(): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from "session_namings" "then"
    cross join jsonb_array_elements("then"."names") "was"
    join "session_speakers" "voice" on "voice"."session_id" = "then"."session_id"
      and "voice"."label" = "was"->>0
    where "then"."session_id" = "sessions"."id" and "then"."naming" = ${recapNaming(SESSIONS)}
      and not "voice"."ignored" and not ("was"->>3)::boolean
      and ("voice"."user_id", "voice"."guest_name") is distinct from ("was"->>1, "was"->>2)
  )`;
}

// Whether the recap or the notes of the session in scope as `alias` may hold
// what a voice left out since said. Nothing but the session's own page reads
// them then, until they are rewritten or the voice is brought back: not Ask
// Libby, the world, nor the next session's recap. Names from before
// session_namings count when a voice is left out now; the page then says only
// that the names are old (recapLeftOutSql counts nobody), since that is all
// that is known.
export function notesHoldLeftOutSql(alias = "sessions"): SQL<boolean> {
  const session = sql.identifier(alias);
  const scope = sql`${session}`;
  const holds = (naming: SQL) =>
    sql`(${leftOutSince(scope, naming)} > 0 or ${maybeLeftOutSince(scope, naming)})`;
  return sql<boolean>`(${holds(recapNaming(scope))} or ${holds(ledgerNaming(scope))})`;
}
