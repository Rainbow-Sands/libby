import { and, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { db } from "./client.ts";
import { aiBusyHoldingSql } from "./ai-busy.ts";
import { slowProvidersSql } from "./ai-slow.ts";
import {
  RUN_JOB_QUEUES,
  SPEAKER_DETECTION_QUEUES,
  liveRunJobSql,
  liveWorldJobSql,
} from "./jobs.ts";
import { AI_BUSY_WAIT_REASONS, AI_OUTAGE_WAIT_REASONS } from "./domain.ts";
import type {
  AiWaitReason,
  ProcessingRunKind,
  ProcessingRunStatus,
  SessionProblemKind,
  SessionStatus,
} from "./domain.ts";
import {
  aiBusyProviders,
  aiOutages,
  aiProviders,
  campaigns,
  handledSessionProblems,
  handledWorldHeads,
  handledWorldUpdates,
  processingRuns,
  sessionArtifacts,
  sessionSegments,
  sessions,
  users,
  worldUpdates,
} from "./schema.ts";
import { newestRunFailed } from "./run-failure.ts";
import { laterSessionApplied } from "./world-store.ts";

// A run that is transcribing or writing the recap but has not moved for this
// long has stopped: nothing it does takes more than a few minutes between
// writes (each clip transcribed, each step of the recap).
//
// Speaker detection is the exception: it writes nothing while it works, and
// one attempt may wait on the diarization server for hours (up to
// AI_DIARIZATION_TIMEOUT_SECONDS, 4 hours by default and 8 at most). So a
// detecting run counts as stuck only after the same quiet spell with no live
// speaker-detection job in pg-boss (liveRunJobSql): its worker died, or its
// job finished or gave up without moving the run on.
//
// A run held for the AI settings, an outage or a busy provider is the other
// exception: it carries on by itself, from a delayed job that wakes it (every
// few minutes, or after a Retry-After of at most an hour). So it is stuck only
// after the same quiet spell with no live job for it: its job was lost, and
// nothing will wake it. Its wait (waiting_for, waiting_since) is left as it
// is, so the worker's give-up clock (heldTooLong) keeps counting.
export const STUCK_PROCESSING_MS = 2 * 60 * 60 * 1000;
// A session still recording or closing this long after it started has lost
// its bot: /stop or an empty channel ends a recording well before this.
export const STUCK_RECORDING_MS = 12 * 60 * 60 * 1000;

// One problem on the admin failures page. A problem belongs to one processing
// run, so a retry that fails again is a new problem.
export interface SessionProblem {
  kind: SessionProblemKind;
  runId: string;
  runKind: ProcessingRunKind;
  sessionId: string;
  sessionTitle: string | null;
  // The session's place in its campaign, oldest first (the number the
  // campaign page shows), for untitled sessions.
  sessionNumber: number;
  sessionStatus: SessionStatus;
  sessionStartedAt: Date;
  campaignId: string;
  campaignName: string;
  // When it failed, when the gappy transcript was finished, or when a stuck
  // run last made progress.
  at: Date;
  // The step that failed or stalled: a run status, or the session's
  // recording/closing status. Null for failures from before it was kept.
  step: ProcessingRunStatus | "closing" | null;
  error: string | null;
  hasTranscript: boolean;
  // Clips whose audio was never saved: gaps no retry can fill.
  lostClips: number;
  // Saved clips without a transcript: a failed-clip retry can fill them.
  failedClips: number;
  // Clips transcribed: with lost audio and nothing to retry, a failed session
  // can still be finished from these, its lost clips left as gaps.
  transcribedClips: number;
  // Seconds of audio missing from the transcript, for clips whose end is known.
  missingSeconds: number;
  handledAt: Date | null;
  handledBy: string | null;
}

interface ProblemRow extends Record<string, unknown> {
  kind: SessionProblemKind;
  run_id: string;
  run_kind: ProcessingRunKind;
  session_id: string;
  session_title: string | null;
  session_number: number;
  session_status: SessionStatus;
  started_ms: number;
  campaign_id: string;
  campaign_name: string;
  at_ms: number;
  step: SessionProblem["step"];
  error: string | null;
  has_transcript: boolean;
  lost_clips: number;
  failed_clips: number;
  transcribed_clips: number;
  missing_seconds: number;
  handled_ms: number | null;
  handled_by: string | null;
}

function epochMs(column: unknown) {
  return sql`(extract(epoch from ${column}) * 1000)::float8`;
}

// Every problem, open or handled, newest first, in one query:
// - failed: the session is failed; its newest run is the one that failed.
// - partial: the session is done and its current transcript has gaps: a clip
//   whose audio was never saved, or one Whisper gave up on in the run that
//   wrote the transcript (the same gaps the session page reports).
// - stuck: the session's active run is past recording and neither it nor any
//   of its clips has changed for STUCK_PROCESSING_MS (a regeneration of a
//   finished session included; a room recording still finding its speakers,
//   or a run held for the AI settings or a provider, only when no job for it
//   is alive), or the session is still
//   recording or closing STUCK_RECORDING_MS after it started.
function problemsQuery(options: { openOnly: boolean }) {
  const s = sessions;
  const r = processingRuns;
  const seg = sessionSegments;
  const a = sessionArtifacts;
  return sql`
    with problems as materialized (
      select 'failed' as kind, ${s.id} as session_id, latest.id as run_id,
        coalesce(latest.finished_at, latest.updated_at) as at,
        latest.failed_step as step
      from ${s}
      cross join lateral (
        select ${r.id} as id, ${r.finishedAt} as finished_at, ${r.updatedAt} as updated_at,
          ${r.failedStep} as failed_step
        from ${r} where ${r.sessionId} = ${s.id}
        order by ${r.createdAt} desc limit 1
      ) latest
      where ${s.status} = 'failed'
      union all
      select 'partial', ${s.id}, ${a.generatedByRunId},
        coalesce((select ${r.finishedAt} from ${r} where ${r.id} = ${a.generatedByRunId}), ${a.createdAt}),
        null
      from ${s}
      join ${a} on ${a.sessionId} = ${s.id} and ${a.kind} = 'transcript' and ${a.isCurrent}
      where ${s.status} = 'done' and ${a.generatedByRunId} is not null
        and exists (
          select 1 from ${seg}
          where ${seg.sessionId} = ${s.id}
            and (${seg.audioStatus} = 'failed'
              or (${seg.audioStatus} = 'ready' and ${seg.transcriptionStatus} = 'failed'
                and ${seg.transcriptionRunId} = ${a.generatedByRunId}))
        )
      union all
      select 'stuck', ${s.id}, ${r.id}, activity.at, ${r.status}
      from ${s}
      join ${r} on ${r.id} = ${s.activeRunId}
      cross join lateral (
        select greatest(${r.updatedAt}, (
          select max(${seg.updatedAt}) from ${seg} where ${seg.transcriptionRunId} = ${r.id}
        )) as at
      ) activity
      -- A regeneration of a finished session leaves it done while its run
      -- works (laterRunSessionStatus), so done counts too. The join already
      -- needs an active run; saying so lets Postgres start from the few
      -- sessions that have one (sessions_active_run_idx) rather than read
      -- every session.
      where ${s.activeRunId} is not null
        and ${s.status} in ('detecting', 'transcribing', 'summarizing', 'done')
        and ${r.status} not in ('recording', 'done', 'failed')
        and activity.at < now() - make_interval(secs => ${STUCK_PROCESSING_MS / 1000})
        and not (case
          -- Speaker detection is quiet while it works: it is stuck only when
          -- no job is left alive to finish it, held or not.
          when ${r.status} = 'detecting'
            then ${liveRunJobSql(r.id, SPEAKER_DETECTION_QUEUES)}
          -- A run held for the AI settings, an AI service outage or a busy
          -- provider is on hold, not stuck, while a job is left to wake it.
          when ${r.waitingFor} is not null then ${liveRunJobSql(r.id, RUN_JOB_QUEUES)}
          else false
        end)
      union all
      select 'stuck', ${s.id}, ${s.activeRunId}, ${s.startedAt}, ${s.status}
      from ${s}
      where ${s.status} in ('recording', 'closing') and ${s.activeRunId} is not null
        and ${s.startedAt} < now() - make_interval(secs => ${STUCK_RECORDING_MS / 1000})
    )
    select p.kind, p.run_id, ${r.kind} as run_kind, p.session_id,
      ${s.title} as session_title, ${s.status} as session_status,
      (select count(*)::int from ${s} earlier
        where earlier.campaign_id = ${s.campaignId}
          and (earlier.started_at, earlier.id) <= (${s.startedAt}, ${s.id})) as session_number,
      ${epochMs(s.startedAt)} as started_ms,
      ${campaigns.id} as campaign_id, ${campaigns.name} as campaign_name,
      ${epochMs(sql`p.at`)} as at_ms, p.step, ${r.error} as error,
      exists (
        select 1 from ${a}
        where ${a.sessionId} = p.session_id and ${a.kind} = 'transcript' and ${a.isCurrent}
      ) as has_transcript,
      clips.lost_clips, clips.failed_clips, clips.transcribed_clips, clips.missing_seconds,
      ${epochMs(handledSessionProblems.handledAt)} as handled_ms,
      ${users.username} as handled_by
    from problems p
    join ${s} on ${s.id} = p.session_id
    join ${campaigns} on ${campaigns.id} = ${s.campaignId}
    join ${r} on ${r.id} = p.run_id
    cross join lateral (
      select
        (count(*) filter (where ${seg.audioStatus} = 'failed'))::int as lost_clips,
        (count(*) filter (where ${seg.audioStatus} = 'ready'
          and ${seg.transcriptionStatus} is distinct from 'completed'))::int as failed_clips,
        (count(*) filter (where ${seg.audioStatus} = 'ready'
          and ${seg.transcriptionStatus} = 'completed'))::int as transcribed_clips,
        coalesce(sum(extract(epoch from ${seg.endedAt}::timestamptz - ${seg.recordedAt}::timestamptz))
          filter (where ${seg.endedAt} is not null and (${seg.audioStatus} = 'failed'
            or (${seg.audioStatus} = 'ready' and ${seg.transcriptionStatus} = 'failed'))), 0)::float8
          as missing_seconds
      from ${seg} where ${seg.sessionId} = p.session_id
    ) clips
    left join ${handledSessionProblems}
      on ${handledSessionProblems.runId} = p.run_id and ${handledSessionProblems.kind} = p.kind
    left join ${users} on ${users.id} = ${handledSessionProblems.handledByUserId}
    ${options.openOnly ? sql`where ${handledSessionProblems.runId} is null` : sql``}
    order by p.at desc
  `;
}

// Runs one of the admin queries below with JIT compilation off. They join
// many tables and correlated subqueries, so on a large install their planned
// cost passes Postgres's JIT thresholds, and compiling them took seconds
// against milliseconds of execution. SET LOCAL needs a transaction and lasts
// only until it ends, so no other query on the connection is affected. The
// transaction costs its BEGIN and COMMIT round trips; the SET and the query
// are sent together (pipelined), so it costs no third.
export async function readWithoutJit<T extends Record<string, unknown>>(query: SQL): Promise<T[]> {
  return db.transaction(async (tx) => {
    const [, rows] = await Promise.all([
      tx.execute(sql`set local jit = off`),
      tx.execute<T>(query),
    ]);
    return [...rows] as T[];
  });
}

// The failures page's problems, as SQL: listSessionProblems runs it, and
// session-problems.plan.db.test.ts checks its plan.
export function sessionProblemsQuery(): SQL {
  return problemsQuery({ openOnly: false });
}

export async function listSessionProblems(): Promise<SessionProblem[]> {
  const rows = await readWithoutJit<ProblemRow>(sessionProblemsQuery());
  return rows.map((row) => ({
    kind: row.kind,
    runId: row.run_id,
    runKind: row.run_kind,
    sessionId: row.session_id,
    sessionTitle: row.session_title,
    sessionNumber: row.session_number,
    sessionStatus: row.session_status,
    sessionStartedAt: new Date(row.started_ms),
    campaignId: row.campaign_id,
    campaignName: row.campaign_name,
    at: new Date(row.at_ms),
    step: row.step,
    error: row.error,
    hasTranscript: row.has_transcript,
    lostClips: row.lost_clips,
    failedClips: row.failed_clips,
    transcribedClips: row.transcribed_clips,
    missingSeconds: row.missing_seconds,
    handledAt: row.handled_ms === null ? null : new Date(row.handled_ms),
    handledBy: row.handled_by,
  }));
}

// The badge in the header and on the admin pages: one for each thing the
// failures page lists under "Needs a look", each counted once.
// - Problems no admin has marked handled.
// - Sessions held for the AI settings (listAiSettingsWaits with cause
//   "settings"), once per session, and not when the session is already
//   listed as failed or stuck (a failed session can still have a held world
//   update).
// - Providers Libby can't reach (listAiOutages), once per provider however
//   much work is held behind it. The sessions held for an outage are listed
//   under that outage, so they add nothing of their own.
// - Providers busy with too many requests (ai_busy_providers past a single
//   strike, not stale and with held work left, aiBusyHoldingSql), likewise
//   once per provider; the sessions they hold are listed under them.
// - Providers too slow to answer (slowProvidersSql), likewise once per
//   provider and job; the sessions they hold are listed under them.
// - World updates that gave up (listFailedWorldUpdates) and no admin has
//   marked handled, once per session. A failed world update is a problem of
//   its own, apart from the session's runs.
// - World chains stuck with no job left to wake them
//   (listStuckWorldUpdates: a pending update, or a session the chain never
//   started), once per session; that session's world hold is not counted
//   again. Only a stop at a session from before ledgers can be marked
//   handled (it is fixed by rewriting old recaps, which a dormant campaign
//   may not want); the others are fixed by restarting them.
// Holds, outages and busy providers clear themselves, so they are never
// marked handled.
export async function countOpenSessionProblems(): Promise<number> {
  const [row] = await readWithoutJit<{ count: number }>(openSessionProblemsCountQuery());
  return row?.count ?? 0;
}

// countOpenSessionProblems as SQL, for it and for the test of its plan.
export function openSessionProblemsCountQuery(): SQL {
  const r = processingRuns;
  const w = worldUpdates;
  const s = sessions;
  // Held for a provider (down or busy) rather than for the settings: counted
  // once per provider below, not once per session.
  const providerReasons = sql.join(
    [...AI_OUTAGE_WAIT_REASONS, ...AI_BUSY_WAIT_REASONS].map((reason) => sql`${reason}`),
    sql`, `,
  );
  return sql`
    with all_problems as (${problemsQuery({ openOnly: false })}),
    stuck_world as (${stuckWorldUpdatesQuery()}),
    listed as (
      select session_id from all_problems where kind in ('failed', 'stuck')
      union
      select session_id from stuck_world
    ),
    held as (
      select ${s.id} as session_id from ${r} join ${s} on ${s.activeRunId} = ${r.id}
      where ${r.waitingFor} is not null and ${r.waitingFor} not in (${providerReasons})
      union
      select ${w.sessionId} from ${w}
      where ${w.waitingFor} is not null and ${w.waitingFor} not in (${providerReasons})
        and ${w.status} = 'pending'
    )
    select (
      (select count(*) from all_problems where handled_ms is null)
      + (select count(*) from held where session_id not in (select session_id from listed))
      + (select count(*) from stuck_world where handled_at is null)
      + (select count(*) from ${aiOutages}
          join ${aiProviders} on ${aiProviders.id} = ${aiOutages.providerId})
      + (select count(*) from ${aiBusyProviders}
          join ${aiProviders} on ${aiProviders.id} = ${aiBusyProviders.providerId}
          where ${aiBusyHoldingSql})
      + (select count(*) from (${slowProvidersSql(
        sql`select session_id from listed`,
      )}) slow_providers)
      + (select count(*) from ${w}
          where ${w.status} = 'failed' and not ${worldUpdateHandled})
    )::int as count
  `;
}

// A campaign's world chain that has stopped, with nothing left to wake it.
// While the chain is alive a world job for the campaign is always queued or
// running: a hold wakes it every few minutes, or after a Retry-After of at
// most an hour, a failed attempt queues the next within five minutes, and
// each step queues the next. So the chain is stuck after STUCK_PROCESSING_MS
// with no change and no live world job for its campaign (liveWorldJobSql, by
// the same rule as liveRunJobSql). It is listed by the session it stopped at,
// the one the chain would take next under the world's ordering rules (#113,
// nextWorldStep): the oldest finished session the world has not settled,
// newer than every session applied. Two cases:
//
// - "pending": that session's world update is pending, held or between
//   failed attempts, and has not changed for STUCK_PROCESSING_MS. Its wait
//   (waiting_for, waiting_since) and attempts are left as they are, so the
//   worker's give-up clock (heldTooLong) keeps counting.
// - "not-started" and "needs-recap": the session has no world update yet.
//   Its job was lost before the first attempt ("not-started"), or the chain
//   stopped there on purpose because the session is from before session
//   ledgers and needs its recap rewritten first, and nothing is rewriting it
//   ("needs-recap"). Stuck once neither the session's runs nor the campaign's
//   world updates have changed for STUCK_PROCESSING_MS.
//
// A chain that is waiting is not stuck: while any session of the campaign
// has a run in progress, that run starts the chain again when it ends, and a
// session not yet finished is not eligible at all.
export interface StuckWorldUpdate {
  sessionId: string;
  sessionTitle: string | null;
  sessionNumber: number;
  sessionStartedAt: Date;
  campaignId: string;
  campaignName: string;
  stage: StuckWorldStage;
  // When the chain last moved: the update's last hold, failed attempt or
  // restart, or, with no update yet, the session's or the campaign's world's
  // last change (worldHeadActivitySql).
  at: Date;
  waitingFor: AiWaitReason | null;
  error: string | null;
  attempts: number;
  // A "needs-recap" stop an admin marked handled (markWorldHeadHandled),
  // while the chain stays at that session. Other stages are never handled:
  // restarting them is the fix.
  handledAt: Date | null;
  handledBy: string | null;
}

export type StuckWorldStage = "pending" | "not-started" | "needs-recap";

// Whether the campaign's world chain is waiting on something other than the
// world update in the outer query (a world_updates row joined to its
// session): a run of the campaign in progress, or an earlier session the
// world can still apply (done, not settled, and newer than every session
// applied), which nextWorldStep takes first.
export const worldWaitingSql = sql`(
  exists (
    select 1 from ${sessions} active
    where active.campaign_id = ${worldUpdates.campaignId} and active.active_run_id is not null
  )
  or exists (
    select 1 from ${sessions} earlier
    where earlier.campaign_id = ${worldUpdates.campaignId}
      and earlier.status = 'done'
      and earlier.started_at < ${sessions.startedAt}
      and not exists (
        select 1 from ${worldUpdates} settled
        where settled.session_id = earlier.id and settled.status <> 'pending'
      )
      and not exists (
        select 1 from ${worldUpdates} applied
        join ${sessions} applied_session on applied_session.id = applied.session_id
        where applied.campaign_id = ${worldUpdates.campaignId} and applied.status = 'done'
          and applied_session.started_at >= earlier.started_at
      )
  )
)`;

// The session the campaign's world chain takes next (nextWorldStep's
// candidate, eligibleForWorld): the oldest finished session with no settled
// world update, newer than every session applied. Null when there is none.
export function worldHeadSql(campaignId: SQLWrapper): SQL {
  return sql`(${worldHeadQuery(campaignId)})`;
}

function worldHeadQuery(campaignId: SQLWrapper): SQL {
  return sql`
    select head.id from ${sessions} head
    where head.campaign_id = ${campaignId}
      and head.status = 'done'
      and not exists (
        select 1 from ${worldUpdates} settled
        where settled.session_id = head.id and settled.status <> 'pending'
      )
      and head.started_at > coalesce((
        select max(applied_session.started_at)
        from ${worldUpdates} applied
        join ${sessions} applied_session on applied_session.id = applied.session_id
        where applied.campaign_id = ${campaignId} and applied.status = 'done'
      ), '-infinity'::timestamp)
    order by head.started_at, head.id
    limit 1
  `;
}

// When the world chain stopping at a session with no world update last
// moved: the newest change to the session's runs (it finished, or a
// regeneration ended) or to the campaign's world updates (the step before
// it), whichever is later.
export function worldHeadActivitySql(sessionId: SQLWrapper, campaignId: SQLWrapper): SQL {
  return sql`coalesce(greatest(
    (select max(coalesce(head_run.finished_at, head_run.updated_at))
      from ${processingRuns} head_run where head_run.session_id = ${sessionId}),
    (select max(chain.updated_at) from ${worldUpdates} chain
      where chain.campaign_id = ${campaignId})
  ), (select started.started_at from ${sessions} started where started.id = ${sessionId}))`;
}

// Whether the session in the outer query (sessions) stops the world chain
// until its recap is rewritten: candidateStep's "needs-recap" (no current
// ledger, a current transcript, no sectioned recap, and no failed
// regeneration).
export const worldNeedsRecapSql = sql<boolean>`(
  not exists (
    select 1 from ${sessionArtifacts} ledger
    where ledger.session_id = ${sessions}.id and ledger.is_current and ledger.kind = 'session_ledger'
  )
  and exists (
    select 1 from ${sessionArtifacts} transcript
    where transcript.session_id = ${sessions}.id and transcript.is_current
      and transcript.kind = 'transcript'
  )
  and ${sessions}.recap_sections is null
  and not ${newestRunFailed()}
)`;

const stuckSince = sql`(now() at time zone 'UTC') - make_interval(secs => ${STUCK_PROCESSING_MS / 1000})`;

function stuckWorldUpdatesQuery() {
  const w = worldUpdates;
  const s = sessions;
  // The live-job check runs once, over both kinds, so the job table is read
  // once per query. The candidates are materialized so Postgres can't push
  // the check into each branch of the union, where it built the job set
  // once per branch.
  return sql`
    with candidates as materialized (
      select ${w.sessionId} as session_id, ${w.campaignId} as campaign_id, ${w.updatedAt} as at,
        'pending' as stage
      from ${w}
      join ${s} on ${s.id} = ${w.sessionId}
      where ${w.status} = 'pending'
        and ${s.status} = 'done'
        and ${w.updatedAt} < ${stuckSince}
        and not ${worldWaitingSql}
        and not ${laterSessionApplied}
      union all
      -- Only campaigns with a finished session that has no world update at
      -- all can stop at one, so the head is looked up for those alone (one
      -- anti-join), not for every campaign.
      select ${s.id}, ${s.campaignId}, head.at,
        case when ${worldNeedsRecapSql} then 'needs-recap' else 'not-started' end
      from (
        select distinct unstarted.campaign_id from ${s} unstarted
        where unstarted.status = 'done'
          and not exists (select 1 from ${w} started where started.session_id = unstarted.id)
      ) campaign
      cross join lateral (${worldHeadQuery(sql`campaign.campaign_id`)}) head_session
      join ${s} on ${s.id} = head_session.id
      cross join lateral (select ${worldHeadActivitySql(s.id, sql`campaign.campaign_id`)} as at) head
      where not exists (select 1 from ${w} where ${w.sessionId} = ${s.id})
        and not exists (
          select 1 from ${s} active
          where active.campaign_id = campaign.campaign_id and active.active_run_id is not null
        )
        and head.at < ${stuckSince}
    )
    select candidates.*, ${handledWorldHeads.handledAt} as handled_at,
      ${handledWorldHeads.handledByUserId} as handled_by_user_id
    from candidates
    -- An admin may mark a stop at a session from before ledgers handled, as
    -- long as the chain stays at that session.
    left join ${handledWorldHeads}
      on candidates.stage = 'needs-recap'
        and ${handledWorldHeads.campaignId} = candidates.campaign_id
        and ${handledWorldHeads.sessionId} = candidates.session_id
    where not ${liveWorldJobSql(sql`candidates.campaign_id`)}
  `;
}

// listStuckWorldUpdates as SQL, for it and for the test of its plan.
export function stuckWorldUpdatesListQuery(): SQL {
  const w = worldUpdates;
  const s = sessions;
  return sql`
    select stuck.session_id, ${s.title} as session_title,
      (select count(*)::int from ${s} earlier
        where earlier.campaign_id = ${s.campaignId}
          and (earlier.started_at, earlier.id) <= (${s.startedAt}, ${s.id})) as session_number,
      ${epochMs(s.startedAt)} as started_ms,
      ${campaigns.id} as campaign_id, ${campaigns.name} as campaign_name,
      stuck.stage, ${epochMs(sql`stuck.at`)} as at_ms,
      ${w.waitingFor} as waiting_for, ${w.error} as error, coalesce(${w.attempts}, 0) as attempts,
      ${epochMs(sql`stuck.handled_at`)} as handled_ms, ${users.username} as handled_by
    from (${stuckWorldUpdatesQuery()}) stuck
    left join ${w} on ${w.sessionId} = stuck.session_id
    left join ${users} on ${users.id} = stuck.handled_by_user_id
    join ${s} on ${s.id} = stuck.session_id
    join ${campaigns} on ${campaigns.id} = stuck.campaign_id
    order by stuck.at desc
  `;
}

export async function listStuckWorldUpdates(): Promise<StuckWorldUpdate[]> {
  const rows = await readWithoutJit<{
    session_id: string;
    session_title: string | null;
    session_number: number;
    started_ms: number;
    campaign_id: string;
    campaign_name: string;
    stage: StuckWorldStage;
    at_ms: number;
    waiting_for: AiWaitReason | null;
    error: string | null;
    attempts: number;
    handled_ms: number | null;
    handled_by: string | null;
  }>(stuckWorldUpdatesListQuery());
  return rows.map((row) => ({
    sessionId: row.session_id,
    sessionTitle: row.session_title,
    sessionNumber: row.session_number,
    sessionStartedAt: new Date(row.started_ms),
    campaignId: row.campaign_id,
    campaignName: row.campaign_name,
    stage: row.stage,
    at: new Date(row.at_ms),
    waitingFor: row.waiting_for,
    error: row.error,
    attempts: row.attempts,
    handledAt: row.handled_ms === null ? null : new Date(row.handled_ms),
    handledBy: row.handled_by,
  }));
}

// Marks a campaign's world chain, stopped at this session from before
// ledgers ("needs-recap"), handled while it stays there. Marking it again at
// the same session keeps the first admin and time; once the chain stops at
// another session, the entry is open again.
export async function markWorldHeadHandled(sessionId: string, userId: string): Promise<void> {
  await db.execute(sql`
    insert into ${handledWorldHeads} (campaign_id, session_id, handled_by_user_id)
    select ${sessions.campaignId}, ${sessions.id}, ${userId}
    from ${sessions} where ${sessions.id} = ${sessionId}
    on conflict (campaign_id) do update set
      session_id = excluded.session_id,
      handled_by_user_id = excluded.handled_by_user_id,
      handled_at = now()
    where ${handledWorldHeads}.session_id <> excluded.session_id
  `);
}

export async function reopenWorldHead(sessionId: string): Promise<void> {
  await db.delete(handledWorldHeads).where(eq(handledWorldHeads.sessionId, sessionId));
}

// Whether the world update in the outer query has been marked handled since
// it last failed (see handledWorldUpdates).
const worldUpdateHandled = sql`exists (
  select 1 from ${handledWorldUpdates}
  where ${handledWorldUpdates.sessionId} = ${worldUpdates.sessionId}
    and ${handledWorldUpdates.failedAt} = ${worldUpdates.updatedAt}
)`;

export interface HandledWorldUpdate {
  sessionId: string;
  handledAt: Date;
  handledBy: string | null;
}

// The failed world updates an admin has marked handled since they last
// failed, to set beside listFailedWorldUpdates.
export async function listHandledWorldUpdates(): Promise<HandledWorldUpdate[]> {
  return db
    .select({
      sessionId: handledWorldUpdates.sessionId,
      handledAt: handledWorldUpdates.handledAt,
      handledBy: users.username,
    })
    .from(handledWorldUpdates)
    .innerJoin(
      worldUpdates,
      and(
        eq(worldUpdates.sessionId, handledWorldUpdates.sessionId),
        eq(worldUpdates.updatedAt, handledWorldUpdates.failedAt),
      ),
    )
    .leftJoin(users, eq(users.id, handledWorldUpdates.handledByUserId))
    .where(eq(worldUpdates.status, "failed"));
}

// Marks a session's failed world update handled, as of the failure that
// stands now; nothing when it isn't failed. Marking the same failure twice
// keeps the first admin and time.
export async function markWorldUpdateHandled(sessionId: string, userId: string): Promise<void> {
  await db.execute(sql`
    insert into ${handledWorldUpdates} (session_id, failed_at, handled_by_user_id)
    select ${worldUpdates.sessionId}, ${worldUpdates.updatedAt}, ${userId}
    from ${worldUpdates}
    where ${worldUpdates.sessionId} = ${sessionId} and ${worldUpdates.status} = 'failed'
    on conflict (session_id) do update set
      failed_at = excluded.failed_at,
      handled_by_user_id = excluded.handled_by_user_id,
      handled_at = now()
    where ${handledWorldUpdates}.failed_at <> excluded.failed_at
  `);
}

export async function reopenWorldUpdate(sessionId: string): Promise<void> {
  await db.delete(handledWorldUpdates).where(eq(handledWorldUpdates.sessionId, sessionId));
}

// Marking a problem handled twice keeps the first admin and time.
export async function markSessionProblemHandled(
  runId: string,
  kind: SessionProblemKind,
  userId: string,
): Promise<void> {
  await db
    .insert(handledSessionProblems)
    .values({ runId, kind, handledByUserId: userId })
    .onConflictDoNothing();
}

export async function reopenSessionProblem(runId: string, kind: SessionProblemKind): Promise<void> {
  await db
    .delete(handledSessionProblems)
    .where(and(eq(handledSessionProblems.runId, runId), eq(handledSessionProblems.kind, kind)));
}
