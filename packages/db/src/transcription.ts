import { randomUUID } from "node:crypto";
import {
  and,
  count,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  not,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { audioLimit, clipStoredSql, hasExpired, keepDaysText } from "./audio-limit.ts";
import { db, type DatabaseTransaction } from "./client.ts";
import { JOB_QUEUES, enqueueJob, enqueueJobs, startJobQueue } from "./jobs.ts";
import { STORAGE_GAVE_UP_PREFIX, type HoldReason } from "./domain.ts";
import {
  LATE_CLIP_MESSAGE,
  evaluateTranscriptionBarrier,
  summarizeTranscriptGaps,
  waitingSegmentJobId,
  type TranscriptGapSummary,
} from "./processing-state.ts";
import { endStorageHold, markProcessingRunWaiting, type WaitResult } from "./run-waiting.ts";
import { laterRunNotification } from "./run-notification.ts";
import { laterRunSession } from "./run-session-status.ts";
import { SESSION_AUDIO_EXPIRED, failRun } from "./run-failure.ts";
import {
  processingRuns,
  sessionArtifacts,
  sessionSegments,
  sessionSpeakers,
  sessions,
  users,
} from "./schema.ts";
import { applySpeakerAssignments, type SpeakerAssignment } from "./speaker-turns.ts";
import type { TranscriptGap, TranscriptSegment } from "./transcript.ts";
import type { SessionArtifactRef } from "./artifacts.ts";
import { EMPTY_CLIP_MESSAGE, lostClipSql, type AudioSegmentRef } from "./recording.ts";
import {
  TRACK_RECORDING_GONE,
  breakingTrackSql,
  goneTrackSql,
  playerTrackSql,
  unreadRecordingSql,
  unsplitTrackSql,
} from "./unsplit-tracks.ts";
import { rejoinWorldAfter } from "./world-requeue.ts";
import { transcriptHasLinesSql } from "./silent-transcript.ts";

export interface SegmentForTranscription extends AudioSegmentRef {
  campaignId: string;
  sessionId: string;
  runId: string;
  jobId: string;
  // The run is held, or was until an ordinary failure (its hold's time is
  // kept), so a clip that transcribes should clear that
  // (clearProcessingRunWait).
  runWaiting: boolean;
  // When the run's wait began, so work held through a long outage can give up.
  runWaitingSince: Date | null;
}

// Before a transaction changes a clip and then its run: the run first, the
// order deleting the session takes them in (AGENTS.md).
export async function lockRun(tx: DatabaseTransaction, runId: string): Promise<void> {
  await tx
    .select({ id: processingRuns.id })
    .from(processingRuns)
    .where(eq(processingRuns.id, runId))
    .for("update");
}

export async function claimSegmentForTranscription(
  jobId: string,
  runId: string,
  sessionId: string,
  segmentId: string,
): Promise<SegmentForTranscription | null> {
  const activeRun = db
    .select({ id: processingRuns.id })
    .from(processingRuns)
    .innerJoin(sessions, eq(processingRuns.sessionId, sessions.id))
    .where(
      and(
        eq(processingRuns.id, runId),
        eq(processingRuns.sessionId, sessionId),
        eq(sessions.activeRunId, runId),
        inArray(processingRuns.status, ["recording", "transcribing"]),
      ),
    );
  const [row] = await db
    .update(sessionSegments)
    .set({ transcriptionStatus: "processing", error: null, updatedAt: new Date() })
    .where(
      and(
        eq(sessionSegments.sessionId, sessionId),
        eq(sessionSegments.segmentId, segmentId),
        eq(sessionSegments.transcriptionRunId, runId),
        eq(sessionSegments.transcriptionJobId, jobId),
        eq(sessionSegments.audioStatus, "ready"),
        inArray(sessionSegments.transcriptionStatus, ["pending", "processing"]),
        exists(activeRun),
      ),
    )
    .returning({
      audioObjectKey: sessionSegments.audioObjectKey,
      timestamp: sessionSegments.recordedAt,
      userId: sessionSegments.userId,
      username: sessionSegments.username,
      campaignId: sql<string>`(select ${sessions.campaignId} from ${sessions} where ${sessions.id} = ${sessionSegments.sessionId})`,
      runWaiting: sql<boolean>`exists (select 1 from ${processingRuns} where ${processingRuns.id} = ${runId} and ${processingRuns.waitingSince} is not null)`,
      runWaitingSince:
        sql<Date | null>`(select ${processingRuns.waitingSince} from ${processingRuns} where ${processingRuns.id} = ${runId})`.mapWith(
          processingRuns.waitingSince,
        ),
    });

  if (!row) return null;
  return {
    campaignId: row.campaignId,
    sessionId,
    runId,
    jobId,
    runWaiting: Boolean(row.runWaiting),
    runWaitingSince: row.runWaitingSince ?? null,
    segmentId,
    audioObjectKey: row.audioObjectKey,
    timestamp: row.timestamp,
    userId: row.userId,
    ...(row.username ? { username: row.username } : {}),
  };
}

// A null transcript means that no speech was heard. One clip can't tell real
// silence from a provider that hears nothing, so a clip that had text keeps it
// until its run is decided (settleSilentClips), with HEARD_NOTHING_MESSAGE as
// its error. So does one that lost its text before, as the published transcript
// may still have its line (getPublishedLinesToKeep).
export async function completeSegmentTranscription(
  jobId: string,
  runId: string,
  sessionId: string,
  segmentId: string,
  transcript: TranscriptSegment | null,
): Promise<void> {
  await startJobQueue();
  await db.transaction(async (tx) => {
    await lockRun(tx, runId);
    const completed = await tx
      .update(sessionSegments)
      .set({
        transcriptionStatus: "completed",
        ...(transcript
          ? { transcript, error: null }
          : {
              error: sql`case when ${sessionSegments.transcript} is not null
                or (${sessionSegments.transcribedAt} is null and exists (
                  select 1 from ${sessionArtifacts}
                  where ${sessionArtifacts.sessionId} = ${sessionSegments.sessionId}
                    and ${sessionArtifacts.kind} = 'transcript' and ${sessionArtifacts.isCurrent}))
                then ${HEARD_NOTHING_MESSAGE} end`,
            }),
        transcribedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(sessionSegments.sessionId, sessionId),
          eq(sessionSegments.segmentId, segmentId),
          eq(sessionSegments.transcriptionRunId, runId),
          eq(sessionSegments.transcriptionJobId, jobId),
          eq(sessionSegments.transcriptionStatus, "processing"),
        ),
      )
      .returning({ segmentId: sessionSegments.segmentId });
    if (completed.length > 0) await advanceTranscriptionBarrier(tx, runId);
  });
}

// Whether the clip in scope still has what an earlier transcription heard: its
// text stays on it while it is transcribed again, until the new text is
// stored. A clip that heard nothing has no text; that one keeps transcribed_at,
// unless nobody decided that it is silent (undecidedWithoutText).
function hasEarlierResult(): SQL<boolean> {
  const seg = sessionSegments;
  return sql<boolean>`((${seg.transcriptionStatus} is not distinct from 'completed'
      and not ${undecidedWithoutText()})
    or ${seg.transcript} is not null
    or (${seg.transcriptionStatus} in ('pending', 'processing') and ${seg.transcribedAt} is not null))`;
}

// Whether the clip in scope has no text and its provider heard nothing, while
// its run got no words out of any clip: it may be silent, or have lost its text
// before (completeSegmentTranscription).
function undecidedWithoutText(): SQL<boolean> {
  const seg = sessionSegments;
  return sql<boolean>`(${seg.transcriptionStatus} is not distinct from 'completed'
    and ${seg.transcript} is null
    and coalesce(${seg.error} in (${HEARD_NOTHING_MESSAGE}, ${HEARD_NOTHING_BEFORE_MESSAGE}), false))`;
}

// Whether the run the clip in scope is in got words out of any clip of the
// session, so its provider works.
function runHeardWords(sessionId: string): SQL<boolean> {
  return sql<boolean>`${sessionSegments.transcriptionRunId} in (
    select "own"."transcription_run_id" from ${sessionSegments} "own"
    where "own"."session_id" = ${sessionId} and "own"."transcription_job_id" is not null
      and "own"."transcription_status" = 'completed' and "own"."transcript" is not null
      and "own"."error" is null)`;
}

// The error of a finished clip that another run takes over. That run clears the
// job ids runHeardWords reads, so what it says is kept in the error. A clip whose
// text older code cleared has no time either: it is undecided too, so that it
// keeps its published line (undecidedWithoutText).
function errorTakenOver(sessionId: string): SQL {
  const { error, transcript, transcribedAt } = sessionSegments;
  return sql`case when ${error} = ${HEARD_NOTHING_MESSAGE} and ${runHeardWords(sessionId)}
      or ${error} is null and ${transcript} is null and ${transcribedAt} is null
    then ${HEARD_NOTHING_BEFORE_MESSAGE} else ${error} end`;
}

// transcribed_at for a clip that is transcribed again: the mark
// hasEarlierResult reads, or nothing.
function earlierTranscribedAt(): SQL {
  return sql`case when ${hasEarlierResult()}
    then coalesce(${sessionSegments.transcribedAt}, now() at time zone 'UTC') end`;
}

// A clip Whisper gives up on is a gap, unless it was transcribed before: then
// it keeps that result, completed, with why it has no newer one as its error.
// Nothing else leaves an error on a completed clip (countKeptTexts).
export async function failSegmentTranscription(
  jobId: string,
  runId: string,
  sessionId: string,
  segmentId: string,
  message: string,
): Promise<void> {
  await startJobQueue();
  await db.transaction(async (tx) => {
    await lockRun(tx, runId);
    const failed = await tx
      .update(sessionSegments)
      .set({
        transcriptionStatus: sql`case when ${hasEarlierResult()} then 'completed' else 'failed' end`,
        transcribedAt: new Date(),
        error: message,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(sessionSegments.sessionId, sessionId),
          eq(sessionSegments.segmentId, segmentId),
          eq(sessionSegments.transcriptionRunId, runId),
          eq(sessionSegments.transcriptionJobId, jobId),
          inArray(sessionSegments.transcriptionStatus, ["pending", "processing"]),
        ),
      )
      .returning({ segmentId: sessionSegments.segmentId });
    if (failed.length > 0) await advanceTranscriptionBarrier(tx, runId);
  });
}

// Puts a claimed clip back to pending under a new job that starts after a
// delay, because the AI settings stop it from being transcribed (no model, or
// one that cannot transcribe audio). Unlike a retry this spends none of the
// job's attempts, so the clip waits as long as the settings stay wrong and is
// transcribed once they are fixed. The run records why it is waiting for the
// session page. A redelivered job finds the clip moved to the new job and
// does nothing. Returns null when the clip is no longer this job's, else
// whether this clip began the run's wait.
export async function waitSegmentTranscription(
  jobId: string,
  runId: string,
  sessionId: string,
  segmentId: string,
  reason: HoldReason,
  message: string,
  delaySeconds: number,
  slowHolds?: number,
): Promise<WaitResult> {
  await startJobQueue();
  const nextJobId = waitingSegmentJobId(jobId);
  return db.transaction(async (tx) => {
    await lockRun(tx, runId);
    const moved = await tx
      .update(sessionSegments)
      .set({
        // Pending with the hold's message is what marks a clip as held:
        // interruptProcessingRunWait (run-waiting.ts) keeps the run held
        // while another clip looks like this, and a claim clears the error.
        transcriptionStatus: "pending",
        transcriptionJobId: nextJobId,
        error: message,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(sessionSegments.sessionId, sessionId),
          eq(sessionSegments.segmentId, segmentId),
          eq(sessionSegments.transcriptionRunId, runId),
          eq(sessionSegments.transcriptionJobId, jobId),
          inArray(sessionSegments.transcriptionStatus, ["pending", "processing"]),
        ),
      )
      .returning({ segmentId: sessionSegments.segmentId });
    if (moved.length === 0) return null;
    const result = await markProcessingRunWaiting(tx, runId, reason, message);
    await enqueueJob(
      tx,
      JOB_QUEUES.transcribeSegment,
      { jobId: nextJobId, sessionId, runId, segmentId, ...(slowHolds ? { slowHolds } : {}) },
      nextJobId,
      delaySeconds,
    );
    return result;
  });
}

// Kept on a run none of whose clips could be transcribed, or only ones without
// speech while others are missing (failRunWithoutSpeech).
const NO_CLIP_MESSAGE = "No clip could be transcribed";

// The error of a clip whose audio storage doesn't have, though its bucket is
// there. Nothing says why, and it may be back at the next try, so no clip is
// left out of one for this.
const CLIP_AUDIO_NOT_FOUND = "Libby couldn't find this clip's audio";

export function clipAudioNotFound(bucket: string): string {
  return `${CLIP_AUDIO_NOT_FOUND}: it isn't in the bucket "${bucket}"`;
}

// The same once the clip is older than AUDIO_KEEP_DAYS: a rule on the bucket
// deleted it, as expected. It isn't final either, since the bucket may keep
// deleted files for a while, or be the wrong one.
const CLIP_AUDIO_EXPIRED = "Libby no longer has this clip's audio";
const expired = (what: string, bucket: string, days: number) =>
  `${what}: it was older than ${keepDaysText(days)} and isn't in the bucket "${bucket}"`;

export function clipAudioExpired(bucket: string, days: number): string {
  return expired(CLIP_AUDIO_EXPIRED, bucket, days);
}

// The error of a run all of whose audio has expired. The web app's
// session-failure.ts reads it.
export function sessionAudioExpired(bucket: string, days: number): string {
  return expired(SESSION_AUDIO_EXPIRED, bucket, days);
}

// Which of the two a clip gets when storage says it doesn't have its audio.
export async function describeMissingClipAudio(
  sessionId: string,
  segmentId: string,
  bucket: string,
): Promise<string> {
  const { days } = audioLimit();
  if (days === null) return clipAudioNotFound(bucket);
  const [clip] = await db
    .select({ storedAt: clipStoredSql() })
    .from(sessionSegments)
    .innerJoin(sessions, eq(sessions.id, sessionSegments.sessionId))
    .where(and(eq(sessionSegments.sessionId, sessionId), eq(sessionSegments.segmentId, segmentId)));
  return clip && hasExpired(clip.storedAt, days)
    ? clipAudioExpired(bucket, days)
    : clipAudioNotFound(bucket);
}

// Whether the clip in scope has either error, whether it is the second, and the
// bucket it names.
export function clipAudioNotFoundSql(): SQL<boolean> {
  return sql<boolean>`(coalesce(starts_with(${sessionSegments.error}, ${CLIP_AUDIO_NOT_FOUND}), false)
    or ${clipAudioExpiredSql()})`;
}

export function clipAudioExpiredSql(): SQL<boolean> {
  return sql<boolean>`coalesce(starts_with(${sessionSegments.error}, ${CLIP_AUDIO_EXPIRED}), false)`;
}

export function audioBucketSql(): SQL<string | null> {
  return sql<string | null>`substring(${sessionSegments.error} from 'in the bucket "([^"]*)"')`;
}

// Why a run got nothing out of its clips: their audio wasn't there, for every
// one it couldn't transcribe, or anything else. The web app's
// session-failure.ts knows both.
function noClipMessage(errors: (string | null)[]): string {
  const own = errors.map((error) => error?.replace(NO_LINE_TO_KEEP, ""));
  const unexplained = own.find((error) => error?.startsWith(CLIP_AUDIO_NOT_FOUND));
  const rest = own.filter((error) => !error?.startsWith(CLIP_AUDIO_NOT_FOUND));
  if (own.length === 0 || !rest.every((error) => error?.startsWith(CLIP_AUDIO_EXPIRED))) {
    return NO_CLIP_MESSAGE;
  }
  // One clip that shouldn't be missing yet is worth an admin's look.
  return unexplained
    ? unexplained.replace(CLIP_AUDIO_NOT_FOUND, "Libby couldn't find this session's audio")
    : own[0]!.replace(CLIP_AUDIO_EXPIRED, SESSION_AUDIO_EXPIRED);
}

// Ends the error of a clip without text in a run that puts together a transcript
// whose stored file is damaged or gone: it has no line of the clip to give back,
// so the file isn't read for it. What the error said before stays true.
const NO_LINE_TO_KEEP = " (it had no line in the damaged transcript)";

// The error of a clip that kept its text although its last transcription
// heard no speech.
const HEARD_NOTHING_MESSAGE = "The transcription service heard no speech in this clip";

// The same once a later try got words out of another clip: the service works
// again, so admins needn't hear of it (countKeptTexts).
const HEARD_NOTHING_BEFORE_MESSAGE =
  "The transcription service heard no speech in this clip while it heard none in any";

// Gives a run that only puts a transcript together again every saved clip of
// its session. Nothing transcribes for it, so a clip whose new transcription
// never came keeps its earlier one, and one without any is a gap, unless the
// published transcript has its line (getPublishedLinesToKeep). A job left from
// an earlier run then matches nothing, and no clip keeps a job id, which would
// mean that this run transcribed it. The caller holds the run.
export async function takeOverClips(
  tx: DatabaseTransaction,
  sessionId: string,
  runId: string,
): Promise<void> {
  await noteGapsBeforeRun(tx, sessionId);
  const completed = sql`${sessionSegments.transcriptionStatus} is not distinct from 'completed'`;
  const heard = hasEarlierResult();
  await tx
    .update(sessionSegments)
    .set({
      transcriptionRunId: runId,
      transcriptionStatus: sql`case when ${completed} or ${heard} then 'completed' else 'failed' end`,
      transcriptionJobId: null,
      error: sql`case when ${completed} then ${errorTakenOver(sessionId)}
        else coalesce(replace(${sessionSegments.error}, ${NO_LINE_TO_KEEP}, ''), ${NEVER_TRANSCRIBED_MESSAGE}) end`,
      updatedAt: new Date(),
    })
    .where(and(eq(sessionSegments.sessionId, sessionId), eq(sessionSegments.audioStatus, "ready")));
}

const NEVER_TRANSCRIBED_MESSAGE = "An earlier transcription stopped before this clip";

// Frees a run waiting for clips that nothing transcribes: clips of an earlier
// run, which a run started for new names used to leave there. It takes them
// over once none of its own is still on its way. Says whether it did: such a
// run may go on with only published lines.
export async function takeOverClipsLeftBehind(
  tx: DatabaseTransaction,
  runId: string,
): Promise<boolean> {
  await lockRun(tx, runId);
  const [run] = await tx
    .select({ sessionId: processingRuns.sessionId })
    .from(processingRuns)
    .innerJoin(sessions, eq(sessions.activeRunId, processingRuns.id))
    .where(
      and(
        eq(processingRuns.id, runId),
        eq(processingRuns.status, "transcribing"),
        eq(processingRuns.kind, "retranscription"),
        sql`exists (
          select 1 from ${sessionArtifacts} where ${sessionArtifacts.sessionId} = ${sessions.id}
            and ${sessionArtifacts.kind} = 'transcript' and ${sessionArtifacts.isCurrent}
        )`,
        sql`exists (
          select 1 from ${sessionSegments} where ${sessionSegments.sessionId} = ${sessions.id}
            and ${sessionSegments.audioStatus} = 'ready'
            and ${sessionSegments.transcriptionRunId} is distinct from ${processingRuns.id}
        )`,
        sql`not exists (
          select 1 from ${sessionSegments} where ${sessionSegments.sessionId} = ${sessions.id}
            and (${sessionSegments.audioStatus} = 'recording'
              or (${sessionSegments.audioStatus} = 'ready'
                and ${sessionSegments.transcriptionRunId} = ${processingRuns.id}
                and ${sessionSegments.transcriptionStatus} in ('pending', 'processing')))
        )`,
      ),
    );
  if (!run) return false;
  await takeOverClips(tx, run.sessionId, runId);
  return true;
}

// With `hasPublishedLines` a run without a single transcribed clip goes on
// too: the published transcript still has lines to put together. When the clips
// a run transcribed gave it nothing new (gotNothingNew), a finished session
// keeps the results it has rather than have them written again from the same
// text. One that never finished goes on with that text.
export async function advanceTranscriptionBarrier(
  tx: DatabaseTransaction,
  runId: string,
  { hasPublishedLines = false }: { hasPublishedLines?: boolean } = {},
): Promise<boolean> {
  const [run] = await tx
    .select({ sessionId: processingRuns.sessionId, status: processingRuns.status })
    .from(processingRuns)
    .where(eq(processingRuns.id, runId))
    .for("update");
  if (!run || run.status !== "transcribing") return false;

  const segments = await tx
    .select({
      audioStatus: sessionSegments.audioStatus,
      transcriptionRunId: sessionSegments.transcriptionRunId,
      transcriptionStatus: sessionSegments.transcriptionStatus,
      ownJob: sql<boolean>`${sessionSegments.transcriptionJobId} is not null`,
      hasText: sql<boolean>`${sessionSegments.transcript} is not null`,
      error: sessionSegments.error,
      isPublished: sql<boolean>`coalesce(${sessionSegments.transcribedAt} <= (
        select ${sessionArtifacts.createdAt} from ${sessionArtifacts}
        where ${sessionArtifacts.sessionId} = ${run.sessionId}
          and ${sessionArtifacts.kind} = 'transcript' and ${sessionArtifacts.isCurrent}
      ), false)`,
    })
    .from(sessionSegments)
    .where(eq(sessionSegments.sessionId, run.sessionId));

  let barrier = evaluateTranscriptionBarrier(runId, segments);
  if (barrier === "waiting") return false;
  const clips = segments.filter((clip) => clip.audioStatus === "ready");
  await settleSilentClips(tx, runId, clips);
  if (
    barrier === "ready" &&
    (await hasFinished(tx, run.sessionId)) &&
    ((await gotNothingNew(tx, run.sessionId, clips)) ||
      (await tracksGaveNothing(tx, run.sessionId, runId, clips)))
  ) {
    barrier = "failed";
  }
  if (barrier === "failed" && !hasPublishedLines && !(await everyoneLeftOut(tx, run.sessionId))) {
    const own = clips.filter((clip) => clip.ownJob);
    const message = noClipMessage((own.length > 0 ? own : clips).map((clip) => clip.error));
    await rejoinWorldAfter(tx, runId, () => failRun(tx, runId, message));
    return false;
  }
  if (await speakersPending(tx, run.sessionId)) return false;

  const claimed = await tx
    .update(processingRuns)
    // No clip is left to wait for billing; the recap steps check it again.
    .set({ status: "aggregating", billingWaitingSince: null, updatedAt: new Date() })
    .where(and(eq(processingRuns.id, runId), eq(processingRuns.status, "transcribing")))
    .returning({ id: processingRuns.id });
  if (!claimed[0]) return false;
  // A clip given up on leaves its hold, long over its limit.
  await endStorageHold(runId, tx);

  await enqueueJob(tx, JOB_QUEUES.advanceProcessingRun, { runId }, runId);
  return true;
}

interface TerminalClip {
  transcriptionStatus: string | null;
  // Transcribed by this run: a clip it only took over has no job.
  ownJob: boolean;
  hasText: boolean;
  error: string | null;
  // From before the transcript people read was made.
  isPublished: boolean;
}

// Its words are news to the session: this run got them, or an earlier one that
// failed before it published them.
function hasNewText(clip: TerminalClip): boolean {
  const { transcriptionStatus, hasText, error, ownJob, isPublished } = clip;
  return (
    transcriptionStatus === "completed" && hasText && error === null && (ownJob || !isPublished)
  );
}

// Decides about the clips in which the run heard nothing although they had
// text, once every clip is terminal. If it got words out of any clip, the
// provider works and those clips are silent. If not, they keep their text.
// Clips it took over from an earlier run say nothing about its provider, and
// keep what they have.
async function settleSilentClips(
  tx: DatabaseTransaction,
  runId: string,
  clips: TerminalClip[],
): Promise<void> {
  const own = clips.filter((clip) => clip.ownJob);
  if (!own.some((clip) => clip.error === HEARD_NOTHING_MESSAGE)) return;
  // Kept text counts as transcribed now, for the live page's cursor.
  const now = new Date();
  await tx
    .update(sessionSegments)
    .set(
      own.some(hasNewText)
        ? { transcript: null, error: null, updatedAt: now }
        : { transcribedAt: now, updatedAt: now },
    )
    .where(
      and(
        eq(sessionSegments.transcriptionRunId, runId),
        eq(sessionSegments.transcriptionStatus, "completed"),
        isNotNull(sessionSegments.transcriptionJobId),
        eq(sessionSegments.error, HEARD_NOTHING_MESSAGE),
      ),
    );
}

// Whether the clips a run transcribed gave a finished session nothing to write
// its results again from: each was given up on, or none has new words and one
// kept its text or the published transcript is all that has any. A few clips
// that never had text and are silent don't count, and neither does a run that
// transcribed none.
async function gotNothingNew(
  tx: DatabaseTransaction,
  sessionId: string,
  clips: TerminalClip[],
): Promise<boolean> {
  const own = clips.filter((clip) => clip.ownJob);
  if (own.length === 0 || clips.some(hasNewText)) return false;
  const heardNothing = own.some((clip) => clip.error === HEARD_NOTHING_MESSAGE && !clip.hasText);
  if (own.some((clip) => clip.hasText)) return true;
  // Words that an earlier run got and then failed to publish are worth writing.
  if (await hasUnpublishedText(sessionId, tx)) return false;
  if (!heardNothing && own.every((clip) => clip.error !== null)) return true;
  if (clips.some((clip) => clip.hasText)) return false;
  const [session] = await tx
    .select({ hasLines: transcriptHasLinesSql() })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  return session?.hasLines ?? false;
}

// The same for a run that was started only to cut players' tracks again, when
// storage still has none of them, or they can't be read or break ffmpeg. A clip may have text that
// an earlier run got and then failed to publish: that is worth writing.
async function tracksGaveNothing(
  tx: DatabaseTransaction,
  sessionId: string,
  runId: string,
  clips: TerminalClip[],
): Promise<boolean> {
  if (clips.some((clip) => clip.ownJob)) return false;
  const ofSession = eq(sessionSegments.sessionId, sessionId);
  const [track] = await tx
    .select({ segmentId: sessionSegments.segmentId })
    .from(sessionSegments)
    .where(
      and(
        ofSession,
        eq(sessionSegments.transcriptionRunId, runId),
        eq(sessionSegments.audioStatus, "failed"),
      ),
    )
    .limit(1);
  if (!track) return false;
  return !(await hasUnpublishedText(sessionId, tx));
}

// Whether a run of the session ever finished, so failRun leaves it done.
async function hasFinished(tx: DatabaseTransaction, sessionId: string): Promise<boolean> {
  const [done] = await tx
    .select({ id: processingRuns.id })
    .from(processingRuns)
    .where(and(eq(processingRuns.sessionId, sessionId), eq(processingRuns.status, "done")))
    .limit(1);
  return done !== undefined;
}

// Whether Who's who says that no voice of the session is part of the game.
// Then no clip is missed, and the session ends without a recap.
export async function everyoneLeftOut(
  tx: DatabaseTransaction,
  sessionId: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ leftOut: sql<boolean>`bool_and(${sessionSpeakers.ignored})` })
    .from(sessionSpeakers)
    .innerJoin(sessions, eq(sessions.id, sessionSpeakers.sessionId))
    .where(and(eq(sessions.id, sessionId), isNotNull(sessions.speakersConfirmedAt)));
  return row?.leftOut ?? false;
}

