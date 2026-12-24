import { inArray, sql, type SQL } from "drizzle-orm";
import { db } from "./client.ts";
import { billingOverdueSql } from "./billing-wait-sql.ts";
import {
  RUN_JOB_QUEUES,
  SPEAKER_DETECTION_QUEUES,
  liveRunJobSql,
  liveTrackJobSql,
  trackQueueMovedAtSql,
} from "./jobs.ts";
import { processingRuns, sessionSegments, sessions } from "./schema.ts";
import { STUCK_PROCESSING_MS, TRACK_QUEUE_STILL_MS, TRACK_WAIT_MAX_MS } from "./stuck-times.ts";
import { barrierWaitingOnClipsSql, speakersPendingSql } from "./transcription.ts";

// The one rule for when a session's active run has stopped, shared by the
// admin failures page (session-problems.ts) and the pages players and DMs
// see (queries.ts), so the two never disagree about a run.
//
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
//
// A run that waits only for uploaded tracks to be cut into clips may wait hours
// for its turn behind other people's, and cutting one takes hours at most. It is
// stuck once a track has no live job, or once no track of any session has been
// started or finished for TRACK_QUEUE_STILL_MS: no worker runs, or every slot hangs.
// After TRACK_WAIT_MAX_MS it is stuck whatever the queue does.
//
// A run waiting for its DM's billing (billing_waiting_since) has no job on
// purpose and may wait for months. It is stuck only if billing has been active
// and it has been its turn for this long, and nothing started it
// (billingOverdueSql).
export { STUCK_PROCESSING_MS };

// When the run in scope as processing_runs last made progress: its own last
// write, or its newest clip's.
export function runActivitySql(): SQL {
  const r = processingRuns;
  const seg = sessionSegments;
  return sql`greatest(${r.updatedAt}, (
          select max(${seg.updatedAt}) from ${seg} where ${seg.transcriptionRunId} = ${r.id}
        ))`;
}

// Whether the session in scope as sessions, whose active run is in scope as
// processing_runs, is past recording and its run has not moved since
// `activityAt` (runActivitySql) for STUCK_PROCESSING_MS. Such a run is stuck
// unless runJobAliveSql says a job is left to finish or wake it. Reads no job
// table, so a page can ask it of every session it lists.
//
// A regeneration of a finished session leaves it done while its run works
// (laterRunSessionStatus), so done counts too.
//
// A room recording whose clips are all transcribed but whose voices nobody
// has named yet is quiet on purpose: the transcription barrier holds it, with
// no job, until Who's who is saved (speakersPending). It is waiting on the
// players, not stopped, however long they take.
export function quietActiveRunSql(activityAt: SQL): SQL {
  const s = sessions;
  const r = processingRuns;
  return sql`${s.status} in ('detecting', 'transcribing', 'summarizing', 'done')
        and ${r.status} not in ('recording', 'done', 'failed')
        and ${activityAt} < now() - make_interval(secs => ${STUCK_PROCESSING_MS / 1000})
        and not (${r.status} = 'transcribing' and ${speakersPendingSql()}
          and not ${barrierWaitingOnClipsSql()})
        and (${r.billingWaitingSince} is null or ${billingOverdueSql()})`;
}

// Whether the run in scope as processing_runs waits for uploaded tracks to be
// cut, and for no clip: one that waits to be transcribed has a queue of its own.
// (Or for clips the bot never saved, which have no job: trackWaitMovedAtSql.)
function onlyTracksWaitSql(): SQL {
  const r = processingRuns;
  const seg = sessionSegments;
  return sql`(${r.status} = 'transcribing'
        and exists (select 1 from ${seg}
          where ${seg.sessionId} = ${r.sessionId} and ${seg.audioStatus} = 'recording')
        and not exists (select 1 from ${seg}
          where ${seg.sessionId} = ${r.sessionId} and ${seg.audioStatus} = 'ready'
            and not coalesce(${seg.transcriptionRunId} = ${r.id}
              and ${seg.transcriptionStatus} in ('completed', 'failed'), false)))`;
}

