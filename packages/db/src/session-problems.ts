import { and, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { withoutParams } from "./stored-error.ts";
import { db } from "./client.ts";
import { aiBusyHoldingSql } from "./ai-busy.ts";
import { audioKept, audioKeptFromSql, retryNeedsAudioSql, type AudioKept } from "./audio-limit.ts";
import { holdsUpWorldSql, worldParkedSql } from "./billing-wait-sql.ts";
import { slowProvidersSql } from "./ai-slow.ts";
import { liveWorldJobSql } from "./jobs.ts";
import { stoppedWorkQuery } from "./stopped-work.ts";
import { AI_BUSY_WAIT_REASONS, AI_OUTAGE_WAIT_REASONS, STORAGE_WAIT_REASON } from "./domain.ts";
import type {
  HoldReason,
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
  sessionSpeakers,
  sessions,
  stoppedCampaignWork,
  recorderProblems,
  storageOutages,
  unusedClips,
  users,
  worldUpdates,
} from "./schema.ts";
import { EMPTY_CLIP_MESSAGE, LATE_CLIP_MESSAGE, lostClipSql } from "./recording.ts";
import { lateClipStartSql, type LateClipStart } from "./transcription.ts";
import { newestRunFailed } from "./run-failure.ts";
import { transcriptSilentSql, withoutLinesSql } from "./silent-transcript.ts";
import {
  namesBehindSql,
  notesHoldLeftOutSql,
  notesLostSql,
  recapLeftOutSql,
} from "./speaker-naming.ts";
import { heldForOutageSql, shownStorageOutageSql } from "./storage-outages.ts";
import { openUndeletedClipsSql } from "./undeleted-clips.ts";
import { laterSessionApplied, worldUpdateRetry } from "./world-chain-sql.ts";
import {
  STUCK_PROCESSING_MS,
  STUCK_RECORDING_MS,
  quietActiveRunSql,
  readWithoutJit,
  recordingActivitySql,
  recordingStallMs,
  stallSql,
  stalledRecordingSql,
  runActivitySql,
  runJobAliveSql,
  trackWaitMovedAtSql,
} from "./stuck-run-check.ts";
import {
  audioBucketSql,
  clipAudioNotFoundSql,
  clipFailuresSql,
  unpublishedTextSql,
  gapWithTextSql,
  hasPublishedGapSql,
  publishedGapSql,
  type ClipFailures,
} from "./transcription.ts";
import {
  breakingTrackSql,
  goneTrackSql,
  unreadRecordingSql,
  unsplitTrackSql,
} from "./unsplit-tracks.ts";

// When a run counts as stuck (STUCK_PROCESSING_MS, and the exceptions for
// speaker detection and held runs) lives in stuck-run-check.ts, shared with
// the pages players and DMs see.
export { STUCK_PROCESSING_MS, STUCK_RECORDING_MS, readWithoutJit, recordingStallMs };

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
  hasRecap: boolean;
  // Clips whose audio isn't saved: no retry can fill them until the recorder,
  // which keeps trying those it still has, has saved them. Tracks that couldn't
  // be read count too.
  lostClips: number;
  // Players' tracks never cut into clips, also gone ones: a retry looks for them
  // and cuts them.
  unsplitTracks: number;
  // Those of the lost clips the recorder is sure not to have.
  goneClips: number;
  // Those of them whose file held nothing: the others may still turn up.
  emptyClips: number;
  // Those of them that are uploaded recordings Libby couldn't read, and the
  // clips and recordings whose audio she has or had (FailedSessionClips).
  unreadRecordings: number;
  readAudio: number;
  // Saved clips without a transcript: a failed-clip retry can fill them.
  failedClips: number;
  // How long the audio a retry would transcribe is kept, of a failed session or
  // one with gaps.
  audioKept: AudioKept | null;
  // The bucket that didn't have the audio of clipFailures.notFoundClips.
  audioBucket: string | null;
  // Those of them saved too late for anything to have tried to transcribe them.
  lateClips: number;
  // For a failed session: whether Libby transcribes those by herself.
  lateClipStart: LateClipStart;
  // Transcribed clips in which nobody spoke.
  silentClips: number;
  // Transcribed clips in which someone did: with lost audio and nothing to
  // retry, a failed session can still be finished from these, its lost clips
  // left as gaps.
  transcribedClips: number;
  // A recording of the whole table without a single clip: its voices were never
  // found, or there are none. Running it again starts from the recording.
  withoutVoices: boolean;
  // For a stuck run with nothing left to transcribe: the clips it waits for
  // because their audio isn't saved yet, which only the recorder can change.
  waitingClips: number;
  // The gaps in the published transcript, as the session page counts them
  // (publishedGapSql), and their seconds, for clips whose end is known.
  // Those transcribed since, by a run that failed, are not among the failed, nor
  // unread recordings among the lost.
  gaps: {
    lost: number;
    unread: number;
    breaking: number;
    failed: number;
    transcribed: number;
    seconds: number;
  };
  // The session has a run under way, so no other can be started: it is "working",
  // or "waiting" while it is held or stuck, which has an entry of its own.
  running: "working" | "waiting" | null;
  // Its goneTracks are gaps too, which those counts leave out.
  clipFailures: ClipFailures;
  // Some clip has text that no published transcript has yet: another run
  // publishes it, whatever else it finds.
  unpublishedText: boolean;
  // For a "names" problem, how many voices are known to have been left out
  // since the recap was written, whether its notes were lost (notesLostSql) and
  // its recap holds nothing a left out voice said, and whether the session is kept out of the
  // world for either (notesHoldLeftOutSql) and can still join once rewritten.
  leftOut: number;
  notesLost: boolean;
  worldOpen: boolean;
  // For a "names" problem, whether there is no recap: the last finished run had
  // no lines, and the one for the names that give it lines failed.
  noRecap: boolean;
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
  has_recap: boolean;
  lost_clips: number;
  unsplit_tracks: number;
  gone_clips: number;
  empty_clips: number;
  unread_recordings: number;
  read_audio: number;
  silent_clips: number;
  failed_clips: number;
  late_clips: number;
  late_clip_start: LateClipStart;
  transcribed_clips: number;
  audio_from_ms: number | null;
  audio_bucket: string | null;
  without_voices: boolean;
  waiting_clips: number;
  gaps_lost: number;
  gaps_unread: number;
  gaps_breaking: number;
  gaps_failed: number;
  gaps_transcribed: number;
  running: SessionProblem["running"];
  gaps_seconds: number;
  clip_failures: ClipFailures;
  unpublished_text: boolean;
  left_out: number;
  notes_lost: boolean;
  world_open: boolean;
  no_recap: boolean;
  handled_ms: number | null;
  handled_by: string | null;
}

