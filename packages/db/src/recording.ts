import { randomUUID } from "node:crypto";
import { and, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import { utcClockTimestamp } from "./clock.ts";
import { db } from "./client.ts";
import {
  RECOVERABLE_SESSION_STATUSES,
  type AudioStatus,
  type RecoverableSessionStatus,
  type SessionSource,
} from "./domain.ts";
import { handledSessionProblems, processingRuns, sessionSegments, sessions } from "./schema.ts";
import { JOB_QUEUES, enqueueJob, startJobQueue } from "./jobs.ts";
import { listOrphanedAudioObject } from "./orphaned-objects.ts";
import { advanceTranscriptionBarrier } from "./transcription.ts";

export interface AudioSegmentRef {
  segmentId: string;
  audioObjectKey: string;
  timestamp: string;
  userId: string;
  username?: string;
}

export interface CreateRecordingSessionInput {
  id: string;
  campaignId: string;
  guildId?: string;
  channelId: string;
  notificationChannelId?: string;
  sessionDir: string;
  source?: SessionSource;
  startedAt?: Date;
}

export async function createRecordingSession(input: CreateRecordingSessionInput): Promise<string> {
  const runId = randomUUID();
  await db.transaction(async (tx) => {
    await tx.insert(sessions).values({
      id: input.id,
      campaignId: input.campaignId,
      guildId: input.guildId,
      channelId: input.channelId,
      sessionDir: input.sessionDir,
      activeRunId: runId,
      status: "recording",
      source: input.source,
      startedAt: input.startedAt,
    });
    await tx.insert(processingRuns).values({
      id: runId,
      sessionId: input.id,
      kind: "recording",
      status: "recording",
      notificationChannelId: input.notificationChannelId,
      notificationStatus: input.notificationChannelId ? "pending" : null,
    });
  });
  return runId;
}

export interface RecoverableSession {
  id: string;
  campaignId: string;
  channelId: string;
  sessionDir: string;
  runId: string;
  status: RecoverableSessionStatus;
  startedAt: Date;
}

export async function getRecoverableSessionsForGuild(
  guildId: string,
): Promise<RecoverableSession[]> {
  const rows = await db
    .select({
      id: sessions.id,
      campaignId: sessions.campaignId,
      channelId: sessions.channelId,
      sessionDir: sessions.sessionDir,
      runId: sessions.activeRunId,
      status: sessions.status,
      startedAt: sessions.startedAt,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.guildId, guildId),
        inArray(sessions.status, [...RECOVERABLE_SESSION_STATUSES]),
      ),
    );

  return rows.flatMap((row) => {
    if (row.runId === null || (row.status !== "recording" && row.status !== "closing")) {
      return [];
    }
    return [{ ...row, runId: row.runId, status: row.status }];
  });
}

// The public notice /start posted for a recording, so it can be updated when
// the recording stops (also after a restart).
export interface RecordingNotice {
  campaignId: string;
  sessionId: string;
  channelId: string;
  messageId: string;
}

export async function setRecordingNoticeMessage(runId: string, messageId: string): Promise<void> {
  await db
    .update(processingRuns)
    .set({ recordingNoticeMessageId: messageId, updatedAt: new Date() })
    .where(eq(processingRuns.id, runId));
}

export async function getRecordingNotice(runId: string): Promise<RecordingNotice | null> {
  const [row] = await db
    .select({
      campaignId: sessions.campaignId,
      sessionId: sessions.id,
      channelId: processingRuns.notificationChannelId,
      messageId: processingRuns.recordingNoticeMessageId,
    })
    .from(processingRuns)
    .innerJoin(sessions, eq(processingRuns.sessionId, sessions.id))
    .where(eq(processingRuns.id, runId))
    .limit(1);
  if (!row?.channelId || !row.messageId) return null;
  return { ...row, channelId: row.channelId, messageId: row.messageId };
}

export async function hasOpenRecordingForGuild(guildId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.guildId, guildId),
        inArray(sessions.status, [...RECOVERABLE_SESSION_STATUSES]),
      ),
    )
    .limit(1);
  return row !== undefined;
}