// A room recording's transcript waits for its speakers to be named, so a
// placeholder or wrong name never reaches the recap.
async function speakersPending(tx: DatabaseTransaction, sessionId: string): Promise<boolean> {
  const [session] = await tx
    .select({ pending: speakersPendingSql() })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  return session?.pending ?? false;
}

// speakersPending as SQL, for the session in scope as sessions: the
// barrier holds its run until Who's who names the voices.
export function speakersPendingSql(): SQL<boolean> {
  return sql<boolean>`(${sessions.source} = 'room' and ${sessions.speakersConfirmedAt} is null)`;
}

// Whether the run in scope as processing_runs, of the session in scope as
// sessions, still waits on a clip: evaluateTranscriptionBarrier saying
// "waiting", as SQL. A clip still recording, or saved but not yet completed
// or given up on (a gap) in this run, holds it; lost audio is a gap.
export function barrierWaitingOnClipsSql(): SQL<boolean> {
  const seg = sessionSegments;
  return sql<boolean>`exists (
    select 1 from ${seg}
    where ${seg.sessionId} = ${sessions.id}
      and (${seg.audioStatus} = 'recording'
        or (${seg.audioStatus} = 'ready' and not coalesce(
          ${seg.transcriptionRunId} = ${processingRuns.id}
            and ${seg.transcriptionStatus} in ('completed', 'failed'), false)))
  )`;
}