// When the queue last moved that the run in scope as processing_runs waits in
// for its tracks (onlyTracksWaitSql), each with a live job. Null for any other run.
// No later than TRACK_WAIT_MAX_MS after the run's own last change: from then on the
// queue doesn't matter, and an admin's mark on the run holds while it moves.
export function trackWaitMovedAtSql(): SQL {
  const r = processingRuns;
  const seg = sessionSegments;
  return sql`(case when ${onlyTracksWaitSql()} and not exists (
          select 1 from ${seg}
          where ${seg.sessionId} = ${r.sessionId} and ${seg.audioStatus} = 'recording'
            and not ${liveTrackJobSql(r.id, seg.segmentId)}
        ) then least(${trackQueueMovedAtSql()},
          ${runActivitySql()} + make_interval(secs => ${TRACK_WAIT_MAX_MS / 1000})) end)`;
}

// Whether a quiet run (quietActiveRunSql) in scope as processing_runs still
// has a job to finish or wake it, so it is not stuck. Reads pg-boss's job
// table once per query for each kind of job (liveRunJobSql).
export function runJobAliveSql(): SQL {
  const r = processingRuns;
  return sql`(case
          -- Speaker detection is quiet while it works: it is stuck only when
          -- no job is left alive to finish it, held or not.
          when ${r.status} = 'detecting'
            then ${liveRunJobSql(r.id, SPEAKER_DETECTION_QUEUES)}
          -- A run held for the AI settings, an AI service outage or a busy
          -- provider is on hold, not stuck, while a job is left to wake it.
          when ${r.waitingFor} is not null then ${liveRunJobSql(r.id, RUN_JOB_QUEUES)}
          -- So is one whose tracks wait their turn in a queue that moves.
          else ${runActivitySql()} > now() - make_interval(secs => ${TRACK_WAIT_MAX_MS / 1000})
            and coalesce(${trackWaitMovedAtSql()}
              > now() - make_interval(secs => ${TRACK_QUEUE_STILL_MS / 1000}), false)
        end)`;
}

// A session still closing this long after it started has lost its bot:
// closing takes the bot seconds, or minutes while it saves the last clips.
export const STUCK_RECORDING_MS = 12 * 60 * 60 * 1000;

// A session still recording is judged by evidence, not age: a game can run
// all night. While the bot holds a recording and is in voice, or lost voice
// less than an hour ago and is trying to rejoin, it beats about once a minute
// (sessions.last_heartbeat_at, recordRecordingHeartbeat), and
// every clip it hears is registered the moment it starts. A recording with
// neither for this long has stopped reaching Libby: the bot crashed and has
// not come back, lost the session without closing it, or has long been unable
// to rejoin voice. However long a
// recording runs, one the bot still holds keeps beating and is never stalled.
// RECORDING_STALL_MINUTES changes it; at least 15 minutes, so a missed beat
// or two, a restart for a deploy, or startup recovery still retrying its
// rejoin (about 13 minutes) never reads as a stall.
export const DEFAULT_RECORDING_STALL_MINUTES = 30;
export const MIN_RECORDING_STALL_MINUTES = 15;

export function recordingStallMs(): number {
  const value = process.env.RECORDING_STALL_MINUTES?.trim();
  if (!value) return DEFAULT_RECORDING_STALL_MINUTES * 60_000;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes < MIN_RECORDING_STALL_MINUTES) {
    throw new Error(
      `RECORDING_STALL_MINUTES must be a number of minutes, at least ${MIN_RECORDING_STALL_MINUTES}`,
    );
  }
  return minutes * 60_000;
}

// When the recording in scope as sessions last showed it was alive: when it
// started, the bot's last heartbeat, or the newest clip it registered (a
// clip's created_at, not updated_at, which transcription moves later).
// Reads the session's clips by its primary key.
export function recordingActivitySql(): SQL {
  const s = sessions;
  const seg = sessionSegments;
  return sql`greatest(${s.startedAt}::timestamptz, ${s.lastHeartbeatAt}, (
          select max(${seg.createdAt})::timestamptz from ${seg} where ${seg.sessionId} = ${s.id}
        ))`;
}