// One statement, because recording only starts once the clip is registered.
// The share lock on the session stands in for a row lock: a concurrent close
// waits for the insert, and a registration after a close sees the new status
// and inserts nothing.
export async function registerRecordingSegment(
  sessionId: string,
  runId: string,
  ref: AudioSegmentRef,
): Promise<void> {
  const [row] = await db.execute<{ accepting: boolean }>(sql`
    with accepting as (
      select 1 from ${sessions}
      where ${sessions.id} = ${sessionId}
        and ${sessions.status} = 'recording'
        and ${sessions.activeRunId} = ${runId}
      for share
    ), registered as (
      insert into ${sessionSegments} (
        session_id, segment_id, audio_object_key, recorded_at, user_id, username,
        audio_status, transcription_run_id
      )
      select ${sessionId}, ${ref.segmentId}, ${ref.audioObjectKey}, ${ref.timestamp},
        ${ref.userId}, ${ref.username ?? null}, 'recording', ${runId}::uuid
      from accepting
      on conflict do nothing
    )
    select exists (select 1 from accepting) as accepting
  `);
  if (!row?.accepting) {
    throw new Error(`Session ${sessionId} is no longer accepting audio segments`);
  }
}

// What became of a finished clip's upload (markSegmentReady).
// - queued: its audio is saved and its transcription job queued.
// - saved: its audio is on record and nothing more is queued here: it was
//   already saved (a retried call whose first try committed), or it came
//   after the session's transcript was made and waits as a failed clip.
// - refused: nothing will ever use this upload: the clip was discarded,
//   belongs to another run, or went with its deleted session. Its stored
//   object is listed in orphaned_objects (when the clip still has a row), and
//   the recorder deletes its copies.
export type SegmentReadyResult = "queued" | "saved" | "refused";

// Kept on a clip whose audio was never saved (a gap).
export const LOST_CLIP_MESSAGE = "Libby lost this clip's audio before it was saved";

// Kept on a clip whose audio came after its session's transcript was made.
// DMs see it; "Transcribe N failed clips" (admins, on the session page)
// picks the clip up.
export const LATE_CLIP_MESSAGE =
  "This clip reached Libby after the transcript was made. Libby saved its audio, so it isn't lost.";

// Saves a finished clip's audio. A clip the recorder still holds after its
// session closed (the bot came back after "Stop and process what was saved",
// or an upload that failed is tried again later) is never lost: it joins the
// session's transcription while a run of it is still transcribing (the
// barrier then waits for it), and otherwise is kept as a failed clip, a gap
// the session page can transcribe again. Only a clip that was discarded or
// whose row is gone is refused.
export async function markSegmentReady(
  sessionId: string,
  runId: string,
  segmentId: string,
  endedAt?: string,
): Promise<SegmentReadyResult> {
  await startJobQueue();
  const jobId = randomUUID();
  return db.transaction(async (tx): Promise<SegmentReadyResult> => {
    // Locks the session (key share), then the active run (share), then the
    // clip: the lock order in AGENTS.md. The key share lock waits for
    // whatever starts a run under an explicit FOR UPDATE of the session (a
    // retry or regeneration starting), so a run starting meanwhile is seen,
    // and never blocks the plain or no key update session writes of
    // transactions that hold the run first (failRun,
    // storeAggregatedTranscript, completeProcessingRun, stopLostRecording).
    // Run before clip is safe against markSegmentAudioFailed and transcription
    // completions, which lock a clip and then the run: they never work on a
    // clip this is saving.
    const [owner] = await tx
      .select({ activeRunId: sessions.activeRunId })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .for("key share");
    // The share lock holds off the barrier (which locks the run for update)
    // until this commits, and waits for one already deciding: a run that is
    // still transcribing then counts this clip, one that moved on never
    // misses it.
    const [active] = owner?.activeRunId
      ? await tx
          .select({ id: processingRuns.id, status: processingRuns.status })
          .from(processingRuns)
          .where(eq(processingRuns.id, owner.activeRunId))
          .for("share")
      : [];

    const [segment] = await tx
      .select({
        audioStatus: sessionSegments.audioStatus,
        runId: sessionSegments.transcriptionRunId,
        objectKey: sessionSegments.audioObjectKey,
      })
      .from(sessionSegments)
      .where(
        and(eq(sessionSegments.sessionId, sessionId), eq(sessionSegments.segmentId, segmentId)),
      )
      .for("update");
    if (segment?.audioStatus === "ready") return "saved";
    if (
      !segment ||
      segment.runId !== runId ||
      (segment.audioStatus !== "recording" && segment.audioStatus !== "failed")
    ) {
      if (segment) await listOrphanedAudioObject(segment.objectKey, tx);
      return "refused";
    }

    if (active && (active.status === "recording" || active.status === "transcribing")) {
      await tx
        .update(sessionSegments)
        .set({
          audioStatus: "ready",
          ...(endedAt ? { endedAt } : {}),
          transcriptionRunId: active.id,
          transcriptionStatus: "pending",
          transcriptionJobId: jobId,
          transcript: null,
          transcribedAt: null,
          error: null,
          updatedAt: new Date(),
        })
        .where(
          and(eq(sessionSegments.sessionId, sessionId), eq(sessionSegments.segmentId, segmentId)),
        );
      await enqueueJob(
        tx,
        JOB_QUEUES.transcribeSegment,
        { jobId, sessionId, runId: active.id, segmentId },
        jobId,
      );
      return "queued";
    }

    // The transcript is made (or being written): the audio is kept, as a
    // failed clip of its own run. updated_at is left alone, and the clip is
    // not moved onto a later run, since either would count as progress of a
    // run past transcribing (runActivitySql) and hide it if it is stuck.
    const now = new Date();
    await tx
      .update(sessionSegments)
      .set({
        audioStatus: "ready",
        ...(endedAt ? { endedAt } : {}),
        transcriptionStatus: "failed",
        transcriptionJobId: null,
        transcript: null,
        transcribedAt: now,
        error: LATE_CLIP_MESSAGE,
      })
      .where(
        and(eq(sessionSegments.sessionId, sessionId), eq(sessionSegments.segmentId, segmentId)),
      );
    return "saved";
  });
}