export async function getSpeakerAssignments(sessionId: string): Promise<SpeakerAssignment[]> {
  return db
    .select({
      label: sessionSpeakers.label,
      userId: sessionSpeakers.userId,
      username: users.username,
      guestName: sessionSpeakers.guestName,
      ignored: sessionSpeakers.ignored,
    })
    .from(sessionSpeakers)
    .leftJoin(users, eq(sessionSpeakers.userId, users.id))
    .where(eq(sessionSpeakers.sessionId, sessionId));
}

export async function claimAggregationIfReady(runId: string): Promise<boolean> {
  await startJobQueue();
  return db.transaction((tx) => advanceTranscriptionBarrier(tx, runId));
}

export interface PublishedLinesToKeep {
  artifact: SessionArtifactRef;
  segmentIds: string[];
}

// The clips this run has no transcription of, and the published transcript,
// which may still have their lines: a later re-transcription lost them. One in
// which a provider heard nothing is among them while nobody decided that it is
// silent; without a line it stays silent rather than become a gap. Null
// when there are none, or nothing is published.
export async function getPublishedLinesToKeep(runId: string): Promise<PublishedLinesToKeep | null> {
  const rows = await db
    .select({ segmentId: sessionSegments.segmentId, artifact: sessionArtifacts })
    .from(sessionSegments)
    .innerJoin(
      sessionArtifacts,
      and(
        eq(sessionArtifacts.sessionId, sessionSegments.sessionId),
        eq(sessionArtifacts.kind, "transcript"),
        eq(sessionArtifacts.isCurrent, true),
      ),
    )
    .where(
      and(
        eq(sessionSegments.transcriptionRunId, runId),
        eq(sessionSegments.audioStatus, "ready"),
        withoutTranscription(),
      ),
    );
  if (!rows[0]) return null;
  const { id, kind, bucket, objectKey, contentType, formatVersion, byteSize, sha256 } =
    rows[0].artifact;
  return {
    artifact: { id, kind, bucket, objectKey, contentType, formatVersion, byteSize, sha256 },
    segmentIds: rows.map((row) => row.segmentId),
  };
}

function withoutTranscription(): SQL | undefined {
  return or(
    and(
      eq(sessionSegments.transcriptionStatus, "failed"),
      sql`right(${sessionSegments.error}, ${NO_LINE_TO_KEEP.length}) is distinct from ${NO_LINE_TO_KEEP}`,
    ),
    undecidedWithoutText(),
  );
}

