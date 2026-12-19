import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "./client.ts";
import type { ProcessingRunStatus } from "./domain.ts";
import {
  JOB_QUEUES,
  SPEAKER_DETECTION_QUEUES,
  cancelUnfinishedRunJobs,
  enqueueJob,
  enqueueJobs,
  findRunJobs,
  startJobQueue,
} from "./jobs.ts";
import type { TranscribeSegmentJob } from "./jobs.ts";
import { stuckRunRetryJobId, stuckSpeakerDetectionRetryJobId } from "./processing-state.ts";
import { processingRuns, sessionSegments, sessions } from "./schema.ts";
import { STUCK_PROCESSING_MS, STUCK_RECORDING_MS } from "./session-problems.ts";
import { advanceTranscriptionBarrier } from "./transcription.ts";

// Restarting a stuck run from the admin failures page. Both actions take the
// session and run rows locked, recheck in that transaction that the run is
// still stuck exactly as the admin saw it, and refuse otherwise, so a run that
// came back to life, or a second click, never runs a step twice.

export type StuckRunRestart =
  // The step was queued again.
  | { kind: "restarted"; step: string }
  // The run moved since the page loaded, finished, or is no longer stuck.
  | { kind: "moved" }
  // pg-boss still has a job for the run waiting, retrying or running with a
  // live heartbeat: a worker owns it, so a second job would run it twice.
  | { kind: "live-job" };

// Stuck processing statuses: the run is past recording and not finished.
const PROCESSING_STATUSES: ProcessingRunStatus[] = [
  "detecting",
  "transcribing",
  "aggregating",
  "summarizing",
  "recapping",
  "titling",
];

const LOST_CLIP_MESSAGE = "Libby lost this clip's audio before it was saved";

// Queues a stuck run's current step again. `lastProgressMs` is the "last
// progress" time the failures page showed (the run's or its clips' newest
// updated_at); the restart only happens while that is still the newest
// change, and more than STUCK_PROCESSING_MS ago.
//
// While transcribing, each clip still waiting gets a new job id, so a clip job
// that does turn up later no longer matches its clip and changes nothing.
// Clips whose audio never finished saving stay `recording` forever once the
// bot has closed the session, so they become gaps (their audio is lost), and
// the barrier then moves the run on if every clip is done. Later steps get one
// new advance job, with an id derived from the progress seen.
//
// A room recording still finding its speakers gets one new speaker-detection
// job the same way, refused while a detection job is queued, retrying,
// waiting in the dead-letter queue or running with a live heartbeat. Its old
// jobs whose worker stopped beating are cancelled first: detection uploads
// each clip under its position (turn-00001…), so an old job brought back by
// pg-boss's supervisor and run beside the new one on another worker could
// overwrite the new job's clips with audio cut from a different speaker plan.
//
// A run held for the AI settings, an AI service outage or a busy provider
// carries on by itself from the delayed job that wakes it, so while that job
// is alive the restart is refused like any other live job. A held run whose
// job was lost is restarted the same way, and keeps its wait: waiting_for
// still tells the session page why it is held, and waiting_since keeps the
// worker's give-up clock (heldTooLong) counting from the first hold, so a
// provider busy or down for AI_OUTAGE_MAX_HOLD_HOURS still fails the run.
// The wait clears when the step gets past it, as it always does.
export async function restartStuckRun(
  runId: string,
  lastProgressMs: number,
): Promise<StuckRunRestart> {
  await startJobQueue();
  return db.transaction(async (tx): Promise<StuckRunRestart> => {
    const [run] = await tx
      .select({
        sessionId: processingRuns.sessionId,
        status: processingRuns.status,
        lastProgressMs: sql<number>`(extract(epoch from greatest(${processingRuns.updatedAt}, (
          select max(${sessionSegments.updatedAt}) from ${sessionSegments}
          where ${sessionSegments.transcriptionRunId} = ${processingRuns.id}
        ))) * 1000)::float8`,
        stuck: sql<boolean>`greatest(${processingRuns.updatedAt}, (
          select max(${sessionSegments.updatedAt}) from ${sessionSegments}
          where ${sessionSegments.transcriptionRunId} = ${processingRuns.id}
        )) < now() - make_interval(secs => ${STUCK_PROCESSING_MS / 1000})`,
      })
      .from(processingRuns)
      .innerJoin(sessions, eq(sessions.activeRunId, processingRuns.id))
      .where(
        and(
          eq(processingRuns.id, runId),
          // A regeneration of a finished session leaves it done while its run
          // works (laterRunSessionStatus).
          inArray(sessions.status, ["detecting", "transcribing", "summarizing", "done"]),
          inArray(processingRuns.status, PROCESSING_STATUSES),
        ),
      )
      .for("update");
    if (!run || !run.stuck) return { kind: "moved" };
    if (Math.floor(run.lastProgressMs) !== Math.floor(lastProgressMs)) return { kind: "moved" };

    const detecting = run.status === "detecting";
    const jobs = await findRunJobs(tx, runId, detecting ? SPEAKER_DETECTION_QUEUES : undefined);
    if (jobs.live > 0) return { kind: "live-job" };

    const now = new Date();
    // Touching the run makes it the newest change, so the same retry sent
    // again finds the progress moved and does nothing.
    await tx.update(processingRuns).set({ updatedAt: now }).where(eq(processingRuns.id, runId));

    if (detecting) {
      await cancelUnfinishedRunJobs(tx, runId, SPEAKER_DETECTION_QUEUES);
      await enqueueJob(
        tx,
        JOB_QUEUES.detectSpeakers,
        { sessionId: run.sessionId, runId },
        stuckSpeakerDetectionRetryJobId(runId, lastProgressMs),
      );
      return { kind: "restarted", step: "detecting" };
    }

    if (run.status === "transcribing") {
      await tx
        .update(sessionSegments)
        .set({
          audioStatus: "failed",
          transcriptionStatus: "failed",
          transcribedAt: now,
          error: LOST_CLIP_MESSAGE,
          updatedAt: now,
        })
        .where(
          and(
            eq(sessionSegments.sessionId, run.sessionId),
            eq(sessionSegments.transcriptionRunId, runId),
            eq(sessionSegments.audioStatus, "recording"),
          ),
        );
      // Each waiting clip gets a new job at once, so none is held any more:
      // its error goes, so interruptProcessingRunWait no longer counts it as
      // held. The run keeps waiting_for (and waiting_since) until a clip gets
      // past the hold or fails in an ordinary way, as it would have.
      const waiting = await tx
        .update(sessionSegments)
        .set({
          transcriptionStatus: "pending",
          transcriptionJobId: sql`gen_random_uuid()`,
          error: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(sessionSegments.sessionId, run.sessionId),
            eq(sessionSegments.transcriptionRunId, runId),
            eq(sessionSegments.audioStatus, "ready"),
            inArray(sessionSegments.transcriptionStatus, ["pending", "processing"]),
          ),
        )
        .returning({
          segmentId: sessionSegments.segmentId,
          jobId: sessionSegments.transcriptionJobId,
        });
      const clipJobs: { id: string; data: TranscribeSegmentJob }[] = waiting.map((clip) => {
        const jobId = clip.jobId ?? randomUUID();
        return {
          id: jobId,
          data: { jobId, sessionId: run.sessionId, runId, segmentId: clip.segmentId },
        };
      });
      await enqueueJobs(tx, JOB_QUEUES.transcribeSegment, clipJobs);
      // The barrier queues the run's advance job under the run's own id. If
      // pg-boss still keeps an old job with that id, the send is skipped, so
      // queue one under a fresh id too.
      if ((await advanceTranscriptionBarrier(tx, runId)) && jobs.ids.has(runId)) {
        await enqueueJob(
          tx,
          JOB_QUEUES.advanceProcessingRun,
          { runId },
          stuckRunRetryJobId(runId, lastProgressMs),
        );
      }
      return { kind: "restarted", step: "transcribing" };
    }

    await enqueueJob(
      tx,
      JOB_QUEUES.advanceProcessingRun,
      { runId },
      stuckRunRetryJobId(runId, lastProgressMs),
    );
    return { kind: "restarted", step: run.status };
  });
}