export async function markSegmentAudioFailed(
  sessionId: string,
  runId: string,
  segmentId: string,
  message: string,
  endedAt?: string,
): Promise<void> {
  await startJobQueue();
  await db.transaction(async (tx) => {
    const failed = await tx
      .update(sessionSegments)
      .set({
        audioStatus: "failed",
        ...(endedAt ? { endedAt } : {}),
        transcriptionStatus: "failed",
        transcribedAt: new Date(),
        error: message,
        // The recorder tries a failed clip again every few minutes. Failing
        // again is not progress of its run (runActivitySql), which would hide
        // a stuck one.
        updatedAt: sql`case when ${sessionSegments.audioStatus} = 'failed'
          then ${sessionSegments.updatedAt} else ${utcClockTimestamp()} end`,
      })
      .where(
        and(
          eq(sessionSegments.sessionId, sessionId),
          eq(sessionSegments.segmentId, segmentId),
          eq(sessionSegments.transcriptionRunId, runId),
          // Never undo a clip that was already saved or discarded.
          inArray(sessionSegments.audioStatus, ["recording", "failed"]),
        ),
      )
      .returning({ segmentId: sessionSegments.segmentId });
    // A lost clip is a gap, so it may have been the last one the run awaited.
    if (failed.length > 0) await advanceTranscriptionBarrier(tx, runId);
  });
}

export async function markSegmentDiscarded(
  sessionId: string,
  runId: string,
  segmentId: string,
  reason?: string,
): Promise<void> {
  await db
    .update(sessionSegments)
    .set({
      audioStatus: "discarded",
      transcriptionStatus: null,
      transcript: null,
      error: reason,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(sessionSegments.sessionId, sessionId),
        eq(sessionSegments.segmentId, segmentId),
        eq(sessionSegments.transcriptionRunId, runId),
        // Never drop audio that was saved meanwhile.
        ne(sessionSegments.audioStatus, "ready"),
      ),
    );
}