// Gives clips their published lines back as their transcription, under the
// voice the clip has, so names go on as on any other. Only a clip without a
// transcription takes one: its own wins, also one that is silent. Why the clip
// was given up on stays, as in failSegmentTranscription.
export async function keepPublishedLines(runId: string, lines: TranscriptSegment[]): Promise<void> {
  for (let start = 0; start < lines.length; start += 500) {
    const now = new Date();
    await db
      .update(sessionSegments)
      .set({
        transcript: sql`jsonb_strip_nulls(jsonb_build_object('username', ${sessionSegments.username}))
          || (line.value - 'username') || jsonb_build_object('userId', ${sessionSegments.userId})`,
        transcriptionStatus: "completed",
        transcribedAt: now,
        updatedAt: now,
      })
      .from(
        sql`jsonb_array_elements(${JSON.stringify(lines.slice(start, start + 500))}::text::jsonb) as line(value)`,
      )
      .where(
        and(
          eq(sessionSegments.transcriptionRunId, runId),
          sql`${sessionSegments.segmentId} = line.value->>'segmentId'`,
          eq(sessionSegments.audioStatus, "ready"),
          withoutTranscription(),
        ),
      );
  }
}

// A run's transcribed clips in order, with a room recording's confirmed
// speaker names in place of its "speaker:N" placeholders.
export async function getTranscriptSegments(runId: string): Promise<TranscriptSegment[]> {
  const [rows, [run]] = await Promise.all([
    db
      .select({ transcript: sessionSegments.transcript })
      .from(sessionSegments)
      .where(
        and(
          eq(sessionSegments.transcriptionRunId, runId),
          eq(sessionSegments.transcriptionStatus, "completed"),
        ),
      ),
    db
      .select({ sessionId: processingRuns.sessionId })
      .from(processingRuns)
      .where(eq(processingRuns.id, runId)),
  ]);
  const segments = rows
    .map((row) => row.transcript)
    .filter((segment): segment is TranscriptSegment => segment !== null)
    .toSorted((a, b) => a.timestamp.localeCompare(b.timestamp));
  const speakers = run ? await getSpeakerAssignments(run.sessionId) : [];
  return speakers.length > 0 ? applySpeakerAssignments(segments, speakers) : segments;
}