// Whether the session in scope as sessions is recording but nothing has shown
// it alive (recordingActivitySql) for recordingStallMs(). It goes back to
// recording by itself once a clip or a heartbeat arrives.
export function stalledRecordingSql(): SQL {
  return sql`(${sessions.status} = 'recording'
        and ${recordingActivitySql()} < now() - make_interval(secs => ${recordingStallMs() / 1000}))`;
}

// The bot beats every minute, so a recording nothing has been heard from for
// this long (recordingActivitySql) has missed at least two beats.
export const RECORDING_SILENT_MS = 3 * 60_000;

// Why the session in scope as sessions, while it is recording, may not be:
// - 'silent': nothing has shown it alive for RECORDING_SILENT_MS. The bot may
//   be down, or only cut off from the database and still recording, so nobody
//   can tell. It wins over what the bot last said about its voice connection;
// - 'voice_lost': the bot is out of voice and records nothing until it is back
//   (sessions.voice_lost_at, which stays as it was when the session ends).
export type RecordingDoubt = "silent" | "voice_lost";

export function recordingDoubtSql(): SQL<RecordingDoubt | null> {
  return sql<RecordingDoubt | null>`case
      when ${sessions.status} <> 'recording' then null
      when ${recordingActivitySql()} < now() - make_interval(secs => ${RECORDING_SILENT_MS / 1000})
        then 'silent'
      when ${sessions.voiceLostAt} is not null then 'voice_lost'
    end`;
}

// Whether the session in scope as sessions has stopped, as far as can be told
// without pg-boss's job table, by the failures page's rules:
// - 'stuck': its active run is quiet (quietActiveRunSql) and nothing but a
//   lost job could explain it, the session is still closing
//   STUCK_RECORDING_MS after it started, or it is recording and has stalled
//   (stalledRecordingSql);
// - 'check': its active run is quiet but speaker detection, a hold or its
//   uncut tracks may still have a live job (runJobAliveSql), for runsWithoutLiveJob to say;
// - null: it is moving, finished, or failed.
// Reads the run's clips only for a session with an active run.
export function stallSql(): SQL<"stuck" | "check" | null> {
  const s = sessions;
  const r = processingRuns;
  return sql<"stuck" | "check" | null>`case
      when ${s.activeRunId} is null then null
      when ${s.status} = 'recording' then case when ${stalledRecordingSql()} then 'stuck' end
      when ${s.status} = 'closing' then case
        when ${s.startedAt} < now() - make_interval(secs => ${STUCK_RECORDING_MS / 1000})
          then 'stuck' end
      else (
        select case
          when not (${quietActiveRunSql(runActivitySql())}) then null
          when ${r.status} = 'detecting' or ${r.waitingFor} is not null
            or ${onlyTracksWaitSql()} then 'check'
          else 'stuck'
        end
        from ${r} where ${r.id} = ${s.activeRunId}
      )
    end`;
}

// Of these quiet runs (stallSql said 'check'), the ones with no live job
// left to finish or wake them: stuck, by the same rule as the failures page.
// One read of the job table, with JIT off like the failures page's queries.
export async function runsWithoutLiveJob(runIds: readonly string[]): Promise<Set<string>> {
  if (runIds.length === 0) return new Set();
  const r = processingRuns;
  const rows = await readWithoutJit<{ id: string }>(sql`
    select ${r.id} as id from ${r}
    where ${inArray(r.id, [...runIds])} and not ${runJobAliveSql()}
  `);
  return new Set(rows.map((row) => row.id));
}

// Remembers what runsWithoutLiveJob said about each quiet run for
// `maxAgeMs`, so the pages players and DMs see read the job table at most
// once a minute per such run, however many people load them or how often the
// status stream polls (every second). Every reader in the process shares one
// (lostHolds). The answer may lag the job table by that much either way: a
// run is only asked about once it has been quiet for STUCK_PROCESSING_MS, so
// a minute more changes little, and an admin's restart reaches players
// within it.
export class LostHoldMemo {
  // Each run's answer, or the lookup still finding it: readers that ask
  // while it is in flight wait on the same lookup rather than start another.
  private readonly checked = new Map<string, { lost: Promise<boolean>; at: number }>();
  private readonly maxAgeMs: number;
  // Which of these ids have no live job. World updates share the memo with
  // their own lookup, keyed by campaign (world-stall-check.ts).
  private readonly lookup: (ids: readonly string[]) => Promise<Set<string>>;