function epochMs(column: unknown) {
  return sql`(extract(epoch from ${column}) * 1000)::float8`;
}

// Every problem, open or handled, newest first, in one query:
// - failed: the session is failed; its newest run is the one that failed.
// - partial: the session is done and its current transcript has gaps: a clip
//   whose audio was never saved, or whose words are not in that transcript
//   (publishedGapSql, as the session page reports), whatever failed since.
// - stuck: the session's active run is past recording and neither it nor any
//   of its clips has changed for STUCK_PROCESSING_MS (a regeneration of a
//   finished session included; a room recording still finding its speakers,
//   or a run held for the AI settings or a provider, only when no job for it
//   is alive; one whose tracks wait to be cut, only when that queue stands still), the session is still closing STUCK_RECORDING_MS after it
//   started, or it is recording and nothing has shown it alive (no clip
//   registered and no bot heartbeat) for recordingStallMs()
//   (stalledRecordingSql); `at` is then the last sign of life.
// - names: the session is done, no run is going, and its recap or transcript
//   doesn't have the names Who's who has now (namesBehindSql). A changed name
//   starts a rewrite and a run picks up later changes itself, so this is one
//   that failed for good, or one that published the recap it had because it
//   couldn't write it again; its newest run says why. Also when the names are
//   right but the notes are gone (notesLostSql): everyone was left out, that
//   rewrite failed, and so did the one after a voice came back. A session without lines
//   isn't listed when no clip of it was transcribed: no name can give it a
//   recap, its missing clips are listed as gaps, and its old notes are put away
//   whatever becomes of the run (putAwayNotesWithoutLines). "Mark handled" is per run, so a retry that fails again is a new problem.
//
// Some trouble comes back under the same run. A mark then no longer counts:
// - stuck: the run moved after the mark (`at` is its last sign of life), so
//   this is another stall than the one the admin saw. So it is when the queue
//   its tracks wait in moved after the mark (trackWaitMovedAtSql);
// - partial: a gap came in, was saved, or was tried again in vain after the mark.
//   All of them belong to the run that made the transcript.
//
// The details read every clip of each session listed. `brief` leaves them out, for
// the badge, which needs only what is listed and handled.
function problemsQuery(options: { openOnly: boolean; brief?: boolean }) {
  const s = sessions;
  const r = processingRuns;
  const seg = sessionSegments;
  const a = sessionArtifacts;
  const handledMs = sql`${epochMs(handledSessionProblems.handledAt)} as handled_ms`;
  const details = sql`p.kind, p.run_id, ${r.kind} as run_kind, p.session_id,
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
      (${s.recap} is not null or ${s.recapSections} is not null) as has_recap,
      clips.lost_clips, clips.unsplit_tracks, clips.gone_clips, clips.empty_clips, clips.unread_recordings,
      clips.read_audio, clips.silent_clips, clips.failed_clips, clips.late_clips,
      case when p.kind = 'failed' then ${lateClipStartSql()} else 'never' end as late_clip_start,
      clips.transcribed_clips, ${s.source} = 'room' and clips.total = 0 as without_voices,
      case when p.kind = 'stuck' and p.step = 'transcribing' and ${s.source} <> 'tracks'
          and ${r.billingWaitingSince} is null and clips.untranscribed = 0
        then clips.recording else 0 end as waiting_clips,
      clips.audio_bucket,
      case when p.kind in ('failed', 'partial') then ${epochMs(audioKeptFromSql(retryNeedsAudioSql()))} end as audio_from_ms,
      clips.gaps_lost, clips.gaps_unread, clips.gaps_breaking, clips.gaps_failed,
      clips.gaps_transcribed, clips.gaps_seconds,
      case when ${s.activeRunId} is null then null
        when exists (select 1 from problems stopped
          where stopped.session_id = p.session_id and stopped.kind = 'stuck')
          or exists (select 1 from ${processingRuns} active where active.id = ${s.activeRunId}
            and (active.waiting_for is not null or active.billing_waiting_since is not null))
          then 'waiting'
        else 'working' end as running,
      clips.clip_failures, clips.unpublished_text,
      case when p.kind = 'names' then ${recapLeftOutSql()} else 0 end as left_out,
      names.notes_lost, names.no_recap,
      -- With every voice left out a rewritten session has nothing for the world.
      p.kind = 'names' and (names.notes_lost or ${notesHoldLeftOutSql()}
          or (names.no_recap and not exists (
            select 1 from ${a} where ${a.sessionId} = ${s.id} and ${a.isCurrent}
              and ${a.kind} = 'session_ledger'
          )))
        and not ${laterSessionApplied} and not exists (
        select 1 from ${worldUpdates}
        where ${worldUpdates.sessionId} = ${s.id} and ${worldUpdates.status} = 'done'
      ) and exists (
        select 1 from ${sessionSpeakers}
        where ${sessionSpeakers.sessionId} = ${s.id} and not ${sessionSpeakers.ignored}
      ) as world_open,
      ${handledMs},
      ${users.username} as handled_by`;
  const detailJoins = sql`cross join lateral (
      select count(*)::int as total,
        (count(*) filter (where ${seg.audioStatus} = 'recording'
          and ${seg.transcriptionRunId} = p.run_id))::int as recording,
        (count(*) filter (where ${seg.audioStatus} = 'ready' and not coalesce(
          ${seg.transcriptionRunId} = p.run_id
            and ${seg.transcriptionStatus} in ('completed', 'failed'), false)))::int as untranscribed,
        (count(*) filter (where ${seg.audioStatus} = 'failed' and not unsplit.counts))::int
          as lost_clips,
        (count(*) filter (where unsplit.counts))::int as unsplit_tracks,
        (count(*) filter (where ${seg.audioStatus} = 'failed'
          and ${lostClipSql()}))::int as gone_clips,
        (count(*) filter (where ${seg.audioStatus} = 'failed'
          and ${seg.error} = ${EMPTY_CLIP_MESSAGE}))::int as empty_clips,
        (count(*) filter (where ${unreadRecordingSql()}))::int as unread_recordings,
        (count(*) filter (where ${seg.audioStatus} in ('ready', 'discarded')))::int as read_audio,
        (count(*) filter (where ${seg.audioStatus} = 'ready'
          and ${seg.transcriptionStatus} is distinct from 'completed'))::int as failed_clips,
        (count(*) filter (where ${seg.audioStatus} = 'ready'
          and ${seg.transcriptionStatus} is distinct from 'completed'
          and ${seg.error} = ${LATE_CLIP_MESSAGE}))::int as late_clips,
        (count(*) filter (where ${seg.audioStatus} = 'ready'
          and ${seg.transcriptionStatus} = 'completed'
          and ${seg.transcript} is null))::int as silent_clips,
        (count(*) filter (where ${seg.audioStatus} = 'ready'
          and ${seg.transcriptionStatus} = 'completed'
          and ${seg.transcript} is not null))::int as transcribed_clips,
        (array_agg(${audioBucketSql()} order by ${seg.updatedAt} desc)
          filter (where ${seg.audioStatus} = 'ready'
            and ${seg.transcriptionStatus} is distinct from 'completed'
            and ${clipAudioNotFoundSql()}))[1] as audio_bucket,
        (count(*) filter (where gap.counts and ${seg.audioStatus} = 'failed'
          and not ${unreadRecordingSql()} and not gone.is_gone
          and not ${breakingTrackSql()}))::int as gaps_lost,
        (count(*) filter (where gap.counts and ${unreadRecordingSql()}))::int as gaps_unread,
        (count(*) filter (where gap.counts and ${breakingTrackSql()}))::int as gaps_breaking,
        (count(*) filter (where gap.counts and ${seg.audioStatus} <> 'failed'
          and not ${gapWithTextSql()}))::int as gaps_failed,
        (count(*) filter (where gap.counts and ${gapWithTextSql()}))::int as gaps_transcribed,
        coalesce(sum(extract(epoch from ${seg.endedAt}::timestamptz - ${seg.recordedAt}::timestamptz))
          filter (where gap.counts), 0)::float8 as gaps_seconds,
        coalesce(bool_or(${unpublishedTextSql()}), false) as unpublished_text,
        ${clipFailuresSql()} as clip_failures
      from ${seg}
      left join ${a} on ${a.sessionId} = ${seg.sessionId} and ${a.kind} = 'transcript' and ${a.isCurrent}
      cross join lateral (select ${publishedGapSql()} as counts) gap
      cross join lateral (select ${unsplitTrackSql()} as counts) unsplit
      cross join lateral (select ${goneTrackSql()} as is_gone) gone
      where ${seg.sessionId} = p.session_id
    ) clips
    cross join lateral (
      select p.kind = 'names' and ${notesLostSql()} and not ${notesHoldLeftOutSql()} as notes_lost,
        p.kind = 'names' and ${s.recap} is null as no_recap
    ) names`;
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
        and ${hasPublishedGapSql()}
      union all
      select 'stuck', ${s.id}, ${r.id}, activity.at, ${r.status}
      from ${s}
      join ${r} on ${r.id} = ${s.activeRunId}
      cross join lateral (
        select ${runActivitySql()} as at
      ) activity
      -- The join already needs an active run; saying so lets Postgres start
      -- from the few sessions that have one (sessions_active_run_idx) rather
      -- than read every session.
      where ${s.activeRunId} is not null
        and ${quietActiveRunSql(sql`activity.at`)}
        and not ${runJobAliveSql()}
      union all
      select 'stuck', ${s.id}, ${s.activeRunId}, ${recordingActivitySql()}, ${s.status}
      from ${s}
      where ${s.status} = 'recording' and ${s.activeRunId} is not null
        and ${stalledRecordingSql()}
      union all
      select 'stuck', ${s.id}, ${s.activeRunId}, ${s.startedAt}, ${s.status}
      from ${s}
      where ${s.status} = 'closing' and ${s.activeRunId} is not null
        and ${s.startedAt} < now() - make_interval(secs => ${STUCK_RECORDING_MS / 1000})
      union all
      select 'names', ${s.id}, latest.id, latest.at, latest.failed_step
      from ${s}
      cross join lateral (
        select ${r.id} as id, coalesce(${r.finishedAt}, ${r.updatedAt}) as at,
          ${r.failedStep} as failed_step
        from ${r} where ${r.sessionId} = ${s.id}
        order by ${r.createdAt} desc limit 1
      ) latest
      where ${s.source} = 'room' and ${s.status} = 'done' and ${s.activeRunId} is null
        and (${namesBehindSql()} or ${notesLostSql()})
        and not ${withoutLinesSql()}
    )
    select ${options.brief ? sql`p.kind, p.session_id, ${handledMs}` : details}
    from problems p
    join ${s} on ${s.id} = p.session_id
    join ${campaigns} on ${campaigns.id} = ${s.campaignId}
    join ${r} on ${r.id} = p.run_id
    ${options.brief ? sql`` : detailJoins}
    left join ${handledSessionProblems}
      on ${handledSessionProblems.runId} = p.run_id and ${handledSessionProblems.kind} = p.kind
        and case p.kind
          when 'stuck' then ${handledSessionProblems.handledAt} >= greatest(p.at, ${trackWaitMovedAtSql()})
          when 'partial' then not ${gapsChangedSinceMarkSql(sql`p.session_id`)}
          else true
        end
    left join ${users} on ${users.id} = ${handledSessionProblems.handledByUserId}
    ${options.openOnly ? sql`where ${handledSessionProblems.runId} is null` : sql``}
    order by p.at desc
  `;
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
    error: withoutParams(row.error),
    hasTranscript: row.has_transcript,
    hasRecap: row.has_recap,
    lostClips: row.lost_clips,
    unsplitTracks: row.unsplit_tracks,
    goneClips: row.gone_clips,
    emptyClips: row.empty_clips,
    unreadRecordings: row.unread_recordings,
    readAudio: row.read_audio,
    silentClips: row.silent_clips,
    failedClips: row.failed_clips,
    lateClips: row.late_clips,
    lateClipStart: row.late_clip_start,
    transcribedClips: row.transcribed_clips,
    audioKept: audioKept(row.audio_from_ms === null ? null : new Date(row.audio_from_ms)),
    audioBucket: row.audio_bucket,
    withoutVoices: row.without_voices,
    waitingClips: row.waiting_clips,
    gaps: {
      lost: row.gaps_lost,
      unread: row.gaps_unread,
      breaking: row.gaps_breaking,
      failed: row.gaps_failed,
      transcribed: row.gaps_transcribed,
      seconds: row.gaps_seconds,
    },
    running: row.running,
    clipFailures: row.clip_failures,
    unpublishedText: row.unpublished_text,
    leftOut: row.left_out,
    notesLost: row.notes_lost,
    worldOpen: row.world_open,
    noRecap: row.no_recap,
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
// - The object storage while Libby can't reach it (listStorageOutages), once,
//   whichever buckets it is; the sessions it holds are listed under it. A
//   session held for one object the storage doesn't give, while it answers
//   otherwise, counts like one held for the AI settings.
// - World updates that gave up (listFailedWorldUpdates) and no admin has
//   marked handled, once per session. A failed world update is a problem of
//   its own, apart from the session's runs.
// - World chains stuck with no job left to wake them
//   (listStuckWorldUpdates: a pending update, or a session the chain never
//   started), once per session; that session's world hold is not counted
//   again. Only a stop at a session from before ledgers can be marked
//   handled (it is fixed by rewriting old recaps, which a dormant campaign
//   may not want); the others are fixed by restarting them.
// - Sessions with clips the bot couldn't use (listUnusedClips) that no admin
//   has marked handled, once per session, apart from any problem above.
// - Recap links and recap rewrites of a campaign whose job gave up
//   (listStoppedWork), once each.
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
    with all_problems as (${problemsQuery({ openOnly: false, brief: true })}),
    stuck_world as (${stuckWorldUpdatesQuery()}),
    listed as (
      select session_id from all_problems where kind in ('failed', 'stuck')
      union
      select session_id from stuck_world
    ),
    storage_away as (select 1 from ${storageOutages} where ${shownStorageOutageSql} limit 1),
    held as (
      select ${s.id} as session_id from ${r} join ${s} on ${s.activeRunId} = ${r.id}
      where ${r.waitingFor} is not null and ${r.waitingFor} not in (${providerReasons})
        and not (${r.waitingFor} = ${STORAGE_WAIT_REASON} and ${heldForOutageSql(r.updatedAt, r.waitingReasonSince)})
      union
      select ${w.sessionId} from ${w}
      where ${w.waitingFor} is not null and ${w.waitingFor} not in (${providerReasons})
        and ${w.status} = 'pending'
        and not (${w.waitingFor} = ${STORAGE_WAIT_REASON} and ${heldForOutageSql(w.updatedAt, w.waitingReasonSince)})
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
          join ${s} on ${s.id} = ${w.sessionId}
          where ${w.status} = 'failed' and not ${worldUpdateHandled}
            and ${worldUpdateRetry} <> 'notes-withheld')
      + (select count(*) from ${unusedClips} where ${unusedClips.clips} > 0 and ${unusedClips.handledAt} is null)
      + (select count(*) from (${openUndeletedClipsSql()}) undeleted)
      + (select count(*) from storage_away)
      + (select count(*) from ${recorderProblems})
      + (select count(*) from (${stoppedWorkQuery()}) stopped_work)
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
  waitingFor: HoldReason | null;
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
// session): a run of the campaign in progress (holdsUpWorldSql), or an earlier session the
// world can still apply (done, not settled, and newer than every session
// applied), which nextWorldStep takes first.
export const worldWaitingSql = sql`(
  exists (
    select 1 from ${sessions} active
    where active.campaign_id = ${worldUpdates.campaignId}
      and ${holdsUpWorldSql(sql`${sessions.startedAt}`)}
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
// ledger, a current transcript with lines, no sectioned recap, and no failed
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
  and not ${transcriptSilentSql()}
  and ${sessions}.recap_sections is null
  and not ${newestRunFailed()}
)`;

const stuckSince = sql`(now() at time zone 'UTC') - make_interval(secs => ${STUCK_PROCESSING_MS / 1000})`;

// Whether the world update in scope as world_updates, with its session in
// scope as sessions, is a "pending" stop of its campaign's chain: pending
// (held or between attempts) with no change for STUCK_PROCESSING_MS, its
// session done, no later session applied, and the chain not waiting
// elsewhere (worldWaitingSql) or for the DM's billing (worldParkedSql). Such an update is stuck unless a world job is
// live for its campaign (liveWorldJobSql). Reads no job table, so the pages
// players and DMs see can ask it of every session they list
// (world-stall-check.ts) and look at the job table only when it holds.
export function quietPendingWorldUpdateSql(): SQL<boolean> {
  const w = worldUpdates;
  const s = sessions;
  return sql<boolean>`(${w.status} = 'pending'
        and ${s.status} = 'done'
        and ${w.updatedAt} < ${stuckSince}
        and not ${worldParkedSql(sql`${w.campaignId}`)}
        and not ${worldWaitingSql}
        and not ${laterSessionApplied})`;
}

// Whether the world chain is a "not-started" or "needs-recap" stop at the
// session `sessionId` of `campaignId` (the chain's head, worldHeadSql), short
// of the live-job check: the session has no world update, no run of the
// campaign is in progress, and the chain last moved (`at`,
// worldHeadActivitySql) STUCK_PROCESSING_MS ago or more. Such a stop is stuck
// unless a world or backfill job is live for the campaign (liveWorldJobSql).
// Reads no job table, so the empty world's note (getWorldProgress) asks it of
// the head and looks at the job table only when it holds (world-stall-check.ts).
export function quietWorldHeadSql(
  sessionId: SQLWrapper,
  campaignId: SQLWrapper,
  at: SQLWrapper = worldHeadActivitySql(sessionId, campaignId),
): SQL<boolean> {
  return sql<boolean>`(not exists (
      select 1 from ${worldUpdates} head_update where head_update.session_id = ${sessionId}
    )
    and not exists (
      select 1 from ${sessions} active
      where active.campaign_id = ${campaignId}
        and ${holdsUpWorldSql(sql`(select "head_start"."started_at" from ${sessions} "head_start" where "head_start"."id" = ${sessionId})`)}
    )
    and not ${worldParkedSql(sql`${campaignId}`)}
    and ${at} < ${stuckSince})`;
}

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
      where ${quietPendingWorldUpdateSql()}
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
      where ${quietWorldHeadSql(s.id, sql`campaign.campaign_id`, sql`head.at`)}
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
      -- Listed as the rewriting of old recaps that gave up (listStoppedWork).
      and not (candidates.stage = 'needs-recap' and exists (
        select 1 from ${stoppedCampaignWork} rewrite
        where rewrite.campaign_id = candidates.campaign_id and rewrite.work = 'backfill'
      ))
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
    waiting_for: HoldReason | null;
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
    error: withoutParams(row.error),
    attempts: row.attempts,
    handledAt: row.handled_ms === null ? null : new Date(row.handled_ms),
    handledBy: row.handled_by,
  }));
}

// Marks a campaign's world chain, stopped at this session from before
// ledgers ("needs-recap"), handled while it stays there and nobody starts the
// rewriting of its recap (restartWorldHead takes the mark away). Marking it again at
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

// Whether a gap of the session's transcript is newer than the mark in scope as
// handled_session_problems: a clip that came in or was saved late, or that a retry
// gave up on again or got words of without publishing them, a track it couldn't
// cut, or either that was still waiting when the retry failed. Lost audio that the
// recorder still tries to save is no news: it fails again every few minutes.
function gapsChangedSinceMarkSql(sessionId: SQL): SQL {
  const seg = sessionSegments;
  const a = sessionArtifacts;
  return sql`exists (
    select 1 from ${seg}
    join ${a} on ${a.sessionId} = ${seg.sessionId} and ${a.kind} = 'transcript' and ${a.isCurrent}
    where ${seg.sessionId} = ${sessionId} and ${publishedGapSql()}
      and greatest(${seg.createdAt}, case
        when ${seg.audioStatus} = 'ready' then ${seg.transcribedAt}
        when ${unsplitTrackSql()} then ${seg.updatedAt}
      end, (
        select waited.finished_at from ${processingRuns} waited
        where waited.id = ${seg.transcriptionRunId} and waited.status = 'failed'
          and (${seg.audioStatus} = 'recording' or (${seg.audioStatus} = 'ready'
            and ${seg.transcriptionStatus} in ('pending', 'processing')))
      )) > ${handledSessionProblems.handledAt}
  )`;
}

// Marking a problem handled twice keeps the first admin and time, unless the
// trouble came back in between (see problemsQuery). A run that moved on since
// the page loaded, or has a job again, isn't marked: the mark would hide its next
// stall.
export async function markSessionProblemHandled(
  runId: string,
  kind: SessionProblemKind,
  userId: string,
): Promise<void> {
  const r = processingRuns;
  const h = handledSessionProblems;
  const cameBack = {
    stuck: sql`${h.handledAt} < (
      select case when ${sessions.status} = 'recording' then ${recordingActivitySql()}
        else greatest(${runActivitySql()}, ${trackWaitMovedAtSql()}) end
      from ${r} join ${sessions} on ${sessions.activeRunId} = ${r.id} where ${r.id} = ${h.runId}
    )`,
    partial: gapsChangedSinceMarkSql(
      sql`(select ${r.sessionId} from ${r} where ${r.id} = ${h.runId})`,
    ),
    failed: sql`false`,
    names: sql`false`,
  }[kind];
  await db.execute(sql`
    insert into ${h} (run_id, kind, handled_by_user_id)
    select ${r.id}, ${kind}, ${userId}
    from ${r} join ${sessions} on ${sessions.id} = ${r.sessionId}
    where ${r.id} = ${runId}
      ${
        kind === "stuck"
          ? sql`and ${sessions.activeRunId} = ${r.id} and (${stallSql()} = 'stuck'
        or (${stallSql()} = 'check' and not ${runJobAliveSql()}))`
          : sql``
      }
    on conflict (run_id, kind) do update set
      handled_by_user_id = excluded.handled_by_user_id,
      handled_at = now()
    where ${cameBack}
  `);
}

export async function reopenSessionProblem(runId: string, kind: SessionProblemKind): Promise<void> {
  await db
    .delete(handledSessionProblems)
    .where(and(eq(handledSessionProblems.runId, runId), eq(handledSessionProblems.kind, kind)));
}