// Whether a run's transcript would have lines if it were put together now:
// getTranscriptSegments finding any, for the transaction that ends the run.
export async function hasLinesNow(tx: DatabaseTransaction, runId: string): Promise<boolean> {
  const [row] = await tx
    .select({ segmentId: sessionSegments.segmentId })
    .from(sessionSegments)
    .leftJoin(
      sessionSpeakers,
      and(
        eq(sessionSpeakers.sessionId, sessionSegments.sessionId),
        eq(sessionSpeakers.label, sessionSegments.userId),
      ),
    )
    .where(
      and(
        eq(sessionSegments.transcriptionRunId, runId),
        eq(sessionSegments.transcriptionStatus, "completed"),
        isNotNull(sessionSegments.transcript),
        sql`${sessionSpeakers.ignored} is not true`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

// Whether any clip of a run has a line, also of a voice that was left out.
export async function hasTranscribedLines(
  runId: string,
  tx: DatabaseTransaction | typeof db = db,
): Promise<boolean> {
  const [row] = await tx
    .select({ segmentId: sessionSegments.segmentId })
    .from(sessionSegments)
    .where(
      and(
        eq(sessionSegments.transcriptionRunId, runId),
        eq(sessionSegments.transcriptionStatus, "completed"),
        isNotNull(sessionSegments.transcript),
      ),
    )
    .limit(1);
  return row !== undefined;
}

// Clips of a run that will never be transcribed, in recording order: their
// audio was never saved, or Whisper gave up on them.
export async function getTranscriptGaps(
  sessionId: string,
  runId: string,
): Promise<TranscriptGap[]> {
  const [rows, speakers] = await Promise.all([
    db
      .select({
        segmentId: sessionSegments.segmentId,
        userId: sessionSegments.userId,
        username: sessionSegments.username,
        start: sessionSegments.recordedAt,
        end: sessionSegments.endedAt,
        audioMissing: sql<boolean>`${sessionSegments.audioStatus} = 'failed' or ${clipAudioNotFoundSql()}`,
      })
      .from(sessionSegments)
      .where(
        and(
          eq(sessionSegments.sessionId, sessionId),
          or(
            eq(sessionSegments.audioStatus, "failed"),
            and(
              eq(sessionSegments.audioStatus, "ready"),
              eq(sessionSegments.transcriptionRunId, runId),
              eq(sessionSegments.transcriptionStatus, "failed"),
            ),
          ),
        ),
      ),
    getSpeakerAssignments(sessionId),
  ]);
  const gaps = rows
    .map((row) => ({
      segmentId: row.segmentId,
      userId: row.userId,
      ...(row.username ? { username: row.username } : {}),
      start: row.start,
      ...(row.end ? { end: row.end } : {}),
      reason: row.audioMissing ? ("audio_missing" as const) : ("transcription_failed" as const),
    }))
    .toSorted((a, b) => a.start.localeCompare(b.start));
  // A room recording's gaps carry the confirmed names too; a voice that is
  // not part of the game leaves no gap.
  return speakers.length > 0 ? applySpeakerAssignments(gaps, speakers) : gaps;
}

// The clips of a session that a run's transcript has no words of, as it is put
// together (getTranscriptSegments). The run transcribed all others, or found them
// silent.
export async function clipsLeftOut(
  tx: DatabaseTransaction,
  sessionId: string,
  runId: string,
): Promise<string[]> {
  const rows = await tx
    .select({ segmentId: sessionSegments.segmentId })
    .from(sessionSegments)
    .where(
      and(
        eq(sessionSegments.sessionId, sessionId),
        inArray(sessionSegments.audioStatus, ["recording", "ready", "failed"]),
        sql`(${sessionSegments.transcriptionRunId} = ${runId}
          and ${sessionSegments.audioStatus} = 'ready'
          and ${sessionSegments.transcriptionStatus} = 'completed') is not true`,
      ),
    )
    .orderBy(sessionSegments.segmentId);
  return rows.map(({ segmentId }) => segmentId);
}

// Before a run takes the session's clips over: the gaps of a published transcript
// from before they were noted, while each clip still is as the run that made it
// left it. If a clip isn't, only the transcript's file tells (noteTranscriptGaps).
async function noteGapsBeforeRun(tx: DatabaseTransaction, sessionId: string): Promise<void> {
  const a = sessionArtifacts;
  const [transcript] = await tx
    .select({ id: a.id, runId: a.generatedByRunId })
    .from(a)
    .where(
      and(
        eq(a.sessionId, sessionId),
        eq(a.kind, "transcript"),
        eq(a.isCurrent, true),
        isNull(a.gapSegmentIds),
        sql`not exists (
          select 1 from ${sessionSegments}
          where ${sessionSegments.sessionId} = ${sessionId}
            and ${sessionSegments.audioStatus} in ('ready', 'recording')
            and ${sessionSegments.transcriptionRunId} is distinct from ${a.generatedByRunId}
        )`,
      ),
    );
  if (!transcript?.runId) return;
  await tx
    .update(a)
    .set({ gapSegmentIds: await clipsLeftOut(tx, sessionId, transcript.runId) })
    .where(and(eq(a.id, transcript.id), isNull(a.gapSegmentIds)));
}

// Whether the clip in scope is a gap in the published transcript in scope as
// session_artifacts: people can't read there what was said in it. Its audio was
// lost, or that transcript was made without it (gap_segment_ids), or it came in
// later, as clips cut from a track do. It stays a gap until its words are
// published, whatever a later run did with it: that run may have failed. It
// ends too when a later run finds that nobody speaks in it. Clips only a later
// re-transcription lost still have their lines, and a voice that is not part of
// the game leaves no gap.
//
// A transcript whose file the worker hasn't read yet (noteTranscriptGaps) is
// judged by what became of the clip, which misses one that a later run took.
export function publishedGapSql(): SQL<boolean> {
  const seg = sessionSegments;
  const a = sessionArtifacts;
  return sql<boolean>`((case
      when ${seg.audioStatus} = 'failed' then true
      when ${a.id} is null or ${seg.audioStatus} not in ('ready', 'recording') then false
      when ${a.gapSegmentIds} is not null then
        (${seg.segmentId} = any(${a.gapSegmentIds}) or ${seg.createdAt} > ${a.createdAt})
        and not (${seg.transcriptionStatus} is not distinct from 'completed'
          and ${seg.transcript} is null and not ${undecidedWithoutText()})
      else ${seg.audioStatus} = 'ready' and ${seg.transcriptionStatus} = 'failed'
        and (${seg.transcriptionRunId} = ${a.generatedByRunId}
          or ${seg.transcribedAt} <= ${a.createdAt}
          or ${seg.error} = ${LATE_CLIP_MESSAGE})
    end)
    and not exists (
      select 1 from ${sessionSpeakers}
      where ${sessionSpeakers.sessionId} = ${seg.sessionId}
        and ${sessionSpeakers.label} = ${seg.userId} and ${sessionSpeakers.ignored}
    ))`;
}

// Whether the published transcript in scope as session_artifacts has any gap
// (publishedGapSql). The badge asks this about every finished session on every page
// an admin opens, so it reads only the clips that could be one, each kind by an index
// of its own: those that failed (session_segments_gaps_idx), those that the transcript
// was made without, and those that came in later (session_segments_created_idx). A
// clip that publishedGapSql counts must be of one of these kinds.
export function hasPublishedGapSql(): SQL<boolean> {
  const seg = sessionSegments;
  const a = sessionArtifacts;
  const among = (clips: SQL) => sql`exists (
    select 1 from ${seg}
    where ${seg.sessionId} = ${a.sessionId} and ${clips} and ${publishedGapSql()}
  )`;
  return sql<boolean>`(
    ${among(sql`(${seg.audioStatus} = 'failed' or ${seg.transcriptionStatus} = 'failed')`)}
    or ${among(sql`${seg.segmentId} = any(${a.gapSegmentIds})`)}
    or ${among(sql`${seg.createdAt} > ${a.createdAt}`)}
  )`;
}

// Whether the clip in scope has text that people can't read in the published
// transcript in scope as session_artifacts: a run got it, but failed before it was
// published. That is any text of a gap, and new words for a clip that has a line
// there. Text that a clip only kept, since its last transcription gave none, is no
// news then: a broken service must not have the same recap written again. Where the
// transcript's gaps aren't known yet nobody can tell, so it counts.
export function unpublishedTextSql(): SQL<boolean> {
  const seg = sessionSegments;
  const a = sessionArtifacts;
  return sql<boolean>`coalesce(${seg.audioStatus} = 'ready' and ${seg.transcript} is not null
    and (${publishedGapSql()} or (${seg.transcribedAt} > ${a.createdAt}
      and (${a.gapSegmentIds} is null or ${seg.error} is null))), false)`;
}

// Whether the clip in scope, a gap (publishedGapSql), has text by now: Libby
// transcribed it, but the run that did failed before it was published.
export function gapWithTextSql(): SQL<boolean> {
  const seg = sessionSegments;
  return sql<boolean>`(${seg.audioStatus} = 'ready' and ${seg.transcript} is not null)`;
}

// Published transcripts whose gaps nobody noted, from before gap_segment_ids: a
// later run may hide one.
export async function listTranscriptsWithoutGaps(
  limit: number,
  after?: string,
): Promise<SessionArtifactRef[]> {
  const a = sessionArtifacts;
  return db
    .select({
      id: a.id,
      kind: a.kind,
      bucket: a.bucket,
      objectKey: a.objectKey,
      contentType: a.contentType,
      formatVersion: a.formatVersion,
      byteSize: a.byteSize,
      sha256: a.sha256,
    })
    .from(a)
    .where(
      and(
        eq(a.kind, "transcript"),
        eq(a.isCurrent, true),
        isNull(a.gapSegmentIds),
        after === undefined ? undefined : gt(a.id, after),
      ),
    )
    .orderBy(a.id)
    .limit(limit);
}

// What the file of such a transcript says about its gaps. Older files say nothing,
// so what counts as a gap until now stays one. Noted once: another worker that
// read the same file changes nothing.
export async function noteTranscriptGaps(artifactId: string, segmentIds: string[]): Promise<void> {
  const seg = sessionSegments;
  await db
    .update(sessionArtifacts)
    .set({
      gapSegmentIds: sql`array(
        select ${seg.segmentId} from ${seg}
        where ${seg.sessionId} = ${sessionArtifacts.sessionId}
          and (${segmentIds.length > 0 ? inArray(seg.segmentId, segmentIds) : sql`false`}
            or ${publishedGapSql()})
        order by 1)`,
    })
    .where(and(eq(sessionArtifacts.id, artifactId), isNull(sessionArtifacts.gapSegmentIds)));
}

// Whether any clip has: then another run is worth it, whatever audio is gone.
export async function hasUnpublishedText(
  sessionId: string,
  tx: DatabaseTransaction | typeof db = db,
): Promise<boolean> {
  const [unpublished] = await tx
    .select({ segmentId: sessionSegments.segmentId })
    .from(sessionSegments)
    .innerJoin(
      sessionArtifacts,
      and(
        eq(sessionArtifacts.sessionId, sessionSegments.sessionId),
        eq(sessionArtifacts.kind, "transcript"),
        eq(sessionArtifacts.isCurrent, true),
      ),
    )
    .where(and(eq(sessionSegments.sessionId, sessionId), unpublishedTextSql()))
    .limit(1);
  return unpublished !== undefined;
}

export interface SessionGapSummary extends TranscriptGapSummary {
  // The players' tracks that are gone from storage, which the clips and seconds
  // leave out.
  goneTracks: GoneTrack[];
  // How many tracks ffmpeg broke on, left out of the clips and seconds too.
  breakingTracks: number;
  // Those of the clips that Libby has transcribed since (gapWithTextSql).
  transcribed?: number;
  transcribedLength?: Pick<TranscriptGapSummary, "seconds" | "unknownLength">;
}

export interface GoneTrack {
  // The player's, null when it isn't known.
  username: string | null;
  // The same for each track of one player, and not who it is: a page gets this.
  player: string;
  // Something else of the player can still be in the transcript.
  hasMore: boolean;
}

// How much of a session's audio is missing from its transcript, for the
// session page.
export async function getTranscriptGapSummary(sessionId: string): Promise<SessionGapSummary> {
  const rows = await db
    .select({
      recordedAt: sessionSegments.recordedAt,
      endedAt: sessionSegments.endedAt,
      username: sessionSegments.username,
      gone: sql<boolean>`${goneTrackSql()}`,
      player: sql<string>`case when ${goneTrackSql()} then ${playerTrackSql()} end`,
      hasMore: sql<boolean>`(${goneTrackSql()} and ${playerHasMoreSql()})`,
      notFound: sql<boolean>`${sessionSegments.audioStatus} = 'ready' and ${clipAudioNotFoundSql()}`,
      expired: sql<boolean>`${sessionSegments.audioStatus} = 'ready' and ${clipAudioExpiredSql()}`,
      breaks: breakingTrackSql(),
      transcribed: sql<boolean>`${gapWithTextSql()}`,
      late: sql<boolean>`${sessionSegments.audioStatus} = 'ready' and coalesce(${sessionSegments.error} = ${LATE_CLIP_MESSAGE}, false)`,
      unread: unreadRecordingSql(),
    })
    .from(sessionSegments)
    .leftJoin(
      sessionArtifacts,
      and(
        eq(sessionArtifacts.sessionId, sessionSegments.sessionId),
        eq(sessionArtifacts.kind, "transcript"),
        eq(sessionArtifacts.isCurrent, true),
      ),
    )
    .where(and(eq(sessionSegments.sessionId, sessionId), publishedGapSql()))
    .orderBy(sessionSegments.segmentId);
  const clips = rows.filter(({ gone, breaks }) => !gone && !breaks);
  const transcribed = summarizeTranscriptGaps(clips.filter((clip) => clip.transcribed));
  return {
    ...summarizeTranscriptGaps(clips),
    notFound: clips.filter(({ notFound }) => notFound).length,
    expired: clips.filter((clip) => clip.expired).length,
    transcribed: transcribed.clips,
    transcribedLength: { seconds: transcribed.seconds, unknownLength: transcribed.unknownLength },
    late: clips.filter(({ late }) => late).length,
    goneTracks: rows
      .filter(({ gone }) => gone)
      .map(({ username, player, hasMore }) => ({ username, player, hasMore })),
    breakingTracks: rows.filter(({ breaks }) => breaks).length,
  };
}

// Whether anything else of the player of the track in scope can still be in the
// transcript: the upload form takes several recordings of one player. A clip or
// track counts when it has text, or when its audio isn't known to be missing. A
// track that was cut doesn't: its clips say what became of it.
function playerHasMoreSql(): SQL<boolean> {
  const seg = sessionSegments;
  return sql<boolean>`exists (
    select 1 from ${seg} "other"
    where "other"."session_id" = ${seg.sessionId} and "other"."user_id" = ${seg.userId}
      and "other"."audio_status" is distinct from 'discarded'
      and ("other"."transcript" is not null
        or not (coalesce("other"."error" = ${TRACK_RECORDING_GONE}, false)
          or coalesce(starts_with("other"."error", ${CLIP_AUDIO_NOT_FOUND}), false)
          or coalesce(starts_with("other"."error", ${CLIP_AUDIO_EXPIRED}), false))))`;
}

export interface ClipFailures {
  // Clips with saved audio that a retry would transcribe again.
  retryableClips: number;
  // Those among them left out because the storage kept failing on their files.
  storageClips: number;
  // How long Libby waited for those, as in "7 days".
  storageHeldFor: string | null;
  // Clips whose audio isn't saved. Tracks that are gone, couldn't be read or
  // were never cut are not among them.
  lostClips: number;
  // Those of retryableClips whose audio storage didn't have, and how many of
  // these were older than AUDIO_KEEP_DAYS.
  notFoundClips: number;
  expiredClips: number;
  // Clips Libby has words of. She transcribed a silent one too, but it gives a
  // recap nothing.
  clipsWithWords: number;
  goneTracks: GoneTrack[];
  breakingTracks: BreakingTrack[];
}

// A track ffmpeg broke on at every try, by what tells an admin which file it was:
// the names of the files aren't kept.
export interface BreakingTrack {
  username: string | null;
  // Its place among the recordings uploaded for the player, and how many those are.
  place: number;
  of: number;
}

// The tracks uploaded for the player of the track in scope. A track keeps its row
// once it is cut, and its clips have longer ids.
function playerTrackCountSql(upToThis: boolean): SQL {
  const seg = sessionSegments;
  return sql`(select count(*) from ${seg} "other"
    where "other"."session_id" = ${seg.sessionId} and "other"."user_id" = ${seg.userId}
      and length("other"."segment_id") = length(${seg.segmentId})
      ${upToThis ? sql`and "other"."segment_id" <= ${seg.segmentId}` : sql``})`;
}

// ClipFailures as one JSON value, over a session's segments.
export function clipFailuresSql(): SQL<ClipFailures> {
  const seg = sessionSegments;
  const storage = sql`${seg.audioStatus} = 'ready' and ${seg.transcriptionStatus} = 'failed'
    and starts_with(${seg.error}, ${STORAGE_GAVE_UP_PREFIX})`;
  const retryable = sql`${seg.audioStatus} = 'ready'
    and ${seg.transcriptionStatus} is distinct from 'completed'`;
  return sql<ClipFailures>`jsonb_build_object(
    'retryableClips', count(*) filter (where ${retryable}),
    'storageClips', count(*) filter (where ${storage}),
    'storageHeldFor', max(split_part(
      substr(${seg.error}, ${STORAGE_GAVE_UP_PREFIX.length + 1}::int), ',', 1
    )) filter (where ${storage}),
    'lostClips', count(*) filter (where ${seg.audioStatus} = 'failed'
      and not ${unreadRecordingSql()} and not ${unsplitTrackSql()}),
    'notFoundClips', count(*) filter (where ${retryable} and ${clipAudioNotFoundSql()}),
    'expiredClips', count(*) filter (where ${retryable} and ${clipAudioExpiredSql()}),
    'clipsWithWords', count(*) filter (where ${seg.audioStatus} = 'ready'
      and ${seg.transcriptionStatus} = 'completed' and ${seg.transcript} is not null),
    'goneTracks', coalesce(jsonb_agg(
      jsonb_build_object('username', ${seg.username}, 'player', ${playerTrackSql()},
        'hasMore', ${playerHasMoreSql()}) order by ${seg.segmentId})
      filter (where ${goneTrackSql()}), '[]'),
    'breakingTracks', coalesce(jsonb_agg(
      jsonb_build_object('username', ${seg.username}, 'place', ${playerTrackCountSql(true)},
        'of', ${playerTrackCountSql(false)}) order by ${seg.segmentId})
      filter (where ${breakingTrackSql()}), '[]')
  )`;
}

// What became of a session's clips, for why it failed.
export async function getClipFailures(sessionId: string): Promise<ClipFailures> {
  const [row] = await db
    .select({ failures: clipFailuresSql() })
    .from(sessionSegments)
    .where(eq(sessionSegments.sessionId, sessionId));
  return row!.failures;
}

export interface KeptTexts {
  // The last try failed; the clip's audio may be gone.
  failed: number;
  // The last try heard no speech, nor in any other clip of its run, and no
  // later try has got words out of another clip.
  silent: number;
}

// Clips whose text is from an earlier transcription, because the last try gave
// none. For site admins, on the session page. A clip that a stopped run never
// got to isn't one: nothing went wrong with it.
export async function countKeptTexts(sessionId: string): Promise<KeptTexts> {
  const silent = sql`${sessionSegments.error} = ${HEARD_NOTHING_MESSAGE}`;
  const [row] = await db
    .select({
      failed: sql<number>`(count(*) filter (where not ${silent}))::int`,
      silent: sql<number>`(count(*) filter (where ${silent} and not ${runHeardWords(sessionId)}))::int`,
    })
    .from(sessionSegments)
    .where(
      and(
        eq(sessionSegments.sessionId, sessionId),
        eq(sessionSegments.audioStatus, "ready"),
        eq(sessionSegments.transcriptionStatus, "completed"),
        isNotNull(sessionSegments.error),
        notInArray(sessionSegments.error, [
          NEVER_TRANSCRIBED_MESSAGE,
          HEARD_NOTHING_BEFORE_MESSAGE,
        ]),
        isNotNull(sessionSegments.transcript),
        sql`not exists (
          select 1 from ${sessionSpeakers}
          where ${sessionSpeakers.sessionId} = ${sessionSegments.sessionId}
            and ${sessionSpeakers.label} = ${sessionSegments.userId} and ${sessionSpeakers.ignored}
        )`,
      ),
    );
  return row ?? { failed: 0, silent: 0 };
}

export interface TranscribedSegments {
  segments: TranscriptSegment[];
  // The newest transcribedAt among them, the cursor for the next poll.
  latestTranscribedAt: Date | null;
}

// Completed clips for a session, transcribed at or after `since`, for the live
// transcript. Only the Whisper fields that order and filter utterances are
// read, not the full raw response, to keep the transfer small. It is what
// people see, so clips of voices left out in Who's who are not among them;
// the clips themselves stay, for a voice that is brought back. Nor is a clip in
// which its run heard nothing, until that run decides whether its old text goes.
export async function listTranscribedSegments(
  sessionId: string,
  since?: Date,
): Promise<TranscribedSegments> {
  const predicates = [
    eq(sessionSegments.sessionId, sessionId),
    eq(sessionSegments.transcriptionStatus, "completed"),
    isNotNull(sessionSegments.transcript),
    isNotNull(sessionSegments.transcribedAt),
    sql`not exists (
      select 1 from ${sessionSpeakers}
      where ${sessionSpeakers.sessionId} = ${sessionSegments.sessionId}
        and ${sessionSpeakers.label} = ${sessionSegments.userId} and ${sessionSpeakers.ignored}
    )`,
    sql`not (${sessionSegments.error} is not distinct from ${HEARD_NOTHING_MESSAGE} and exists (
      select 1 from ${processingRuns}
      where ${processingRuns.id} = ${sessionSegments.transcriptionRunId}
        and ${processingRuns.status} in ('recording', 'transcribing')
    ))`,
  ];
  if (since) predicates.push(gte(sessionSegments.transcribedAt, since));

  const rows = await db
    .select({
      segmentId: sessionSegments.segmentId,
      timestamp: sessionSegments.recordedAt,
      userId: sessionSegments.userId,
      username: sessionSegments.username,
      text: sql<string | null>`${sessionSegments.transcript}->>'text'`,
      subSegments: sql<unknown>`(
        select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
          'start', s->'start',
          'text', s->'text',
          'no_speech_prob', s->'no_speech_prob',
          'avg_logprob', s->'avg_logprob'
        )) order by ordinality)
        from jsonb_array_elements(
          case jsonb_typeof(${sessionSegments.transcript}->'whisper'->'segments')
            when 'array' then ${sessionSegments.transcript}->'whisper'->'segments'
            else '[]'::jsonb
          end
        ) with ordinality as t(s, ordinality)
      )`,
      transcribedAt: sessionSegments.transcribedAt,
    })
    .from(sessionSegments)
    .where(and(...predicates));

  let latestTranscribedAt: Date | null = null;
  const segments = rows.map((row) => {
    if (row.transcribedAt && (!latestTranscribedAt || row.transcribedAt > latestTranscribedAt)) {
      latestTranscribedAt = row.transcribedAt;
    }
    return {
      segmentId: row.segmentId,
      timestamp: row.timestamp,
      userId: row.userId,
      ...(row.username ? { username: row.username } : {}),
      text: row.text ?? "",
      noSpeechProb: 0,
      whisper: row.subSegments ? { segments: row.subSegments } : null,
    } satisfies TranscriptSegment;
  });
  return { segments, latestTranscribedAt };
}

export async function getAudioSegmentRefs(sessionId: string): Promise<AudioSegmentRef[]> {
  return db
    .select({
      segmentId: sessionSegments.segmentId,
      audioObjectKey: sessionSegments.audioObjectKey,
      timestamp: sessionSegments.recordedAt,
      userId: sessionSegments.userId,
      username: sessionSegments.username,
    })
    .from(sessionSegments)
    .where(and(eq(sessionSegments.sessionId, sessionId), eq(sessionSegments.audioStatus, "ready")))
    .then((rows) =>
      rows.map((row) => ({
        segmentId: row.segmentId,
        audioObjectKey: row.audioObjectKey,
        timestamp: row.timestamp,
        userId: row.userId,
        ...(row.username ? { username: row.username } : {}),
      })),
    );
}

// Transcribes every clip again. A clip keeps the text it has until its new one
// is stored (hasEarlierResult): its audio may be gone, or the run may stop.
export async function startTranscriptRegeneration(
  sessionId: string,
  refs: AudioSegmentRef[],
): Promise<string> {
  await startJobQueue();
  const runId = randomUUID();
  return db.transaction(async (tx) => {
    const [session] = await tx
      .select({ activeRunId: sessions.activeRunId })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .for("update");
    if (!session) throw new Error(`Session ${sessionId} was not found`);
    if (session.activeRunId) throw new Error(`Session ${sessionId} is already being processed`);

    await tx.insert(processingRuns).values({
      id: runId,
      sessionId,
      kind: "retranscription",
      status: "transcribing",
      ...(await laterRunNotification(tx, sessionId)),
    });

    await noteGapsBeforeRun(tx, sessionId);
    // In one statement, as a long session has thousands of clips. One that was
    // removed since the caller read them (removeRecordedSegments) stays removed.
    const ids = JSON.stringify(refs.map((ref) => ref.segmentId));
    const segments = await tx
      .update(sessionSegments)
      .set({
        transcriptionRunId: runId,
        transcriptionStatus: "pending",
        transcriptionJobId: sql`gen_random_uuid()`,
        transcribedAt: earlierTranscribedAt(),
        error: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(sessionSegments.sessionId, sessionId),
          eq(sessionSegments.audioStatus, "ready"),
          sql`${sessionSegments.segmentId} in (select jsonb_array_elements_text(${ids}::jsonb))`,
        ),
      )
      .returning({
        segmentId: sessionSegments.segmentId,
        jobId: sessionSegments.transcriptionJobId,
        recordedAt: sessionSegments.recordedAt,
      });
    // Throwing rolls back the run inserted above.
    if (segments.length === 0) {
      throw new Error(`Session ${sessionId} has no recorded audio metadata`);
    }
    await enqueueJobs(
      tx,
      JOB_QUEUES.transcribeSegment,
      segments
        .toSorted((one, two) => one.recordedAt.localeCompare(two.recordedAt))
        .map(({ segmentId, jobId }) => ({
          id: jobId!,
          data: { jobId: jobId!, sessionId, runId, segmentId },
        })),
    );

    await tx
      .update(sessions)
      .set({ activeRunId: runId, ...laterRunSession("transcribing") })
      .where(eq(sessions.id, sessionId));
    return runId;
  });
}

export type TranscriptRebuild =
  // The run that does it.
  | { kind: "started"; runId: string }
  // Some clips' text was only in the lost file, and their audio is gone too.
  // Nothing starts, since the recap knows more than any new one would.
  | { kind: "text-lost" }
  // Every clip whose text is lost still has its audio, or none has any text.
  | { kind: "needs-transcribing" };

// Puts a finished session's transcript together again from the text its clips
// have, transcribing nothing: for one whose stored file is damaged or gone while
// some of the audio is too (`missingKeys`). Clips that were gaps in it stay gaps,
// which a retry of failed clips can fill.
export async function startTranscriptRebuild(
  sessionId: string,
  missingKeys: string[],
): Promise<TranscriptRebuild> {
  await startJobQueue();
  const runId = randomUUID();
  return db.transaction(async (tx) => {
    const [session] = await tx
      .select({ activeRunId: sessions.activeRunId })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .for("update");
    if (!session) throw new Error(`Session ${sessionId} was not found`);
    if (session.activeRunId) throw new Error(`Session ${sessionId} is already being processed`);
    const ready = and(
      eq(sessionSegments.sessionId, sessionId),
      eq(sessionSegments.audioStatus, "ready"),
    );
    const [withText] = await tx
      .select({ segmentId: sessionSegments.segmentId })
      .from(sessionSegments)
      .where(and(ready, isNotNull(sessionSegments.transcript)))
      .limit(1);
    const lost = await tx
      .select({ audioObjectKey: sessionSegments.audioObjectKey })
      .from(sessionSegments)
      .leftJoin(
        sessionArtifacts,
        and(
          eq(sessionArtifacts.sessionId, sessionSegments.sessionId),
          eq(sessionArtifacts.kind, "transcript"),
          eq(sessionArtifacts.isCurrent, true),
        ),
      )
      .where(
        and(
          ready,
          isNull(sessionSegments.transcript),
          or(
            sql`${sessionSegments.transcriptionStatus} is distinct from 'completed'`,
            undecidedWithoutText(),
            // Finished, but its text was cleared by older code: a silent clip
            // has the time it was heard.
            isNull(sessionSegments.transcribedAt),
          ),
          // Null, not false, for a clip without a time.
          sql`${publishedGapSql()} is not true`,
        ),
      );
    const missing = new Set(missingKeys);
    if (lost.some(({ audioObjectKey }) => missing.has(audioObjectKey))) {
      return { kind: "text-lost" as const };
    }
    if (lost.length > 0 || !withText) return { kind: "needs-transcribing" as const };

    await tx.insert(processingRuns).values({
      id: runId,
      sessionId,
      kind: "retranscription",
      status: "transcribing",
      ...(await laterRunNotification(tx, sessionId)),
    });
    await takeOverClips(tx, sessionId, runId);
    await tx
      .update(sessionSegments)
      .set({
        transcriptionStatus: "failed",
        error: sql`coalesce(${sessionSegments.error}, ${NEVER_TRANSCRIBED_MESSAGE}) || ${NO_LINE_TO_KEEP}`,
        updatedAt: new Date(),
      })
      .where(and(ready, withoutTranscription()));
    await tx
      .update(sessions)
      .set({ activeRunId: runId, ...laterRunSession("transcribing") })
      .where(eq(sessions.id, sessionId));
    // Nothing else would advance this run; throwing rolls it back.
    if (
      !(await advanceTranscriptionBarrier(tx, runId)) &&
      !(await speakersPending(tx, sessionId))
    ) {
      throw new Error(`Session ${sessionId} still has clips waiting to be saved`);
    }
    return { kind: "started" as const, runId };
  });
}

// Clips with saved audio whose transcription never completed. These remain on a
// terminal run after a failure and are the only clips a retry re-transcribes.
function untranscribedSegment(sessionId: string) {
  return and(
    eq(sessionSegments.sessionId, sessionId),
    eq(sessionSegments.audioStatus, "ready"),
    or(
      isNull(sessionSegments.transcriptionStatus),
      ne(sessionSegments.transcriptionStatus, "completed"),
    ),
  );
}

export async function countFailedTranscriptions(sessionId: string): Promise<number> {
  const [row] = await db
    .select({ count: count() })
    .from(sessionSegments)
    .innerJoin(sessions, eq(sessionSegments.sessionId, sessions.id))
    .where(and(untranscribedSegment(sessionId), isNull(sessions.activeRunId)));
  return row?.count ?? 0;
}

// Whether Libby will transcribe a session's late clips by herself
// (startLateClipTranscription): within minutes, once the clips the recorder
// may still have are in, or not at all.
export type LateClipStart = "soon" | "waiting" | "never";

export interface FailedSessionClips {
  // Saved clips a retry would transcribe (countFailedTranscriptions).
  retryable: number;
  // Those of them that storage got only after the session had failed or
  // finished, so nothing has tried to transcribe them.
  late: number;
  // Transcribed clips in which someone spoke, and in which nobody did.
  transcribed: number;
  silent: number;
  // Players' tracks never cut into clips, also gone ones: a retry looks for them
  // and cuts them.
  unsplit: number;
  // Clips whose audio isn't saved. The recorder keeps trying those it still has.
  unsaved: number;
  // Those of them it looked for and doesn't have (lostClipSql), and those of these
  // whose file held nothing: the others may still turn up.
  gone: number;
  empty: number;
  // Those of them that are uploaded recordings Libby couldn't read.
  unread: number;
  // Clips, or uploaded recordings, whose audio Libby has or had: a recording
  // she could read may have had nothing in it to transcribe.
  read: number;
  start: LateClipStart;
}

// What a failed session has to run again with.
export async function getFailedSessionClips(sessionId: string): Promise<FailedSessionClips> {
  const seg = sessionSegments;
  const retryable = sql`${seg.audioStatus} = 'ready'
    and ${seg.transcriptionStatus} is distinct from 'completed'`;
  const [row] = await db.execute<FailedSessionClips & Record<string, unknown>>(sql`
    select
      (count(*) filter (where ${retryable}))::int as retryable,
      (count(*) filter (where ${retryable} and ${seg.error} = ${LATE_CLIP_MESSAGE}))::int as late,
      (count(*) filter (where ${seg.audioStatus} = 'ready'
        and ${seg.transcriptionStatus} = 'completed' and ${seg.transcript} is not null))::int
        as transcribed,
      (count(*) filter (where ${seg.audioStatus} = 'ready'
        and ${seg.transcriptionStatus} = 'completed' and ${seg.transcript} is null))::int as silent,
      (count(*) filter (where ${unsplitTrackSql()}))::int as unsplit,
      (count(*) filter (where ${seg.audioStatus} = 'failed'
        and not ${unsplitTrackSql()}))::int as unsaved,
      (count(*) filter (where ${seg.audioStatus} = 'failed'
        and ${lostClipSql()}))::int as gone,
      (count(*) filter (where ${seg.audioStatus} = 'failed'
        and ${seg.error} = ${EMPTY_CLIP_MESSAGE}))::int as empty,
      (count(*) filter (where ${unreadRecordingSql()}))::int as unread,
      (count(*) filter (where ${seg.audioStatus} in ('ready', 'discarded')))::int as read,
      (select ${lateClipStartSql()} from ${sessions} where ${sessions.id} = ${sessionId}) as start
    from ${seg} where ${seg.sessionId} = ${sessionId}
  `);
  if (!row) throw new Error("A count returns one row");
  return { ...row, start: row.start ?? "never" };
}

function hasSpeech(sessionId: string) {
  return sql`exists (
    select 1 from ${sessionSegments}
    where ${sessionSegments.sessionId} = ${sessionId}
      and ${sessionSegments.audioStatus} = 'ready'
      and ${sessionSegments.transcriptionStatus} = 'completed'
      and ${sessionSegments.transcript} is not null
  )`;
}

// Whether a run that transcribes nothing can finish: when nobody speaks in the
// transcribed clips, only if no other is missing (failRunWithoutSpeech).
function hasEnoughToWrite(sessionId: string) {
  const seg = sessionSegments;
  return sql`(${hasSpeech(sessionId)} or (
    exists (
      select 1 from ${seg} where ${seg.sessionId} = ${sessionId}
        and ${seg.audioStatus} = 'ready' and ${seg.transcriptionStatus} = 'completed'
    )
    and not exists (
      select 1 from ${seg} where ${seg.sessionId} = ${sessionId} and ${seg.audioStatus} = 'failed'
    )
  ))`;
}

function hasNoTranscript(sessionId: string) {
  return sql`not exists (
    select 1 from ${sessionArtifacts}
    where ${sessionArtifacts.sessionId} = ${sessionId}
      and ${sessionArtifacts.kind} = 'transcript' and ${sessionArtifacts.isCurrent}
  )`;
}

function hasLostAudio(sessionId: string) {
  return sql`exists (
    select 1 from ${sessionSegments}
    where ${sessionSegments.sessionId} = ${sessionId}
      and ${sessionSegments.audioStatus} = 'failed'
      and not ${unreadRecordingSql()}
  )`;
}

function hasUnsplitTrack(sessionId: string) {
  return sql`exists (
    select 1 from ${sessionSegments}
    where ${sessionSegments.sessionId} = ${sessionId} and ${unsplitTrackSql()}
  )`;
}

// A session that failed only because some clips' audio was never saved, from
// before lost audio became a gap. A retry finishes it with those clips as gaps,
// unless nobody speaks in the rest: that run would only fail again
// (failRunWithoutSpeech).
export async function canFinishWithGaps(sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.status, "failed"),
        isNull(sessions.activeRunId),
        hasLostAudio(sessionId),
        hasSpeech(sessionId),
        // Their recordings aren't lost.
        not(hasUnsplitTrack(sessionId)),
      ),
    );
  return Boolean(row);
}

