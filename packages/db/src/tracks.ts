import { randomUUID } from "node:crypto";
import { and, count, eq, sql, type SQL } from "drizzle-orm";
import { db, type DatabaseTransaction } from "./client.ts";
import { STORAGE_WAIT_REASON } from "./domain.ts";
import {
  JOB_QUEUES,
  endJobAttempt,
  enqueueJob,
  enqueueJobs,
  startJobQueue,
  type SplitTrackJob,
} from "./jobs.ts";
import { waitingTrackSplitJobId } from "./processing-state.ts";
import { processingRuns, sessionSegments, sessions } from "./schema.ts";
import { failRun } from "./run-failure.ts";
import { transcriptSilentSql } from "./silent-transcript.ts";
import { endStorageHold, markProcessingRunWaiting, type WaitResult } from "./run-waiting.ts";
import { advanceTranscriptionBarrier, lockRun } from "./transcription.ts";
import {
  TRACK_OVER_TIME,
  TRACK_SPLIT_EXHAUSTED,
  breakingTrackSql,
  goneTrackSql,
  unsplitTrackSql,
} from "./unsplit-tracks.ts";

// Per-player ("tracks") uploads: one long recording per speaker, all starting
// together, such as a Craig export. Each track is stored whole, then the
// worker cuts it into speech clips (split-track jobs) that transcribe like
// any other clip, each dated by where it starts in the track. Whisper would
// otherwise join a speaker's lines across long silences and date the joined
// text by its first line.
//
// A track waiting to be split is a segment whose audio is still "recording",
// which holds the transcription barrier; once split it is "discarded" and its
// clips take its place. Its file stays in storage until the session is deleted.

export interface UploadedTrack {
  segmentId: string;
  audioObjectKey: string;
  userId: string;
  username: string;
}

export interface CreateTrackUploadInput {
  id: string;
  campaignId: string;
  // When the recordings start; every clip is dated from it.
  startedAt: Date;
  // When the tracks were stored, if that isn't now: the days they are kept count
  // from there (audioKeptFromSql).
  storedAt?: Date;
  tracks: UploadedTrack[];
}

// The session, its run, a row per track and the jobs that split them, in one
// transaction, after every track is stored.
export async function createTrackUploadSession(input: CreateTrackUploadInput): Promise<string> {
  await startJobQueue();
  const runId = randomUUID();
  const recordedAt = input.startedAt.toISOString();
  await db.transaction(async (tx) => {
    await tx.insert(sessions).values({
      id: input.id,
      campaignId: input.campaignId,
      channelId: "manual",
      sessionDir: "",
      activeRunId: runId,
      status: "transcribing",
      source: "tracks",
      startedAt: input.startedAt,
      endedAt: new Date(),
    });
    await tx.insert(processingRuns).values({
      id: runId,
      sessionId: input.id,
      kind: "recording",
      status: "transcribing",
    });
    await tx.insert(sessionSegments).values(
      input.tracks.map((track) => ({
        sessionId: input.id,
        segmentId: track.segmentId,
        audioObjectKey: track.audioObjectKey,
        recordedAt,
        userId: track.userId,
        username: track.username,
        audioStatus: "recording" as const,
        transcriptionRunId: runId,
        createdAt: input.storedAt,
      })),
    );
    await enqueueJobs(
      tx,
      JOB_QUEUES.splitTrack,
      input.tracks.map((track) => ({
        id: randomUUID(),
        data: { sessionId: input.id, runId, segmentId: track.segmentId },
      })),
    );
  });
  return runId;
}

export interface TrackSplitTarget {
  sessionId: string;
  runId: string;
  segmentId: string;
  audioObjectKey: string;
  // When the track starts.
  recordedAt: string;
  userId: string;
  username: string | null;
}

// The track to split, while it still waits for it.
export async function getTrackSplitTarget(job: SplitTrackJob): Promise<TrackSplitTarget | null> {
  const [row] = await db
    .select({
      audioObjectKey: sessionSegments.audioObjectKey,
      recordedAt: sessionSegments.recordedAt,
      userId: sessionSegments.userId,
      username: sessionSegments.username,
    })
    .from(sessionSegments)
    .innerJoin(sessions, eq(sessions.id, sessionSegments.sessionId))
    .innerJoin(processingRuns, eq(processingRuns.id, sessions.activeRunId))
    .where(
      and(
        eq(sessionSegments.sessionId, job.sessionId),
        eq(sessionSegments.segmentId, job.segmentId),
        eq(sessionSegments.transcriptionRunId, job.runId),
        eq(sessionSegments.audioStatus, "recording"),
        eq(sessions.activeRunId, job.runId),
        eq(sessions.source, "tracks"),
        eq(processingRuns.status, "transcribing"),
      ),
    )
    .limit(1);
  if (!row) return null;
  return { ...job, ...row };
}

