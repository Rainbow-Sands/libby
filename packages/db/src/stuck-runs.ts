import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, notInArray, sql } from "drizzle-orm";
import { db, type DatabaseTransaction } from "./client.ts";
import type { ProcessingRunStatus } from "./domain.ts";
import {
  JOB_QUEUES,
  SPEAKER_DETECTION_QUEUES,
  cancelUnfinishedRunJobs,
  cancelUnfinishedWorldJobs,
  enqueueCampaignBackfill,
  enqueueJob,
  enqueueJobs,
  enqueueWorldUpdate,
  findRunJobs,
  findWorldJobs,
  startJobQueue,
} from "./jobs.ts";
import type { TranscribeSegmentJob } from "./jobs.ts";
import { holdsUpWorldSql } from "./billing-wait-sql.ts";
import { releaseRun } from "./billing-waits.ts";
import { stuckRunRetryJobId, stuckSpeakerDetectionRetryJobId } from "./processing-state.ts";
import { utcClockTimestamp } from "./clock.ts";
import {
  campaignBillingWaits,
  handledSessionProblems,
  handledWorldHeads,
  processingRuns,
  sessionSegments,
  sessions,
  worldUpdates,
} from "./schema.ts";
import {
  STUCK_PROCESSING_MS,
  STUCK_RECORDING_MS,
  worldHeadActivitySql,
  worldHeadSql,
  worldNeedsRecapSql,
  worldWaitingSql,
} from "./session-problems.ts";
import { runActivitySql, stalledRecordingSql } from "./stuck-run-check.ts";
import { waitingTracks } from "./tracks.ts";
import { UNSAVED_CLIP_MESSAGE } from "./recording.ts";
import { advanceTranscriptionBarrier, takeOverClipsLeftBehind } from "./transcription.ts";
import { lostWorldJobs } from "./world-stall-check.ts";
import { lockWorld, worldUpdateRetry, type WorldUpdateRetry } from "./world-store.ts";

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
// jobs whose worker stopped beating are cancelled first, so pg-boss's supervisor
// doesn't bring one back to do hours of work beside the new one. A worker that is
// still at it does no harm: the first to finish is stored, and clips cut from
// different turns have different names (turnId in the worker).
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
  // A run listed because its billing wait should have ended (billingOverdueSql)
  // is started the way the sweep would have, however often this is clicked.
  const [parked] = await db
    .select({ status: processingRuns.status })
    .from(processingRuns)
    .where(and(eq(processingRuns.id, runId), isNotNull(processingRuns.billingWaitingSince)));
  if (parked) {
    return (await releaseRun(runId))
      ? { kind: "restarted", step: parked.status }
      : { kind: "moved" };
  }
  return db.transaction(async (tx): Promise<StuckRunRestart> => {
    // The run alone, in a statement of its own, and no session lock (the
    // lock order in AGENTS.md): the query below then reads the run and its
    // session in a fresh snapshot.
    await tx
      .select({ id: processingRuns.id })
      .from(processingRuns)
      .where(eq(processingRuns.id, runId))
      .for("update");
    const [run] = await tx
      .select({
        sessionId: processingRuns.sessionId,
        status: processingRuns.status,
        lastProgressMs: sql<number>`(extract(epoch from ${runActivitySql()}) * 1000)::float8`,
        stuck: sql<boolean>`${runActivitySql()} < now() - make_interval(secs => ${STUCK_PROCESSING_MS / 1000})`,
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
      .for("update", { of: processingRuns });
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
      // A per-player track still waiting to be cut into clips is stored
      // whole, so it is split again rather than lost.
      const tracks = await waitingTracks(tx, runId);
      await enqueueJobs(
        tx,
        JOB_QUEUES.splitTrack,
        tracks.map((track) => ({ id: randomUUID(), data: track })),
      );
      await tx
        .update(sessionSegments)
        .set({
          audioStatus: "failed",
          transcriptionStatus: "failed",
          transcribedAt: now,
          error: UNSAVED_CLIP_MESSAGE,
          updatedAt: now,
        })
        .where(
          and(
            eq(sessionSegments.sessionId, run.sessionId),
            eq(sessionSegments.transcriptionRunId, runId),
            eq(sessionSegments.audioStatus, "recording"),
            notInArray(
              sessionSegments.segmentId,
              tracks.map((track) => track.segmentId),
            ),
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
      const hasPublishedLines = await takeOverClipsLeftBehind(tx, runId);
      if (
        (await advanceTranscriptionBarrier(tx, runId, { hasPublishedLines })) &&
        jobs.ids.has(runId)
      ) {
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

export type StuckWorldUpdateRestart =
  // The campaign's world chain was queued again.
  | { kind: "restarted"; campaignId: string }
  // The chain stopped at a session from before session ledgers ("needs-recap"):
  // the campaign's recap backfill was started, which rewrites those sessions'
  // recaps oldest first and carries the world on as it goes.
  | { kind: "backfill-started"; campaignId: string }
  // The update moved since the page loaded, or is no longer pending.
  | { kind: "moved" }
  // The chain is waiting on something else: a run of the campaign in
  // progress (it starts the chain when it ends), or an earlier session the
  // world applies first.
  | { kind: "waiting" }
  // pg-boss still has a world job for the campaign queued, retrying or
  // running with a live heartbeat: the chain is alive.
  | { kind: "live-job" }
  // The world's ordering rules (worldUpdateRetry) refuse it: a later session
  // has been applied since, or the session itself is not finished.
  | { kind: Exclude<WorldUpdateRetry, "available" | "notes-withheld"> };

// Wakes a campaign's world chain that stopped, as listStuckWorldUpdates lists
// it: at a pending update (held or retrying) that lost its job, or at a
// session with no world update yet (restartWorldHead, below, where
// `lastProgressMs` is the chain's last move, worldHeadActivitySql). For a
// pending update `lastProgressMs` is the time the failures page showed (the
// update's updated_at); the restart only happens while that is still the
// update's newest change, more than
// STUCK_PROCESSING_MS ago, and pg-boss has no live world job for the
// campaign. It follows the world's ordering rules like an admin's retry of a
// failed update (retryWorldUpdate): under the world lock, only while the
// session is done and no later session has been applied, so the chain picks
// it up next, in order.
//
// The update keeps its wait and attempts: waiting_for still tells the
// session page why it is held, and waiting_since keeps the worker's give-up
// clock (heldTooLong) counting from the first hold. Old world jobs whose
// worker stopped beating are cancelled first, so one can't come back beside
// the new one.
export async function restartStuckWorldUpdate(
  sessionId: string,
  lastProgressMs: number,
): Promise<StuckWorldUpdateRestart> {
  await startJobQueue();
  const result = await db.transaction(async (tx): Promise<StuckWorldUpdateRestart> => {
    const [current] = await tx
      .select({ campaignId: worldUpdates.campaignId })
      .from(worldUpdates)
      .where(eq(worldUpdates.sessionId, sessionId));
    if (!current) return restartWorldHead(tx, sessionId, lastProgressMs);
    const { campaignId } = current;
    // Under the world lock no later session is applied, and no hand edit
    // writes, between the checks and the restart.
    await lockWorld(tx, campaignId);
    const [update] = await tx
      .select({
        status: worldUpdates.status,
        retry: worldUpdateRetry,
        lastProgressMs: sql<number>`(extract(epoch from ${worldUpdates.updatedAt}) * 1000)::float8`,
        stuck: sql<boolean>`${worldUpdates.updatedAt} < (now() at time zone 'UTC') - make_interval(secs => ${STUCK_PROCESSING_MS / 1000})`,
        waiting: sql<boolean>`${worldWaitingSql}`,
      })
      .from(worldUpdates)
      .innerJoin(sessions, eq(sessions.id, worldUpdates.sessionId))
      .where(eq(worldUpdates.sessionId, sessionId))
      .for("update", { of: worldUpdates });
    if (!update || update.status !== "pending") return { kind: "moved" };
    // With its notes withheld the chain skips the session, and goes on.
    if (update.retry !== "available" && update.retry !== "notes-withheld") {
      return { kind: update.retry };
    }
    if (!update.stuck) return { kind: "moved" };
    if (Math.floor(update.lastProgressMs) !== Math.floor(lastProgressMs)) return { kind: "moved" };
    if (update.waiting) return { kind: "waiting" };

    const jobs = await findWorldJobs(tx, campaignId);
    if (jobs.live > 0) return { kind: "live-job" };

    await cancelUnfinishedWorldJobs(tx, campaignId);
    // The queue keeps one queued world job per campaign. With none live and
    // the dead ones cancelled this one is sent; if pg-boss still refuses it
    // as a duplicate, a job is waiting after all. That answer still commits
    // the transaction, and with it the cancelling of dead jobs above, which
    // is harmless: their workers stopped beating, and the job pg-boss kept
    // is there to run the chain. The update is not
    // touched, so the page's restart stays available.
    if (!(await enqueueWorldUpdate({ campaignId }, 0, tx))) return { kind: "live-job" };
    // A billing wait the sweep never ended goes with it; the chain checks
    // billing again and waits again if it must.
    await tx
      .delete(campaignBillingWaits)
      .where(
        and(
          eq(campaignBillingWaits.campaignId, campaignId),
          eq(campaignBillingWaits.work, "world"),
        ),
      );
    // Touching the update makes it the newest change, so the same restart
    // sent again finds the progress moved and does nothing.
    await tx
      .update(worldUpdates)
      .set({ updatedAt: utcClockTimestamp() })
      .where(eq(worldUpdates.sessionId, sessionId));
    return { kind: "restarted", campaignId };
  });
  // A restart at a session with no world update changes nothing the empty
  // world's quiet check reads (getWorldProgress' stopped), so the memo's
  // "no live job" would keep saying the chain stopped for up to a minute.
  // Once the job is committed, the next reader asks the job table again.
  if (result.kind === "restarted" || result.kind === "backfill-started") {
    lostWorldJobs.forget(result.campaignId);
  }
  return result;
}

// Wakes a campaign's world chain that stopped at a session with no world
// update yet ("not-started" or "needs-recap" in listStuckWorldUpdates), by
// the same rules as listing it: under the world lock, only while that session
// is still the one the chain takes next (worldHeadSql) with no world update,
// no run of the campaign is in progress, the chain's last move is still the
// one the page showed (worldHeadActivitySql) and more than
// STUCK_PROCESSING_MS ago, and pg-boss has no live world job for the
// campaign.
//
// A session the chain passes or writes from its ledger gets the campaign's
// world job, which takes it next, in order. A session from before ledgers
// gets the campaign's recap backfill (as scripts/backfill-recaps.ts starts
// it): it rewrites the recaps of the campaign's sessions from before
// ledgers oldest first, waits for the world to apply each session before the
// next, moves past a rewrite that fails, and queues the world job when it is
// done. Either way a second click finds the job (live-job) and does nothing.
async function restartWorldHead(
  tx: DatabaseTransaction,
  sessionId: string,
  lastProgressMs: number,
): Promise<StuckWorldUpdateRestart> {
  const [session] = await tx
    .select({ campaignId: sessions.campaignId })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  if (!session) return { kind: "moved" };
  const { campaignId } = session;
  await lockWorld(tx, campaignId);
  // Raw SQL, so every column names its table: the shared fragments' subqueries
  // have columns of the same names.
  const activity = worldHeadActivitySql(sql`${sessions}.id`, sql`${sessions}.campaign_id`);
  const [head] = await tx.execute<{
    is_head: boolean;
    has_update: boolean;
    active_run: boolean;
    needs_recap: boolean;
    last_progress_ms: number;
    stuck: boolean;
  }>(sql`
    select ${sessions}.id = ${worldHeadSql(sql`${sessions}.campaign_id`)} as is_head,
      exists (
        select 1 from ${worldUpdates} update_row where update_row.session_id = ${sessions}.id
      ) as has_update,
      exists (
        select 1 from ${sessions} active
        where active.campaign_id = ${sessions}.campaign_id
          and ${holdsUpWorldSql(sql`${sessions}.started_at`)}
      ) as active_run,
      ${worldNeedsRecapSql} as needs_recap,
      (extract(epoch from ${activity}) * 1000)::float8 as last_progress_ms,
      ${activity} < (now() at time zone 'UTC') - make_interval(secs => ${STUCK_PROCESSING_MS / 1000}) as stuck
    from ${sessions}
    where ${sessions}.id = ${sessionId}
    for update of ${sessions}
  `);
  if (!head || !head.is_head || head.has_update) return { kind: "moved" };
  if (head.active_run) return { kind: "waiting" };
  if (!head.stuck) return { kind: "moved" };
  if (Math.floor(head.last_progress_ms) !== Math.floor(lastProgressMs)) return { kind: "moved" };

  const jobs = await findWorldJobs(tx, campaignId);
  if (jobs.live > 0) return { kind: "live-job" };
  await cancelUnfinishedWorldJobs(tx, campaignId);
  // As in restartStuckWorldUpdate: a duplicate means a job is waiting after all.
  if (head.needs_recap) {
    if (!(await enqueueCampaignBackfill({ campaignId }, 0, tx))) return { kind: "live-job" };
    // Should the rewriting be lost, a "Mark handled" from before must not hide it.
    await tx.delete(handledWorldHeads).where(eq(handledWorldHeads.campaignId, campaignId));
    return { kind: "backfill-started", campaignId };
  }
  if (!(await enqueueWorldUpdate({ campaignId }, 0, tx))) return { kind: "live-job" };
  return { kind: "restarted", campaignId };
}

export type LostRecordingStop =
  | { kind: "stopped" }
  // The session is no longer recording or closing, or belongs to another run
  // now (already stopped: a second click), or is closing but not long enough
  // to be stuck.
  | { kind: "moved" }
  // The bot showed the recording alive within recordingStallMs() (a clip or
  // a heartbeat), or a closing session saved a clip within
  // STUCK_PROCESSING_MS: it may still be recording, so it is left running.
  | { kind: "still-recording" };

// Closes a recording the bot lost and processes the clips it saved, the same
// way the bot closes one (`beginClosingSession` then `finishClosingSession`).
// Only a stalled recording (stalledRecordingSql: no clip and no heartbeat for
// recordingStallMs()) or a session still closing STUCK_RECORDING_MS after it
// started, with no clip activity for STUCK_PROCESSING_MS, can be stopped. The
// evidence is read again after the session row is locked, in a statement of
// its own, so it sees a heartbeat or clip committed while the lock was
// awaited: a bot still in voice is never cut off. Clips whose audio never
// finished saving become gaps. If the bot comes back afterwards, its
// heartbeat and new clips are refused (the session no longer records), the
// refused heartbeat ends its side of the recording, and its /stop finds the
// session closed and changes nothing. A clip it was already recording is
// still saved (markSegmentReady): transcribed while the run is still
// transcribing, otherwise kept as a failed clip to transcribe later.
export async function stopLostRecording(runId: string): Promise<LostRecordingStop> {
  await startJobQueue();
  return db.transaction(async (tx): Promise<LostRecordingStop> => {
    // The run first, then the session (the lock order in AGENTS.md), so a
    // writer holding the run while it updates the session (failRun) is
    // waited for, not deadlocked with. The session's no key update lock
    // holds off the bot's heartbeat and clip registration (which takes a
    // share lock on the session) until this commits, but not a late clip's
    // key share lock, which then waits on the run.
    await tx
      .select({ id: processingRuns.id })
      .from(processingRuns)
      .where(eq(processingRuns.id, runId))
      .for("update");
    const [locked] = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(eq(sessions.activeRunId, runId), inArray(sessions.status, ["recording", "closing"])),
      )
      .for("no key update");
    if (!locked) return { kind: "moved" };
    const [session] = await tx
      .select({
        id: sessions.id,
        status: sessions.status,
        stalled: sql<boolean>`${stalledRecordingSql()}`,
        oldEnough: sql<boolean>`${sessions.startedAt} < now() - make_interval(secs => ${STUCK_RECORDING_MS / 1000})`,
        recentClips: sql<boolean>`exists (
          select 1 from ${sessionSegments}
          where ${sessionSegments.sessionId} = ${sessions.id}
            and ${sessionSegments.updatedAt} >= now() - make_interval(secs => ${STUCK_PROCESSING_MS / 1000})
        )`,
      })
      .from(sessions)
      .where(eq(sessions.id, locked.id));
    if (!session) return { kind: "moved" };
    if (session.status === "recording" && !session.stalled) return { kind: "still-recording" };
    if (session.status === "closing") {
      if (!session.oldEnough) return { kind: "moved" };
      if (session.recentClips) return { kind: "still-recording" };
    }
    // The stall is dealt with: a "Mark handled" it was given must not hide a
    // later stuck step of the same run.
    await tx
      .delete(handledSessionProblems)
      .where(
        and(eq(handledSessionProblems.runId, runId), eq(handledSessionProblems.kind, "stuck")),
      );

    const now = new Date();
    await tx
      .update(sessionSegments)
      .set({
        audioStatus: "failed",
        transcriptionStatus: "failed",
        transcribedAt: now,
        error: UNSAVED_CLIP_MESSAGE,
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
        recordingStoppedAt: now,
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