// A failed session that has transcribed clips but no transcript: putting it
// together failed. A retry goes on from there, with nothing to transcribe
// unless clips failed too.
export async function canContinueFromClips(sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.status, "failed"),
        isNull(sessions.activeRunId),
        hasNoTranscript(sessionId),
        hasEnoughToWrite(sessionId),
      ),
    );
  return Boolean(row);
}

// Starts a retranscription run that keeps every completed clip and re-enqueues
// only the clips that failed. Clips whose audio was never saved cannot be
// retried; they stay gaps in the transcript. Completed clips are moved onto
// the new run so the transcription barrier and aggregation see the whole
// session.
export async function startFailedTranscriptionRetry(sessionId: string): Promise<string> {
  const runId = await startClipRetry(sessionId, false);
  if (!runId) throw new Error(`Session ${sessionId} has no failed transcriptions`);
  return runId;
}

// How long after its last clip was saved late a session may still be started
// by itself, so nothing starts long after the players moved on.
const LATE_CLIPS_START_DAYS = 7;

// Whether the session in scope as sessions failed only because its clips had
// not reached storage: its one run, the recording's, got no speech out of any
// clip, and any clip not transcribed came in late. A clip whose transcription
// failed needs an admin to look first. Any other run, whoever started it and
// however it ended, rules the session out, so Libby starts at most one by
// herself.
export function failedForMissingClips(): SQL {
  const seg = sessionSegments;
  const run = processingRuns;
  return sql`(${sessions.status} = 'failed' and ${sessions.activeRunId} is null
    and exists (
      select 1 from ${run} where ${run.sessionId} = ${sessions.id}
        and ${run.kind} = 'recording' and ${run.status} = 'failed'
        and ${run.error} = ${NO_CLIP_MESSAGE}
    )
    and (select count(*) from ${run} where ${run.sessionId} = ${sessions.id}) = 1
    and not exists (
      select 1 from ${seg} where ${seg.sessionId} = ${sessions.id}
        and ${seg.audioStatus} = 'ready' and ${seg.transcriptionStatus} <> 'completed'
        and ${seg.error} is distinct from ${LATE_CLIP_MESSAGE}
    ))`;
}

