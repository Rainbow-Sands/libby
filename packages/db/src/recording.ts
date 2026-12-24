import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, ne, not, notInArray, or, sql, type SQL } from "drizzle-orm";
import { utcClockTimestamp } from "./clock.ts";
import { db, TimeLimitedDb } from "./client.ts";
import {
  RECOVERABLE_SESSION_STATUSES,
  type AudioStatus,
  type RecoverableSessionStatus,
  type SessionSource,
} from "./domain.ts";
import {
  campaignMembers,
  campaigns,
  deletedSessions,
  handledSessionProblems,
  processingRuns,
  sessionSegments,
  sessions,
} from "./schema.ts";
import { JOB_QUEUES, enqueueJob, startJobQueue } from "./jobs.ts";
import { listOrphanedAudioObject, listOrphanedAudioObjects } from "./orphaned-objects.ts";
import { LATE_CLIP_MESSAGE } from "./processing-state.ts";
import { advanceTranscriptionBarrier, claimAggregationIfReady } from "./transcription.ts";

export { LATE_CLIP_MESSAGE };

export interface AudioSegmentRef {
  segmentId: string;
  audioObjectKey: string;
  timestamp: string;
  userId: string;
  username?: string;
}

export interface CreateRecordingSessionInput {
  id: string;
  // For a caller that has to know it even when the answer is lost.
  runId?: string;
  campaignId: string;
  guildId?: string;
  channelId: string;
  notificationChannelId?: string;
  sessionDir: string;
  recordingsDisk?: string | null;
  source?: SessionSource;
  startedAt?: Date;
}

// The guild has a session that records already (sessions_recording_guild_unique).
// One that is only closing is in nobody's way.
export class RecordingAlreadyOpenError extends Error {
  constructor(guildId: string | undefined, options?: ErrorOptions) {
    super(`Guild ${guildId} already has an open recording`, options);
    this.name = "RecordingAlreadyOpenError";
  }
}

// The session was written before, by an earlier try whose answer was lost.
export class RecordingIdUsedError extends Error {
  constructor(sessionId: string, options?: ErrorOptions) {
    super(`Session ${sessionId} exists already`, options);
    this.name = "RecordingIdUsedError";
  }
}

// The unique rule that an insert broke, if that is why it failed.
function brokenRule(error: unknown): string | undefined {
  const { code, constraint_name: constraint } = ((error as Error | null)?.cause ?? {}) as {
    code?: string;
    constraint_name?: string;
  };
  return code === "23505" ? constraint : undefined;
}

// Throws RecordingAlreadyOpenError, having written nothing, when the guild is
// being recorded, and RecordingIdUsedError when the session exists already. After
// any other error the session may exist all the same: the connection can break
// after the commit was sent.
export async function createRecordingSession(input: CreateRecordingSessionInput): Promise<string> {
  const runId = input.runId ?? randomUUID();
  await insertRecordingSession(input, runId).catch((error: unknown) => {
    const rule = brokenRule(error);
    if (rule === "sessions_pkey") throw new RecordingIdUsedError(input.id, { cause: error });
    if (rule !== "sessions_recording_guild_unique") throw error;
    throw new RecordingAlreadyOpenError(input.guildId, { cause: error });
  });
  return runId;
}