export interface TrackClip {
  segmentId: string;
  audioObjectKey: string;
  // Where the clip's speech starts and ends, as times.
  timestamp: string;
  endedAt: string;
}

// Replaces a track with its clips and queues their transcription, in one
// transaction: a retried job finds the track already split and changes
// nothing. A track with no speech in it just stops holding the run.
export async function completeTrackSplit(job: SplitTrackJob, clips: TrackClip[]): Promise<boolean> {
  await startJobQueue();
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({ status: processingRuns.status })
      .from(processingRuns)
      .where(and(eq(processingRuns.id, job.runId), eq(processingRuns.sessionId, job.sessionId)))
      .for("update");
    if (run?.status !== "transcribing") return false;

    const [track] = await tx
      .update(sessionSegments)
      .set({ audioStatus: "discarded", error: null, updatedAt: new Date() })
      .where(
        and(
          eq(sessionSegments.sessionId, job.sessionId),
          eq(sessionSegments.segmentId, job.segmentId),
          eq(sessionSegments.transcriptionRunId, job.runId),
          eq(sessionSegments.audioStatus, "recording"),
        ),
      )
      .returning({ userId: sessionSegments.userId, username: sessionSegments.username });
    if (!track) return false;

    const segments = clips.map((clip) => ({
      sessionId: job.sessionId,
      segmentId: clip.segmentId,
      audioObjectKey: clip.audioObjectKey,
      recordedAt: clip.timestamp,
      endedAt: clip.endedAt,
      userId: track.userId,
      username: track.username,
      audioStatus: "ready" as const,
      transcriptionRunId: job.runId,
      transcriptionStatus: "pending" as const,
      transcriptionJobId: randomUUID(),
    }));
    for (let start = 0; start < segments.length; start += 500) {
      await tx
        .insert(sessionSegments)
        .values(segments.slice(start, start + 500))
        .onConflictDoNothing();
    }
    await enqueueJobs(
      tx,
      JOB_QUEUES.transcribeSegment,
      segments.map(({ segmentId, transcriptionJobId: jobId }) => ({
        id: jobId,
        data: { jobId, sessionId: job.sessionId, runId: job.runId, segmentId },
      })),
    );
    // Another track still held says so again.
    await endStorageHold(job.runId, tx);
    await advanceTranscriptionBarrier(tx, job.runId);
    return true;
  });
}

// Holds a track whose split can't reach the storage, and tries it again after
// a delay without spending the job's attempts: the attempt ends along with
// queueing the new job, so the track always has exactly one. Null when it no
// longer waits to be split or the queue has the job back already, else whether it
// began the run's wait.
export async function waitTrackSplit(
  job: SplitTrackJob,
  attempt: { id: string; retryCount: number },
  message: string,
  delaySeconds: number,
): Promise<WaitResult> {
  await startJobQueue();
  return db.transaction(async (tx) => {
    await lockRun(tx, job.runId);
    const [track] = await tx
      .select({ segmentId: sessionSegments.segmentId })
      .from(sessionSegments)
      .where(
        and(
          eq(sessionSegments.sessionId, job.sessionId),
          eq(sessionSegments.segmentId, job.segmentId),
          eq(sessionSegments.transcriptionRunId, job.runId),
          eq(sessionSegments.audioStatus, "recording"),
        ),
      );
    if (!track) return null;
    if (!(await endJobAttempt(tx, JOB_QUEUES.splitTrack, attempt))) return null;
    const wait = await markProcessingRunWaiting(
      tx,
      job.runId,
      STORAGE_WAIT_REASON,
      message,
      "transcribing",
    );
    if (wait) {
      const { sessionId, runId, segmentId } = job;
      await enqueueJob(
        tx,
        JOB_QUEUES.splitTrack,
        { sessionId, runId, segmentId },
        waitingTrackSplitJobId(attempt.id),
        delaySeconds,
      );
    }
    return wait;
  });
}