// Fails a run whose transcript has no speech but does have gaps: nobody can
// say yet that no one spoke. Once its missing clips are saved, the session is
// started again by itself (startLateClipTranscription). While that may still
// happen, a channel that was told that some audio isn't saved hears nothing
// more; the run that follows tells it how it went.
export async function failRunWithoutSpeech(runId: string): Promise<void> {
  await startJobQueue();
  await db.transaction(async (tx) => {
    const gaps = await tx
      .select({ error: sessionSegments.error })
      .from(sessionSegments)
      .innerJoin(processingRuns, eq(processingRuns.sessionId, sessionSegments.sessionId))
      .where(
        and(
          eq(processingRuns.id, runId),
          or(
            eq(sessionSegments.audioStatus, "failed"),
            and(
              eq(sessionSegments.audioStatus, "ready"),
              eq(sessionSegments.transcriptionStatus, "failed"),
            ),
          ),
        ),
      );
    const message = noClipMessage(gaps.map(({ error }) => error));
    const failed = await rejoinWorldAfter(tx, runId, () => failRun(tx, runId, message));
    if (!failed) return;
    await dropNoticeWhileSaving(tx, eq(processingRuns.id, runId));
  });
}

// Call once a message in the channel really says that some of the session's
// audio isn't saved yet. Its recording may have failed for that already.
export async function noteUnsavedAudioTold(sessionId: string): Promise<void> {
  const recording = and(
    eq(processingRuns.sessionId, sessionId),
    eq(processingRuns.kind, "recording"),
  )!;
  // Waits for a failRunWithoutSpeech under way, whose result only a statement
  // of its own can see.
  await db
    .update(processingRuns)
    .set({ unsavedAudioToldAt: new Date() })
    .where(and(recording, isNull(processingRuns.unsavedAudioToldAt)));
  await dropNoticeWhileSaving(db, recording);
}