export type LostRecordingStop =
  | { kind: "stopped" }
  // The session is no longer recording, or belongs to another run now.
  | { kind: "moved" }
  // A clip was registered or saved within STUCK_PROCESSING_MS: the bot may
  // still be recording it.
  | { kind: "still-recording" };

// Closes a recording the bot lost and processes the clips it saved, the same
// way the bot closes one (`beginClosingSession` then `finishClosingSession`).
// Only a session still recording or closing STUCK_RECORDING_MS after it
// started, with no clip activity for STUCK_PROCESSING_MS, can be stopped: a
// bot still in voice registers clips while anyone talks. Clips whose audio
// never finished saving become gaps. If the bot is in fact still connected,
// its next clip is refused (the session no longer accepts clips) and its own
// /stop finds the session closed and changes nothing.
export async function stopLostRecording(runId: string): Promise<LostRecordingStop> {
  await startJobQueue();
  return db.transaction(async (tx): Promise<LostRecordingStop> => {
    const [session] = await tx
      .select({
        id: sessions.id,
        recentClips: sql<boolean>`exists (
          select 1 from ${sessionSegments}
          where ${sessionSegments.sessionId} = ${sessions.id}
            and ${sessionSegments.updatedAt} >= now() - make_interval(secs => ${STUCK_PROCESSING_MS / 1000})
        )`,
      })
      .from(sessions)
      .where(
        and(
          eq(sessions.activeRunId, runId),
          inArray(sessions.status, ["recording", "closing"]),
          sql`${sessions.startedAt} < now() - make_interval(secs => ${STUCK_RECORDING_MS / 1000})`,
        ),
      )
      .for("update");
    if (!session) return { kind: "moved" };
    if (session.recentClips) return { kind: "still-recording" };

    const now = new Date();
    await tx
      .update(sessionSegments)
      .set({
        audioStatus: "failed",
        transcriptionStatus: "failed",
        transcribedAt: now,
        error: LOST_CLIP_MESSAGE,
        updatedAt: now,
      })
      .where(
        and(
          eq(sessionSegments.sessionId, session.id),
          eq(sessionSegments.transcriptionRunId, runId),
          eq(sessionSegments.audioStatus, "recording"),
        ),
      );
    // The session ends when its last clip did, not hours later when it was
    // stopped here.
    await tx
      .update(sessions)
      .set({
        status: "transcribing",
        endedAt: sql`coalesce((
          select max(coalesce(${sessionSegments.endedAt}, ${sessionSegments.recordedAt})::timestamptz)
          from ${sessionSegments} where ${sessionSegments.sessionId} = ${session.id}
        )::timestamp, now())`,
      })
      .where(eq(sessions.id, session.id));
    await tx
      .update(processingRuns)
      .set({ status: "transcribing", updatedAt: now })
      .where(and(eq(processingRuns.id, runId), eq(processingRuns.status, "recording")));
    await advanceTranscriptionBarrier(tx, runId);
    return { kind: "stopped" };
  });
}