// Notes that ffmpeg ran into its time limit on a track, and queues the track
// again behind those waiting now: a job that retries keeps its place, and other
// people's tracks would wait hours for the second run too. False when it had run
// into the limit before in the same run, or no longer waits. The job's own count
// of attempts can't tell, since a crash or a worker that went away spends them too.
// The attempt ends along with it, so the track always has exactly one job.
export async function requeueTrackOverTime(
  job: SplitTrackJob,
  attempt: { id: string; retryCount: number },
): Promise<boolean> {
  await startJobQueue();
  return db.transaction(async (tx) => {
    await lockRun(tx, job.runId);
    const { sessionId, runId, segmentId } = job;
    const first = await tx
      .update(sessionSegments)
      .set({ error: TRACK_OVER_TIME, updatedAt: new Date() })
      .where(
        and(
          eq(sessionSegments.sessionId, sessionId),
          eq(sessionSegments.segmentId, segmentId),
          eq(sessionSegments.transcriptionRunId, runId),
          eq(sessionSegments.audioStatus, "recording"),
          sql`${sessionSegments.error} is distinct from ${TRACK_OVER_TIME}`,
        ),
      )
      .returning({ segmentId: sessionSegments.segmentId });
    if (first.length === 0) return false;
    if (await endJobAttempt(tx, JOB_QUEUES.splitTrack, attempt)) {
      await enqueueJob(
        tx,
        JOB_QUEUES.splitTrack,
        { sessionId, runId, segmentId },
        waitingTrackSplitJobId(attempt.id),
      );
    }
    return true;
  });
}

// A track Libby couldn't split is a gap, like a clip whose audio was lost; the
// session goes on with the other tracks.
export async function failTrackSplit(job: SplitTrackJob, message: string): Promise<void> {
  await startJobQueue();
  await db.transaction(async (tx) => {
    await lockRun(tx, job.runId);
    const failed = await tx
      .update(sessionSegments)
      .set({ audioStatus: "failed", error: message, updatedAt: new Date() })
      .where(
        and(
          eq(sessionSegments.sessionId, job.sessionId),
          eq(sessionSegments.segmentId, job.segmentId),
          eq(sessionSegments.transcriptionRunId, job.runId),
          eq(sessionSegments.audioStatus, "recording"),
        ),
      )
      .returning({ segmentId: sessionSegments.segmentId });
    if (failed.length > 0) await advanceTranscriptionBarrier(tx, job.runId);
  });
}

export interface UnsplitTrack {
  audioObjectKey: string;
  // Storage didn't have it the last time it was asked.
  gone: boolean;
  // ffmpeg broke on it at every try.
  breaks: boolean;
}

export async function listUnsplitTracks(sessionId: string): Promise<UnsplitTrack[]> {
  return db
    .select({
      audioObjectKey: sessionSegments.audioObjectKey,
      gone: sql<boolean>`${goneTrackSql()}`,
      breaks: sql<boolean>`${breakingTrackSql()}`,
    })
    .from(sessionSegments)
    .where(and(eq(sessionSegments.sessionId, sessionId), unsplitTrackSql()));
}

// How many of a session's tracks never became clips (unsplitTrackSql). "Run
// again" cuts them.
export async function countUnsplitTracks(sessionId: string): Promise<number> {
  const [row] = await db
    .select({ count: count() })
    .from(sessionSegments)
    .where(and(eq(sessionSegments.sessionId, sessionId), unsplitTrackSql()));
  return row?.count ?? 0;
}

// A track ffmpeg could read but Libby still couldn't cut into clips after
// every retry fails its run, so the session shows as failed on its page and
// the admin failures page instead of quietly missing a player. The track is
// marked failed with TRACK_SPLIT_EXHAUSTED, whatever the run's message says, so
// that a new run knows to cut it again (unsplitTrackSql). A late dead letter, for a track
// already split or a run already over, changes nothing.
export async function exhaustTrackSplit(
  job: SplitTrackJob,
  message = TRACK_SPLIT_EXHAUSTED,
): Promise<boolean> {
  await startJobQueue();
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({ status: processingRuns.status })
      .from(processingRuns)
      .where(and(eq(processingRuns.id, job.runId), eq(processingRuns.sessionId, job.sessionId)))
      .for("update");
    if (run?.status !== "transcribing") return false;
    const failed = await tx
      .update(sessionSegments)
      .set({ audioStatus: "failed", error: TRACK_SPLIT_EXHAUSTED, updatedAt: new Date() })
      .where(
        and(
          eq(sessionSegments.sessionId, job.sessionId),
          eq(sessionSegments.segmentId, job.segmentId),
          eq(sessionSegments.transcriptionRunId, job.runId),
          eq(sessionSegments.audioStatus, "recording"),
        ),
      )
      .returning({ segmentId: sessionSegments.segmentId });
    if (failed.length === 0) return false;
    return failRun(tx, job.runId, message);
  });
}