// Takes back the failure notice of runs whose channel knows that audio isn't
// saved, while clips may still come in. A clip that is gone, or that Whisper
// gave up on, is not waited for. The notice's job then finds nothing to post.
async function dropNoticeWhileSaving(
  tx: DatabaseTransaction | typeof db,
  runs: SQL,
): Promise<void> {
  const seg = sessionSegments;
  const stillSaving = tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, processingRuns.sessionId),
        failedForMissingClips(),
        sql`exists (
          select 1 from ${seg} where ${seg.sessionId} = ${sessions.id} and (
            (${seg.audioStatus} = 'failed' and not ${lostClipSql()})
            or (${seg.audioStatus} = 'ready' and ${seg.error} = ${LATE_CLIP_MESSAGE})
          )
        )`,
      ),
    );
  await tx
    .update(processingRuns)
    .set({ notificationStatus: null })
    .where(
      and(
        runs,
        isNotNull(processingRuns.unsavedAudioToldAt),
        eq(processingRuns.notificationStatus, "pending"),
        exists(stillSaving),
      ),
    );
}

// Whether the session will be transcribed by itself once its clips are saved
// (startLateClipTranscription).
export async function waitsForMissingClips(sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), failedForMissingClips()));
  return Boolean(row);
}

// The other failure that a late clip undoes: all of the session's audio had
// expired (sessionAudioExpired), so nothing was left to transcribe.
function failedForExpiredAudio(): SQL {
  const run = processingRuns;
  return sql`(${sessions.status} = 'failed' and ${sessions.activeRunId} is null
    and starts_with((
      select ${run.error} from ${run} where ${run.sessionId} = ${sessions.id}
        order by ${run.createdAt} desc limit 1
    ), ${SESSION_AUDIO_EXPIRED}))`;
}

const lateClipsUndoIt = () => sql`(${failedForMissingClips()} or ${failedForExpiredAudio()})`;

function savedLateRecently(): SQL {
  const seg = sessionSegments;
  return sql`exists (
    select 1 from ${seg} where ${seg.sessionId} = ${sessions.id}
      and ${seg.audioStatus} = 'ready' and ${seg.error} = ${LATE_CLIP_MESSAGE}
      and ${seg.transcribedAt} > now() - make_interval(days => ${LATE_CLIPS_START_DAYS})
  )`;
}

// LateClipStart for the session in scope as sessions. Lost clips are not waited for.
export function lateClipStartSql(): SQL<LateClipStart> {
  const seg = sessionSegments;
  return sql<LateClipStart>`(case
    when not ${lateClipsUndoIt()} then 'never'
    when exists (
      select 1 from ${seg} where ${seg.sessionId} = ${sessions.id}
        and (${seg.audioStatus} = 'recording'
          or (${seg.audioStatus} = 'failed' and not ${lostClipSql()}))
    ) then 'waiting'
    when ${savedLateRecently()} then 'soon'
    else 'never' end)`;
}

// The session failed for one of the two, and the clips have come in since.
function onlyMissedLateClips(): SQL {
  const seg = sessionSegments;
  return sql`(${lateClipsUndoIt()}
    and ${savedLateRecently()}
    and not exists (
      select 1 from ${seg} where ${seg.sessionId} = ${sessions.id}
        and ${seg.audioStatus} = 'recording'
    ))`;
}

// Sessions startLateClipTranscription would start, with their clip
// directories: the recorder checks first that no clip is left to save there.
export async function getSessionsMissingOnlyLateClips(): Promise<
  { id: string; sessionDir: string; recordingsDisk: string | null }[]
> {
  return db
    .select({
      id: sessions.id,
      sessionDir: sessions.sessionDir,
      recordingsDisk: sessions.recordingsDisk,
    })
    .from(sessions)
    .where(onlyMissedLateClips());
}

// Starts the run "Transcribe N failed clips" starts, without an admin, for a
// session onlyMissedLateClips holds for. Decided under the session's lock, so
// it starts once whatever else starts a run at the same moment. Returns null
// when the session no longer qualifies.
export async function startLateClipTranscription(sessionId: string): Promise<string | null> {
  return startClipRetry(sessionId, true);
}

// The clips without words of an upload in which no clip has any. The transcription
// service may have been broken, and while a track is uncut this is the only run
// there is.
function doubtfulSilence(sessionId: string) {
  return and(
    eq(sessionSegments.sessionId, sessionId),
    eq(sessionSegments.audioStatus, "ready"),
    eq(sessionSegments.transcriptionStatus, "completed"),
    not(hasSpeech(sessionId)),
    hasUnsplitTrack(sessionId),
  );
}

async function startClipRetry(sessionId: string, lateClipsOnly: boolean): Promise<string | null> {
  await startJobQueue();
  const runId = randomUUID();
  return db.transaction(async (tx) => {
    const [session] = await tx
      .select({ activeRunId: sessions.activeRunId, status: sessions.status })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .for("update");
    if (lateClipsOnly) {
      // Read in a statement of its own, so it sees what the lock waited for.
      const [eligible] = await tx
        .select({ id: sessions.id })
        .from(sessions)
        .where(and(eq(sessions.id, sessionId), onlyMissedLateClips()));
      if (!eligible) return null;
    }
    if (!session) throw new Error(`Session ${sessionId} was not found`);
    if (session.activeRunId) throw new Error(`Session ${sessionId} is already being processed`);

    await tx.insert(processingRuns).values({
      id: runId,
      sessionId,
      kind: "retranscription",
      status: "transcribing",
      ...(await laterRunNotification(tx, sessionId)),
    });

    await noteGapsBeforeRun(tx, sessionId);
    await tx
      .update(sessionSegments)
      // Without its job: this run doesn't transcribe it.
      .set({
        transcriptionRunId: runId,
        transcriptionJobId: null,
        error: errorTakenOver(sessionId),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(sessionSegments.sessionId, sessionId),
          eq(sessionSegments.audioStatus, "ready"),
          eq(sessionSegments.transcriptionStatus, "completed"),
        ),
      );

    // Each failed clip gets a fresh job id in the same statement that resets it.
    const failed = await tx
      .update(sessionSegments)
      .set({
        transcriptionRunId: runId,
        transcriptionStatus: "pending",
        transcriptionJobId: sql`gen_random_uuid()`,
        transcribedAt: earlierTranscribedAt(),
        error: null,
        updatedAt: new Date(),
      })
      .where(
        session.status === "failed"
          ? or(untranscribedSegment(sessionId), doubtfulSilence(sessionId))
          : untranscribedSegment(sessionId),
      )
      .returning({
        segmentId: sessionSegments.segmentId,
        jobId: sessionSegments.transcriptionJobId,
      });
    // Tracks that never became clips are cut again. Those that did keep theirs,
    // so nothing already transcribed is done twice.
    const uncut = await tx
      .update(sessionSegments)
      .set({
        transcriptionRunId: runId,
        audioStatus: "recording",
        error: null,
        updatedAt: new Date(),
      })
      .where(and(eq(sessionSegments.sessionId, sessionId), unsplitTrackSql()))
      .returning({ segmentId: sessionSegments.segmentId });
    // A failed session whose only failures are lost audio, or whose transcript
    // was never put together, has nothing to re-transcribe: the run goes
    // straight on, with lost clips as gaps.
    let nothingToTranscribe = false;
    if (failed.length === 0 && uncut.length === 0 && session.status === "failed") {
      const [row] = await tx
        .select({
          lost: sql<boolean>`${hasLostAudio(sessionId)}`,
          unwritten: sql<boolean>`${hasNoTranscript(sessionId)}`,
          writable: sql<boolean>`${hasEnoughToWrite(sessionId)}`,
        })
        .from(sql`(select 1) as probe`);
      nothingToTranscribe = Boolean((row?.lost || row?.unwritten) && row.writable);
    }
    // A finished session whose clips all have text by now, some of it unpublished:
    // the run only writes it.
    if (failed.length === 0 && uncut.length === 0 && session.status === "done") {
      nothingToTranscribe = await hasUnpublishedText(sessionId, tx);
    }
    // Throwing rolls back the run inserted above.
    if (failed.length === 0 && uncut.length === 0 && !nothingToTranscribe) {
      throw new Error(`Session ${sessionId} has no failed transcriptions`);
    }
    await enqueueJobs(
      tx,
      JOB_QUEUES.transcribeSegment,
      failed.map(({ segmentId, jobId }) => ({
        id: jobId!,
        data: { jobId: jobId!, sessionId, runId, segmentId },
      })),
    );
    await enqueueJobs(
      tx,
      JOB_QUEUES.splitTrack,
      uncut.map(({ segmentId }) => ({
        id: randomUUID(),
        data: { sessionId, runId, segmentId },
      })),
    );

    await tx
      .update(sessions)
      .set({ activeRunId: runId, ...laterRunSession("transcribing") })
      .where(eq(sessions.id, sessionId));
    // With no jobs queued nothing else would advance this run, so it must
    // reach aggregation now, or wait for Who's who; throwing rolls it back.
    if (
      nothingToTranscribe &&
      !(await advanceTranscriptionBarrier(tx, runId)) &&
      !(await speakersPending(tx, sessionId))
    ) {
      throw new Error(`Session ${sessionId} still has clips waiting to be saved`);
    }
    return runId;
  });
}