async function insertRecordingSession(
  input: CreateRecordingSessionInput,
  runId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.insert(sessions).values({
      id: input.id,
      campaignId: input.campaignId,
      guildId: input.guildId,
      channelId: input.channelId,
      sessionDir: input.sessionDir,
      recordingsDisk: input.recordingsDisk,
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
}

export interface RecoverableSession {
  id: string;
  campaignId: string;
  campaignName: string;
  channelId: string;
  sessionDir: string;
  runId: string;
  status: RecoverableSessionStatus;
  startedAt: Date;
  // The bot's last beat (recordRecordingHeartbeat), null before the first.
  lastHeartbeatAt: Date | null;
  // Since when nothing was recorded at that beat, null if it was.
  voiceLostAt: Date | null;
}

export async function getRecoverableSessionsForGuild(
  guildId: string,
): Promise<RecoverableSession[]> {
  const rows = await db
    .select({
      id: sessions.id,
      campaignId: sessions.campaignId,
      campaignName: campaigns.name,
      channelId: sessions.channelId,
      sessionDir: sessions.sessionDir,
      runId: sessions.activeRunId,
      status: sessions.status,
      startedAt: sessions.startedAt,
      lastHeartbeatAt: sessions.lastHeartbeatAt,
      voiceLostAt: sessions.voiceLostAt,
    })
    .from(sessions)
    .innerJoin(campaigns, eq(campaigns.id, sessions.campaignId))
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

// channelId: when the notice went to another channel than the run's, which
// refuses messages. What the run still has to say then goes there too.
export async function setRecordingNoticeMessage(
  runId: string,
  messageId: string,
  channelId?: string,
): Promise<void> {
  await db
    .update(processingRuns)
    .set({
      recordingNoticeMessageId: messageId,
      ...(channelId ? { notificationChannelId: channelId } : {}),
      updatedAt: new Date(),
    })
    .where(eq(processingRuns.id, runId));
}

// Recordings that stopped within the last day and have a notice, for a bot
// that restarted before it could say in the notice what became of them.
export async function getRecentlyStoppedRecordings(): Promise<
  { runId: string; sessionId: string; sessionDir: string }[]
> {
  return db
    .select({
      runId: processingRuns.id,
      sessionId: sessions.id,
      sessionDir: sessions.sessionDir,
    })
    .from(processingRuns)
    .innerJoin(sessions, eq(processingRuns.sessionId, sessions.id))
    .where(
      and(
        eq(processingRuns.kind, "recording"),
        isNotNull(processingRuns.recordingNoticeMessageId),
        sql`${processingRuns.updatedAt} > now() - interval '1 day'`,
        notInArray(sessions.status, [...RECOVERABLE_SESSION_STATUSES]),
      ),
    );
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

// The database's answer that a session no longer records under this run, as
// opposed to a query that failed: only this means a clip isn't wanted.
export class SessionNotRecordingError extends Error {
  // Whether the session is there and its recording has ended. False when it isn't
  // in this database, which may be the wrong one, so nobody may delete its clips.
  readonly ended: boolean;
  constructor(sessionId: string, ended: boolean) {
    super(`Session ${sessionId} is no longer accepting audio segments`);
    this.name = "SessionNotRecordingError";
    this.ended = ended;
  }
}

// Registering clips has connections of its own, closed when an attempt hangs:
// a recording registers one per clip, and its heartbeat needs the others.
const registrationDb = new TimeLimitedDb({ timeoutMs: 10_000, connections: 2 });

// One statement, to spare the clip's upload a round trip. Safe to repeat: a
// clip whose first try committed before its answer was lost counts as
// registered, even if the session closed since. The share lock on the session
// stands in for a row lock: a concurrent close waits for the insert, and a
// registration after a close sees the new status and inserts nothing.
export async function registerRecordingSegment(
  sessionId: string,
  runId: string,
  ref: AudioSegmentRef,
): Promise<void> {
  const query = sql`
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
    select exists (select 1 from accepting) or exists (
      select 1 from ${sessionSegments}
      where ${sessionSegments.sessionId} = ${sessionId}
        and ${sessionSegments.segmentId} = ${ref.segmentId}
        and ${sessionSegments.transcriptionRunId} = ${runId}
    ) as accepting, exists (
      select 1 from ${sessions}
      where ${sessions.id} = ${sessionId} and ${sessions.status} <> 'recording'
    ) as ended
  `;
  const [row] = await registrationDb.run((limited) =>
    limited.execute<{ accepting: boolean; ended: boolean }>(query),
  );
  if (!row?.accepting) throw new SessionNotRecordingError(sessionId, row?.ended ?? false);
}

// A clip recorded while the database couldn't be reached.
export interface LateAudioSegmentRef extends AudioSegmentRef {
  endedAt?: string;
}

export interface LateRegistration {
  // Clips nobody may keep: the session was deleted, or an admin stopped it
  // before they began.
  refused: string[];
  // Clips the database has no place for: the session never had their run.
  unusable: string[];
}

// Registers clips the recorder still holds that never got a row, when the
// session stops or the bot restarts. Safe to repeat. Unlike
// registerRecordingSegment it accepts clips of a session that is closing or
// closed; markSegmentReady then saves them by its late-clip rules.
//
// Refused clips are deleted, so a time refuses one only after an admin stopped a
// session the bot lost: the bot may have recorded on, and nothing but the clocks
// says which clips came later. A bot process takes no clip once it has ended a
// recording, and drops one refused at once because something else ended it, so
// one that seems to begin after that end (ended_at) only shows that a clock was
// set. Throws when the session is missing but
// not known to be deleted, since this may be the wrong database.
export async function registerLateSegments(
  sessionId: string,
  runId: string,
  refs: readonly LateAudioSegmentRef[],
): Promise<LateRegistration> {
  if (!refs.length) return { refused: [], unusable: [] };
  const ids = refs.map((ref) => ref.segmentId);
  return registrationDb.run((limited) =>
    limited.transaction(async (tx) => {
      // The session (key share), then the run (share): markSegmentReady's lock
      // order, for the same reasons. The run's lock holds off the close and the
      // barrier, so what is read here stays true until this commits.
      const [locked] = await tx
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .for("key share");
      if (!locked) {
        const deleted = await tx
          .select({ id: deletedSessions.id })
          .from(deletedSessions)
          .where(eq(deletedSessions.id, sessionId));
        if (deleted.length) return { refused: ids, unusable: [] };
        throw new Error(
          `Session ${sessionId} is not in this database, and was not deleted from it`,
        );
      }
      const [run] = await tx
        .select({ status: processingRuns.status })
        .from(processingRuns)
        .where(and(eq(processingRuns.id, runId), eq(processingRuns.sessionId, sessionId)))
        .for("share");
      if (!run) return { refused: [], unusable: ids };
      // Read after the run is locked, so a close that was waited for is seen.
      const [session] = await tx
        .select({
          activeRunId: sessions.activeRunId,
          stoppedAt: sessions.recordingStoppedAt,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId));
      if (!session) throw new Error(`Session ${sessionId} disappeared`);

      // While this run still records or transcribes, it waits for the clip.
      // Afterwards the clip starts out as a gap, so that it never holds a later
      // run's barrier if its audio can't be saved.
      const awaited =
        session.activeRunId === runId &&
        (run.status === "recording" || run.status === "transcribing");
      const { stoppedAt } = session;
      const refused = stoppedAt ? refs.filter((ref) => new Date(ref.timestamp) >= stoppedAt) : [];
      const accepted = refs.filter((ref) => !refused.includes(ref));
      if (accepted.length) {
        const now = new Date();
        await tx
          .insert(sessionSegments)
          .values(
            accepted.map((ref) => ({
              sessionId,
              segmentId: ref.segmentId,
              audioObjectKey: ref.audioObjectKey,
              recordedAt: ref.timestamp,
              // Nothing said after an admin's stop is kept (the clip is cut
              // there before it is saved).
              endedAt:
                ref.endedAt && stoppedAt && new Date(ref.endedAt) > stoppedAt
                  ? stoppedAt.toISOString()
                  : (ref.endedAt ?? null),
              userId: ref.userId,
              username: ref.username ?? null,
              transcriptionRunId: runId,
              // When it was recorded, so that an old clip doesn't count as
              // progress of a run that is stuck (runActivitySql). Never later
              // than now, which would hide that it is.
              updatedAt: new Date(Math.min(Date.parse(ref.timestamp), Date.now())),
              ...(awaited
                ? { audioStatus: "recording" as const }
                : {
                    audioStatus: "failed" as const,
                    transcriptionStatus: "failed" as const,
                    transcribedAt: now,
                    error: UNSAVED_CLIP_MESSAGE,
                  }),
            })),
          )
          .onConflictDoNothing();
      }
      return { refused: refused.map((ref) => ref.segmentId), unusable: [] };
    }),
  );
}

// When an admin stopped the session's recording, if one did. Nothing said
// after that may be kept, though the bot may have gone on recording until it
// next reached the database.
export async function getRecordingStoppedAt(sessionId: string): Promise<Date | null> {
  const [row] = await db
    .select({ stoppedAt: sessions.recordingStoppedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  return row?.stoppedAt ?? null;
}

// Which of these sessions were deleted. The recorder may delete what it still
// holds for them; a session not listed is one it knows nothing about.
export async function getDeletedSessionIds(sessionIds: readonly string[]): Promise<string[]> {
  if (!sessionIds.length) return [];
  const rows = await db
    .select({ id: deletedSessions.id })
    .from(deletedSessions)
    .where(inArray(deletedSessions.id, [...sessionIds]));
  return rows.map((row) => row.id);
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

// Kept on a clip that became a gap before anything had looked for its file. The
// recorder saves it, or finds it lost.
export const UNSAVED_CLIP_MESSAGE = "This clip's audio isn't saved yet";

// Kept on one the recorder looked for and doesn't have: its file is missing on the
// disk it belongs on, or its folder has been missing for a day. Should the file turn
// up, it is still saved.
export const LOST_CLIP_MESSAGE = "Libby lost this clip's audio before it was saved";

// Kept on one whose file was there, but held nothing to use, such as after a full
// disk. The file is deleted, so nothing can turn up.
export const EMPTY_CLIP_MESSAGE = "This clip's file held no audio Libby could use";

// Whether the clip in scope is known to be lost, for either reason: nothing waits
// for it.
export function lostClipSql(): SQL<boolean> {
  return sql<boolean>`coalesce(${sessionSegments.error} in (${LOST_CLIP_MESSAGE},
    ${EMPTY_CLIP_MESSAGE}), false)`;
}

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
    // Everything else that takes both takes the run before the clip too, except
    // parkSegment and reconcilePendingJobs (see AGENTS.md).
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

// Clips the recorder still hasn't saved this long after their session closed,
// which hold up its transcript. One whose upload failed holds up the end of a
// session whose other audio expired (endExpiredWait), until it is known to be lost,
// and the pages go on saying that she tries it, also once the session is over.
export async function getOverdueClips(afterMs: number): Promise<
  {
    sessionId: string;
    sessionDir: string;
    recordingsDisk: string | null;
    runId: string;
    segmentId: string;
    timestamp: string;
  }[]
> {
  return db
    .select({
      sessionId: sessions.id,
      sessionDir: sessions.sessionDir,
      recordingsDisk: sessions.recordingsDisk,
      runId: processingRuns.id,
      segmentId: sessionSegments.segmentId,
      timestamp: sessionSegments.recordedAt,
    })
    .from(sessionSegments)
    .innerJoin(sessions, eq(sessions.id, sessionSegments.sessionId))
    .innerJoin(processingRuns, eq(processingRuns.id, sessionSegments.transcriptionRunId))
    .where(
      and(
        // An uploaded track waits to be split, not to be saved.
        eq(sessions.source, "discord"),
        or(
          eq(sessionSegments.audioStatus, "recording"),
          and(eq(sessionSegments.audioStatus, "failed"), not(lostClipSql())),
        ),
        notInArray(sessions.status, [...RECOVERABLE_SESSION_STATUSES]),
        sql`${sessions.endedAt} < now() - make_interval(secs => ${afterMs / 1000})`,
      ),
    );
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
    // The run before the clip, as in markSegmentReady and markSegmentDiscarded.
    await tx
      .select({ id: processingRuns.id })
      .from(processingRuns)
      .where(eq(processingRuns.id, runId))
      .for("update");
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
  await startJobQueue();
  await db.transaction(async (tx) => {
    // The run before the clip, as markSegmentReady does: another caller may be
    // saving this very clip.
    await tx
      .select({ id: processingRuns.id })
      .from(processingRuns)
      .where(eq(processingRuns.id, runId))
      .for("update");
    const discarded = await tx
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
          // Never undo a clip that was saved: a caller may find its file gone
          // because another has just uploaded it.
          ne(sessionSegments.audioStatus, "ready"),
        ),
      )
      .returning({ segmentId: sessionSegments.segmentId });
    // A clip of a stopped session may be the last one its transcript awaited.
    if (discarded.length > 0) await advanceTranscriptionBarrier(tx, runId);
  });
}

// Discards clips that should not have been recorded, saved and transcribed
// ones too, and lists their audio in orphaned_objects. Returns its object keys.
// Each clip has a transaction of its own that locks nothing else, so this can't
// deadlock with a transaction holding several clips, nor with markSegmentReady
// or a transcription completing (run, then clip). The barrier is looked at
// after. Safe to repeat, which finishes one that was cut short.
//
// One the database doesn't know yet gets a discarded row, so that its file, on
// a disk that is missing now, can't register it when it is back.
export async function removeRecordedSegments(
  sessionId: string,
  segments: readonly Pick<AudioSegmentRef, "segmentId" | "audioObjectKey">[],
  reason: string,
): Promise<string[]> {
  if (!segments.length) return [];
  await startJobQueue();
  const objectKeys: string[] = [];
  const runIds = new Set<string>();
  for (const { segmentId, audioObjectKey } of segments) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        insert into ${sessionSegments} (
          session_id, segment_id, audio_object_key, recorded_at, user_id, audio_status
        )
        select ${sessions.id}, ${segmentId}, ${audioObjectKey}, ${new Date().toISOString()},
          '', 'discarded'
        from ${sessions} where ${sessions.id} = ${sessionId}
        on conflict do nothing
      `);
      const [gone] = await tx
        .update(sessionSegments)
        .set({
          audioStatus: "discarded",
          transcriptionStatus: null,
          transcriptionJobId: null,
          transcript: null,
          transcribedAt: null,
          error: reason,
          updatedAt: new Date(),
        })
        .where(
          and(eq(sessionSegments.sessionId, sessionId), eq(sessionSegments.segmentId, segmentId)),
        )
        .returning({
          objectKey: sessionSegments.audioObjectKey,
          runId: sessionSegments.transcriptionRunId,
        });
      if (!gone) return;
      await listOrphanedAudioObjects([gone.objectKey], tx);
      objectKeys.push(gone.objectKey);
      if (gone.runId) runIds.add(gone.runId);
    });
  }
  // One of them may have been the last clip a run awaited.
  for (const runId of runIds) await claimAggregationIfReady(runId);
  return objectKeys;
}

// The bot's sign of life for a recording it holds and is in voice for,
// sent about once a minute (see stalledRecordingSql). False when the session
// is no longer recording under this run: closed, or stopped from the admin
// failures page while the bot was away, so the bot ends its side too.
//
// A live recording has no stuck problem, so a "Mark handled" an admin gave
// an earlier stall of this run is cleared with the beat (one statement): a
// later stall, or a later stuck step of the same run, shows again.
//
// It also saves the voice channel the bot is in, which changes when someone
// moves it, so recovery rejoins the right one after a restart, and since when it
// is out of voice (null: it isn't), so the pages don't say it is recording.
// What isn't given stays as it was.
export async function recordRecordingHeartbeat(
  sessionId: string,
  runId: string,
  {
    channelId,
    voiceLostAt,
    startedAt,
  }: { channelId?: string; voiceLostAt?: Date | null; startedAt?: Date } = {},
): Promise<boolean> {
  const [row] = await db.execute<{ recording: boolean }>(sql`
    with beat as (
      update ${sessions} set last_heartbeat_at = now(),
        channel_id = coalesce(${channelId ?? null}, ${sessions.channelId}),
        started_at = coalesce(${startedAt?.toISOString() ?? null}, ${sessions.startedAt}),
        voice_lost_at = ${voiceLostAt === undefined ? sql`${sessions.voiceLostAt}` : (voiceLostAt?.toISOString() ?? null)}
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

// Someone moved the bot. Unlike a heartbeat this is no sign of life: after a
// restart the bot may not be back in voice yet.
export async function saveRecordingChannel(
  sessionId: string,
  runId: string,
  channelId: string,
): Promise<void> {
  await db
    .update(sessions)
    .set({ channelId })
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.activeRunId, runId),
        eq(sessions.status, "recording"),
      ),
    );
}

// Whether the session still records under this run. The bot asks before it
// goes back into voice, so it never rejoins for a session stopped while it was
// away. Unlike a heartbeat it leaves no sign of life.
export async function isRecordingOpen(sessionId: string, runId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.activeRunId, runId),
        eq(sessions.status, "recording"),
      ),
    )
    .limit(1);
  return row !== undefined;
}

export interface SessionPeople {
  // Discord user ids.
  userIds: string[];
  // When the newest clip was recorded, null without any.
  lastClipAt: Date | null;
  // The disk the session was recorded on (nameRecordingsDisk in the bot).
  recordingsDisk: string | null;
}

// Who belongs to a recording, for a bot that lost its memory in a restart:
// everyone it heard, and the campaign's DM and players, who may have been there
// without a word. The bot's own clips since then (`own`) don't count, nor do those
// it begins while this waits for the database: `own` is read once it has answered.
// Whoever has only clips in `strangers` isn't one of them either, but was heard.
export async function getSessionPeople(
  sessionId: string,
  own: ReadonlySet<string> = new Set(),
  strangers: { has: (segmentId: string) => boolean } = new Set(),
): Promise<SessionPeople> {
  const [clips, members, [session]] = await Promise.all([
    db
      .select({
        segmentId: sessionSegments.segmentId,
        userId: sessionSegments.userId,
        // ISO strings in UTC, so the greatest is the latest.
        lastAt: sql<string>`greatest(${sessionSegments.recordedAt}, ${sessionSegments.endedAt})`,
      })
      .from(sessionSegments)
      .where(eq(sessionSegments.sessionId, sessionId)),
    db
      .select({ userId: campaignMembers.userId })
      .from(campaignMembers)
      .innerJoin(sessions, eq(sessions.campaignId, campaignMembers.campaignId))
      .where(eq(sessions.id, sessionId)),
    db
      .select({ recordingsDisk: sessions.recordingsDisk })
      .from(sessions)
      .where(eq(sessions.id, sessionId)),
  ]);
  const earlier = clips.filter(({ segmentId }) => !own.has(segmentId));
  const lastClipAt = earlier.reduce((last, clip) => Math.max(last, Date.parse(clip.lastAt)), 0);
  const known = earlier.filter(({ segmentId }) => !strangers.has(segmentId));
  return {
    userIds: [...new Set([...known, ...members].map(({ userId }) => userId))],
    lastClipAt: lastClipAt ? new Date(lastClipAt) : null,
    recordingsDisk: session?.recordingsDisk ?? null,
  };
}

// A recording that is stopped had no stall, or one that is over: a "Mark
// handled" it was given must not hide that the session gets stuck closing.
export async function beginClosingSession(sessionId: string, runId: string): Promise<void> {
  await db.execute(sql`
    with closed as (
      update ${sessions} set status = 'closing'
      where ${sessions.id} = ${sessionId} and ${sessions.activeRunId} = ${runId}
        and ${sessions.status} = 'recording'
      returning 1
    )
    delete from ${handledSessionProblems}
    where ${handledSessionProblems.runId} = ${runId} and ${handledSessionProblems.kind} = 'stuck'
      and exists (select 1 from closed)
  `);
}

// endedAt is when the recording stopped, if that was longer ago than now: a
// stop while the database was down is written once it is back.
export async function finishClosingSession(
  sessionId: string,
  runId: string,
  endedAt = new Date(),
): Promise<void> {
  await startJobQueue();
  await db.transaction(async (tx) => {
    await tx
      .select({ id: processingRuns.id })
      .from(processingRuns)
      .where(eq(processingRuns.id, runId))
      .for("update");
    await tx
      .update(sessions)
      .set({ status: "transcribing", endedAt })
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
  (LateAudioSegmentRef & {
    audioStatus: AudioStatus;
    runId: string | null;
    // The disk its session was recorded on (nameRecordingsDisk in the bot).
    recordingsDisk: string | null;
    // Why it failed: LOST_CLIP_MESSAGE or EMPTY_CLIP_MESSAGE once nothing is left to save.
    error: string | null;
  })[]
> {
  const rows = await db
    .select({
      segmentId: sessionSegments.segmentId,
      audioObjectKey: sessionSegments.audioObjectKey,
      timestamp: sessionSegments.recordedAt,
      endedAt: sessionSegments.endedAt,
      userId: sessionSegments.userId,
      username: sessionSegments.username,
      audioStatus: sessionSegments.audioStatus,
      runId: sessionSegments.transcriptionRunId,
      recordingsDisk: sessions.recordingsDisk,
      error: sessionSegments.error,
    })
    .from(sessionSegments)
    .innerJoin(sessions, eq(sessions.id, sessionSegments.sessionId))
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
    ...(row.endedAt ? { endedAt: row.endedAt } : {}),
    userId: row.userId,
    ...(row.username ? { username: row.username } : {}),
    audioStatus: row.audioStatus,
    runId: row.runId,
    recordingsDisk: row.recordingsDisk,
    error: row.error,
  }));
}

export interface ClipStart {
  segmentId: string;
  userId: string;
  // ISO, by the recorder's clock.
  recordedAt: string;
}

/** Who began each of the session's clips, and when, empty ones too. */
export async function getClipStarts(sessionId: string): Promise<ClipStart[]> {
  return db
    .select({
      segmentId: sessionSegments.segmentId,
      userId: sessionSegments.userId,
      recordedAt: sessionSegments.recordedAt,
    })
    .from(sessionSegments)
    .where(eq(sessionSegments.sessionId, sessionId));
}

// Every clip's audio status, so the recorder can tell which local clip files
// are safe to delete, and the reason a clip was discarded or failed.
export async function getSegmentAudioStatuses(
  sessionId: string,
): Promise<{ segmentId: string; audioStatus: AudioStatus; error: string | null }[]> {
  return db
    .select({
      segmentId: sessionSegments.segmentId,
      audioStatus: sessionSegments.audioStatus,
      error: sessionSegments.error,
    })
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
): Promise<{ id: string; sessionDir: string; recordingsDisk: string | null }[]> {
  if (!sessionIds.length) return [];
  return db
    .select({
      id: sessions.id,
      sessionDir: sessions.sessionDir,
      recordingsDisk: sessions.recordingsDisk,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.guildId, guildId),
        inArray(sessions.id, [...sessionIds]),
        notInArray(sessions.status, [...RECOVERABLE_SESSION_STATUSES]),
      ),
    );
}