// Tracks of transcribing runs that still wait to be split, so a restart, or
// a stuck run's retry, can queue them again.
export async function waitingTracks(
  tx: DatabaseTransaction,
  runId?: string,
): Promise<SplitTrackJob[]> {
  const rows = await tx
    .select({
      sessionId: sessionSegments.sessionId,
      runId: processingRuns.id,
      segmentId: sessionSegments.segmentId,
    })
    .from(sessionSegments)
    .innerJoin(processingRuns, eq(processingRuns.id, sessionSegments.transcriptionRunId))
    .innerJoin(
      sessions,
      and(eq(sessions.id, sessionSegments.sessionId), eq(sessions.activeRunId, processingRuns.id)),
    )
    .where(
      and(
        eq(sessionSegments.audioStatus, "recording"),
        eq(sessions.source, "tracks"),
        eq(processingRuns.status, "transcribing"),
        ...(runId ? [eq(processingRuns.id, runId)] : []),
      ),
    );
  return rows;
}

// The files of a per-player upload that gave no clips, so nothing of them is in the
// transcript: Libby found nothing in them loud enough to be speech.
export interface SilentRecordings {
  // How many files the session was uploaded with.
  total: number;
  // Whose they are, in the order uploaded, by the name each had then: how many of the
  // player's files are silent, of how many. Players with one name are counted together,
  // since no reader could tell them apart. Those without a name aren't.
  players: { username: string | null; silent: number; of: number }[];
  // The session finished, and she heard nobody in the other files either: each was searched,
  // and all of their clips were transcribed, without a line. Never while one failed or
  // still waits, since that is another reason for a file to be missing.
  nobody: boolean;
  // Whether it counts as one of the DM's free trial sessions now (trialSessionsUsedSql):
  // Libby asked a model something for it, and it hasn't failed.
  tookTrialSlot: boolean;
}

// Null for a session that isn't a per-player upload; no players when Libby heard
// someone in every file she has searched so far.
export async function getSilentRecordings(sessionId: string): Promise<SilentRecordings | null> {
  return (await readSilentRecordings(sql`${sessions.id} = ${sessionId}`)).get(sessionId) ?? null;
}

// Those of a campaign's sessions that have any, by session.
export async function listSilentRecordings(
  campaignId: string,
): Promise<Map<string, SilentRecordings>> {
  const all = await readSilentRecordings(sql`${sessions.campaignId} = ${campaignId}`);
  return new Map([...all].filter(([, { players }]) => players.length > 0));
}

async function readSilentRecordings(where: SQL): Promise<Map<string, SilentRecordings>> {
  const track = sessionSegments;
  // Subqueries that give one value are looked up for each row by the primary key. As an
  // EXISTS or a join, Postgres may read the clips of every campaign instead.
  //
  // Only a track that was searched is "discarded": one that waits is "recording", and one
  // that is gone, unreadable or was never cut is "failed". What became of its clips since
  // doesn't matter, for their rows stay. The first one is always 00001.
  const silent = sql`${track.audioStatus} = 'discarded' and (
    select "clip"."segment_id" from ${track} "clip"
    where "clip"."session_id" = ${track.sessionId}
      and "clip"."segment_id" = ${track.segmentId} || '-00001') is null`;
  const allWithoutWords = sql`(select bool_and(case when "part"."segment_id" ~ '^track-[0-9]+$'
      then "part"."audio_status" = 'discarded'
      else "part"."audio_status" = 'ready'
        and "part"."transcription_status" is not distinct from 'completed'
        and "part"."transcript" is null end)
    from ${track} "part" where "part"."session_id" = ${sessions.id})`;
  const rows = await db
    .select({
      sessionId: sessions.id,
      username: track.username,
      silent: sql<number>`(count(*) filter (where ${silent}))::int`,
      of: sql<number>`count(*)::int`,
      nobody: sql<boolean>`case when ${sessions.status} = 'done' and ${transcriptSilentSql()}
        then ${allWithoutWords} else false end`,
      tookTrialSlot: sql<boolean>`(${sessions.billingBasis} is not null
        and ${sessions.status} <> 'failed')`,
    })
    .from(track)
    .innerJoin(sessions, eq(sessions.id, track.sessionId))
    .where(
      and(
        sql`${track.sessionId} = any(array(select ${sessions.id} from ${sessions}
          where ${where} and ${sessions.source} = 'tracks'))`,
        sql`${track.segmentId} ~ '^track-[0-9]+$'`,
      ),
    )
    .groupBy(
      sessions.id,
      track.username,
      sql`case when ${track.username} is null then ${track.userId} end`,
    )
    .orderBy(sql`min(${track.segmentId})`);
  const found = new Map<string, SilentRecordings>();
  for (const { sessionId, nobody, tookTrialSlot, ...player } of rows) {
    const session = found.get(sessionId) ?? { total: 0, players: [], nobody, tookTrialSlot };
    session.total += player.of;
    if (player.silent > 0) session.players.push(player);
    found.set(sessionId, session);
  }
  return found;
}