// The bot's sign of life for a recording it holds and is in voice for,
// sent about once a minute (see stalledRecordingSql). False when the session
// is no longer recording under this run: closed, or stopped from the admin
// failures page while the bot was away, so the bot ends its side too.
//
// A live recording has no stuck problem, so a "Mark handled" an admin gave
// an earlier stall of this run is cleared with the beat (one statement): a
// later stall, or a later stuck step of the same run, shows again.
export async function recordRecordingHeartbeat(sessionId: string, runId: string): Promise<boolean> {
  const [row] = await db.execute<{ recording: boolean }>(sql`
    with beat as (
      update ${sessions} set last_heartbeat_at = now()
      where ${sessions.id} = ${sessionId} and ${sessions.activeRunId} = ${runId}
        and ${sessions.status} = 'recording'
      returning 1
    ), reopened as (
      delete from ${handledSessionProblems}
      where ${handledSessionProblems.runId} = ${runId} and ${handledSessionProblems.kind} = 'stuck'
        and exists (select 1 from beat)
    )
    select exists (select 1 from beat) as recording
  `);
  return row?.recording ?? false;
}

export async function beginClosingSession(sessionId: string, runId: string): Promise<void> {
  await db
    .update(sessions)
    .set({ status: "closing" })
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.activeRunId, runId),
        eq(sessions.status, "recording"),
      ),
    );
}

export async function finishClosingSession(sessionId: string, runId: string): Promise<void> {
  await startJobQueue();
  await db.transaction(async (tx) => {
    await tx
      .select({ id: processingRuns.id })
      .from(processingRuns)
      .where(eq(processingRuns.id, runId))
      .for("update");
    await tx
      .update(sessions)
      .set({ status: "transcribing", endedAt: new Date() })
      .where(
        and(
          eq(sessions.id, sessionId),
          eq(sessions.activeRunId, runId),
          eq(sessions.status, "closing"),
        ),
      );
    await tx
      .update(processingRuns)
      .set({ status: "transcribing", updatedAt: new Date() })
      .where(and(eq(processingRuns.id, runId), eq(processingRuns.status, "recording")));

    // Clips that failed are gaps in the transcript, not a reason to fail the
    // whole session: the barrier decides once every clip is terminal.
    await advanceTranscriptionBarrier(tx, runId);
  });
}
export async function getAudioSegmentsForRecovery(sessionId: string): Promise<
  (AudioSegmentRef & {
    audioStatus: AudioStatus;
    runId: string | null;
  })[]
> {
  const rows = await db
    .select({
      segmentId: sessionSegments.segmentId,
      audioObjectKey: sessionSegments.audioObjectKey,
      timestamp: sessionSegments.recordedAt,
      userId: sessionSegments.userId,
      username: sessionSegments.username,
      audioStatus: sessionSegments.audioStatus,
      runId: sessionSegments.transcriptionRunId,
    })
    .from(sessionSegments)
    .where(
      and(
        eq(sessionSegments.sessionId, sessionId),
        inArray(sessionSegments.audioStatus, ["recording", "ready", "failed"]),
      ),
    );
  return rows.map((row) => ({
    segmentId: row.segmentId,
    audioObjectKey: row.audioObjectKey,
    timestamp: row.timestamp,
    userId: row.userId,
    ...(row.username ? { username: row.username } : {}),
    audioStatus: row.audioStatus,
    runId: row.runId,
  }));
}

// Every clip's audio status, so the recorder can tell which local clip files
// are safe to delete.
export async function getSegmentAudioStatuses(
  sessionId: string,
): Promise<{ segmentId: string; audioStatus: AudioStatus }[]> {
  return db
    .select({ segmentId: sessionSegments.segmentId, audioStatus: sessionSegments.audioStatus })
    .from(sessionSegments)
    .where(eq(sessionSegments.sessionId, sessionId));
}

// The guild's sessions among sessionIds that no longer record (closed,
// processing, finished or failed), with their clip directories, so the
// recorder can save or clear the clips it still holds for them after a
// restart. Sessions still recording or closing are recovery's.
export async function getClosedSessionDirs(
  guildId: string,
  sessionIds: readonly string[],
): Promise<{ id: string; sessionDir: string }[]> {
  if (!sessionIds.length) return [];
  return db
    .select({ id: sessions.id, sessionDir: sessions.sessionDir })
    .from(sessions)
    .where(
      and(
        eq(sessions.guildId, guildId),
        inArray(sessions.id, [...sessionIds]),
        notInArray(sessions.status, [...RECOVERABLE_SESSION_STATUSES]),
      ),
    );
}