// Which of these sessions the database has.
export async function getKnownSessionIds(sessionIds: readonly string[]): Promise<string[]> {
  if (!sessionIds.length) return [];
  const rows = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(inArray(sessions.id, [...sessionIds]));
  return rows.map(({ id }) => id);
}

// Whether another bot process is recording the session: it beat after this
// process started, and lately. Both times are the database's, as the clocks of
// two machines may differ. A recording that hasn't beaten since then isn't seen.
export async function isRecordedElsewhere(
  sessionId: string,
  uptimeSeconds: number,
): Promise<boolean> {
  const since = Math.min(uptimeSeconds, LIVE_BEAT_SECONDS);
  const [row] = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.status, "recording"),
        sql`${sessions.lastHeartbeatAt} > now() - make_interval(secs => ${since})`,
      ),
    );
  return row !== undefined;
}

// Beats come once a minute. One that is older says nothing about now, and must
// not refuse a /start for ever.
const LIVE_BEAT_SECONDS = 3 * 60;

const LOCK_NOT_AVAILABLE = "55P03";

// Takes away a session whose /start never got as far as recording anyone, so
// that nobody finds an empty one. False when it holds anything, or someone else
// has it at the moment: then it is closed like any other. It isn't listed in
// deleted_sessions, which would let the bot delete clips.
export async function removeEmptyRecording(sessionId: string, runId: string): Promise<boolean> {
  try {
    return await db.transaction(async (tx) => {
      // Without waiting, since others lock the run first (see AGENTS.md,
      // "Session and run lock order"). Nobody can add a clip after this.
      const [session] = await tx
        .select({ id: sessions.id })
        .from(sessions)
        .where(
          and(
            eq(sessions.id, sessionId),
            eq(sessions.activeRunId, runId),
            inArray(sessions.status, [...RECOVERABLE_SESSION_STATUSES]),
          ),
        )
        .for("update", { noWait: true });
      if (!session) return false;
      await tx
        .select({ id: processingRuns.id })
        .from(processingRuns)
        .where(eq(processingRuns.sessionId, sessionId))
        .for("update", { noWait: true });
      const removed = await tx
        .delete(sessions)
        .where(
          and(
            eq(sessions.id, sessionId),
            sql`not exists (select 1 from ${sessionSegments} where ${sessionSegments.sessionId} = ${sessionId})`,
          ),
        )
        .returning({ id: sessions.id });
      return removed.length > 0;
    });
  } catch (error) {
    if ((error as { cause?: { code?: string } }).cause?.code === LOCK_NOT_AVAILABLE) return false;
    throw error;
  }
}