  constructor(maxAgeMs = 60_000, lookup = runsWithoutLiveJob) {
    this.maxAgeMs = maxAgeMs;
    this.lookup = lookup;
  }

  async lost(runIds: readonly string[], now = Date.now()): Promise<Set<string>> {
    // Forget what has expired, so runs no longer asked about don't pile up.
    for (const [id, seen] of this.checked) {
      if (now - seen.at >= this.maxAgeMs) this.checked.delete(id);
    }
    const unknown = runIds.filter((id) => !this.checked.has(id));
    if (unknown.length > 0) {
      const lookup = this.lookup(unknown);
      for (const id of unknown) {
        const entry = { lost: lookup.then((found) => found.has(id)), at: now };
        this.checked.set(id, entry);
        // A failed read is not remembered: the next reader asks again.
        entry.lost.catch(() => {
          if (this.checked.get(id) === entry) this.checked.delete(id);
        });
      }
    }
    const entries = runIds.map((id) => [id, this.checked.get(id)!.lost] as const);
    const answers = await Promise.all(entries.map(async ([id, lost]) => [id, await lost] as const));
    return new Set(answers.flatMap(([id, lost]) => (lost ? [id] : [])));
  }

  clear(): void {
    this.checked.clear();
  }

  // Forgets one id's answer, so the next reader asks the job table again:
  // for a restart that queued a job without changing anything the quiet
  // check reads.
  forget(id: string): void {
    this.checked.delete(id);
  }
}

// The memo every reader in the process shares. Tests clear it (db-setup.ts)
// so each starts fresh, and clear it again when they change a job's state.
export const lostHolds = new LostHoldMemo();

// Whether each session has stalled (stallSql, then runsWithoutLiveJob
// through lostHolds for the quiet runs it can't settle alone): the same
// answer the failures page gives. A stalled session is not on hold, whatever
// its run's wait says, since nothing will pick it back up until it is
// restarted, so its waitingFor is null. Only sessions whose run is quiet
// and held or finding speakers can cost a look at the job table, all of them
// in one query.
export async function withStalls<
  T extends { waitingFor: unknown; activeRunId: string | null; stall: "stuck" | "check" | null },
>(rows: T[]): Promise<(Omit<T, "activeRunId" | "stall"> & { stalled: boolean })[]> {
  const check = rows.flatMap((row) =>
    row.stall === "check" && row.activeRunId ? [row.activeRunId] : [],
  );
  const lost = check.length === 0 ? new Set<string>() : await lostHolds.lost(check);
  return rows.map(({ activeRunId, stall, ...row }) => {
    const stalled =
      stall === "stuck" || (stall === "check" && activeRunId !== null && lost.has(activeRunId));
    return stalled ? { ...row, waitingFor: null, stalled } : { ...row, stalled };
  });
}

// Runs a query with JIT compilation off. The failures page's queries join
// many tables and correlated subqueries, so on a large install their planned
// cost passes Postgres's JIT thresholds, and compiling them took seconds
// against milliseconds of execution; a read of pg-boss's job table alone can
// pass them too. SET LOCAL needs a transaction and lasts only until it ends,
// so no other query on the connection is affected. The transaction costs its
// BEGIN and COMMIT round trips; the SET and the query are sent together
// (pipelined), so it costs no third.
export async function readWithoutJit<T extends Record<string, unknown>>(query: SQL): Promise<T[]> {
  return db.transaction(async (tx) => {
    const [, rows] = await Promise.all([
      tx.execute(sql`set local jit = off`),
      tx.execute<T>(query),
    ]);
    return [...rows] as T[];
  });
}
