import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import type { SessionArtifactRef, SessionArtifactWrite } from "./artifacts.ts";
import { db, type DatabaseTransaction } from "./client.ts";
import type {
  HoldReason,
  NotificationStatus,
  ProcessingRunKind,
  ProcessingRunStatus,
} from "./domain.ts";
import {
  processingRuns,
  sessionArtifacts,
  sessionSegments,
  sessions,
  worldUpdates,
} from "./schema.ts";
import {
  JOB_QUEUES,
  endJobAttempt,
  enqueueJob,
  enqueueJobs,
  enqueueMissingRunJobs,
  enqueueMissingSpeakerDetectionJobs,
  enqueueMissingTrackSplitJobs,
  enqueueWorldUpdate,
  startJobQueue,
  type AdvanceProcessingRunJob,
  type TranscribeSegmentJob,
} from "./jobs.ts";
import { recapLinkJobId, waitingRunJobId } from "./processing-state.ts";
import type { SessionRecap } from "./session-notes.ts";
import { failRun } from "./run-failure.ts";
import { laterRunNotification, NOTICE_DELAY_SECONDS } from "./run-notification.ts";
import { laterRunSession, laterRunSessionStatus } from "./run-session-status.ts";
import { markProcessingRunWaiting } from "./run-waiting.ts";
import { namesChangedSql, notesHoldLeftOutSql, sessionNamingSql } from "./speaker-naming.ts";
import { nothingToRecapSql } from "./silent-transcript.ts";
import { runJobAliveSql } from "./stuck-run-check.ts";
import { useNewNames } from "./speakers.ts";
import { waitingTracks } from "./tracks.ts";
import {
  clipsLeftOut,
  advanceTranscriptionBarrier,
  everyoneLeftOut,
  hasLinesNow,
  hasTranscribedLines,
  takeOverClipsLeftBehind,
  lockRun,
} from "./transcription.ts";
import {
  lockWorld,
  putAwayNotes,
  putAwayNotesLeftBehind,
  rejoinWorld,
  rejoinWorldAfter,
  requeueWorldUpdate,
  skipWithoutNotes,
} from "./world-requeue.ts";

function toArtifactRef(
  artifact: typeof sessionArtifacts.$inferSelect | undefined,
): SessionArtifactRef | null {
  if (!artifact) return null;
  return {
    id: artifact.id,
    kind: artifact.kind,
    bucket: artifact.bucket,
    objectKey: artifact.objectKey,
    contentType: artifact.contentType,
    formatVersion: artifact.formatVersion,
    byteSize: artifact.byteSize,
    sha256: artifact.sha256,
  };
}

export interface ProcessingRunData {
  id: string;
  sessionId: string;
  campaignId: string;
  kind: ProcessingRunKind;
  status: ProcessingRunStatus;
  sourceTranscriptArtifact: SessionArtifactRef | null;
  generatedTranscriptArtifact: SessionArtifactRef | null;
  generatedLedgerArtifact: SessionArtifactRef | null;
  recap: string | null;
  title: string | null;
  notificationChannelId: string | null;
  notificationStatus: NotificationStatus | null;
  // Whether an earlier run of the session posted its failure notice, so the
  // recap link says Libby got there after all.
  failureNoticePosted: boolean;
  // Set while the run is paused for the AI settings or an outage.
  waitingFor: HoldReason | null;
  waitingSince: Date | null;
  // Which names the session's voices have now (speaker-naming.ts), and
  // whether the run's transcript has others (useNewNames).
  naming: string | null;
  namesChanged: boolean;
  startedAt: Date;
}

export async function getProcessingRun(runId: string): Promise<ProcessingRunData | null> {
  const [run] = await db
    .select({
      id: processingRuns.id,
      sessionId: processingRuns.sessionId,
      campaignId: sessions.campaignId,
      kind: processingRuns.kind,
      status: processingRuns.status,
      sourceTranscriptArtifactId: processingRuns.sourceTranscriptArtifactId,
      recap: processingRuns.recap,
      title: processingRuns.title,
      notificationChannelId: processingRuns.notificationChannelId,
      notificationStatus: processingRuns.notificationStatus,
      failureNoticePosted: sql<boolean>`exists (
        select 1 from processing_runs notice
        where notice.session_id = ${processingRuns.sessionId}
          and notice.id <> ${processingRuns.id}
          and notice.status = 'failed'
          and notice.notification_status = 'completed'
      )`,
      waitingFor: processingRuns.waitingFor,
      waitingSince: processingRuns.waitingSince,
      naming: sessionNamingSql(sql`${processingRuns.sessionId}`),
      namesChanged: namesChangedSql(),
      startedAt: sessions.startedAt,
    })
    .from(processingRuns)
    .innerJoin(sessions, eq(processingRuns.sessionId, sessions.id))
    .where(eq(processingRuns.id, runId))
    .limit(1);
  if (!run) return null;

  const artifactPredicate = run.sourceTranscriptArtifactId
    ? or(
        eq(sessionArtifacts.generatedByRunId, run.id),
        eq(sessionArtifacts.id, run.sourceTranscriptArtifactId),
      )
    : eq(sessionArtifacts.generatedByRunId, run.id);
  const artifacts = await db.select().from(sessionArtifacts).where(artifactPredicate);

  return {
    id: run.id,
    sessionId: run.sessionId,
    campaignId: run.campaignId,
    kind: run.kind,
    status: run.status,
    sourceTranscriptArtifact: toArtifactRef(
      artifacts.find((artifact) => artifact.id === run.sourceTranscriptArtifactId),
    ),
    generatedTranscriptArtifact: toArtifactRef(
      artifacts.find(
        (artifact) => artifact.generatedByRunId === run.id && artifact.kind === "transcript",
      ),
    ),
    generatedLedgerArtifact: toArtifactRef(
      artifacts.find(
        (artifact) => artifact.generatedByRunId === run.id && artifact.kind === "session_ledger",
      ),
    ),
    recap: run.recap,
    title: run.title,
    notificationChannelId: run.notificationChannelId,
    notificationStatus: run.notificationStatus,
    failureNoticePosted: run.failureNoticePosted,
    waitingFor: run.waitingFor ?? null,
    waitingSince: run.waitingSince ?? null,
    naming: run.naming,
    namesChanged: run.namesChanged,
    startedAt: run.startedAt,
  };
}

// A session's first transcript is published as soon as it is aggregated,
// because nothing older can be replaced: if the run then fails in inference,
// the session page still shows the transcript and "Regenerate recap" can start
// from it instead of transcribing every clip again. A session that already has
// a published transcript keeps it until this run completes, so a failed
// re-transcription leaves the old results intact.
export async function storeAggregatedTranscript(
  runId: string,
  artifact: SessionArtifactWrite,
  // ProcessingRunData's naming, read before the names in the transcript were.
  transcriptNaming: string | null = null,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const publishedTranscript = tx
      .select({ id: sessionArtifacts.id })
      .from(sessionArtifacts)
      .where(
        and(
          eq(sessionArtifacts.sessionId, processingRuns.sessionId),
          eq(sessionArtifacts.kind, "transcript"),
          eq(sessionArtifacts.isCurrent, true),
        ),
      );
    const [run] = await tx
      .select({
        sessionId: processingRuns.sessionId,
        status: processingRuns.status,
        hasPublishedTranscript: sql<boolean>`exists (${publishedTranscript})`,
      })
      .from(processingRuns)
      .where(eq(processingRuns.id, runId))
      .for("update");
    if (!run || run.status !== "aggregating") return false;

    const withGaps = { ...artifact, gapSegmentIds: await clipsLeftOut(tx, run.sessionId, runId) };
    await tx
      .insert(sessionArtifacts)
      .values({
        sessionId: run.sessionId,
        generatedByRunId: runId,
        kind: "transcript",
        isCurrent: !run.hasPublishedTranscript,
        ...withGaps,
      })
      .onConflictDoUpdate({
        target: [sessionArtifacts.generatedByRunId, sessionArtifacts.kind],
        set: withGaps,
      });

    const updated = await tx
      .update(processingRuns)
      .set({
        status: "summarizing",
        transcriptNaming,
        updatedAt: new Date(),
      })
      .where(and(eq(processingRuns.id, runId), eq(processingRuns.status, "aggregating")))
      .returning({ sessionId: processingRuns.sessionId });
    if (!updated[0]) return false;
    await tx
      .update(sessions)
      .set({ status: laterRunSessionStatus("summarizing") })
      .where(and(eq(sessions.id, updated[0].sessionId), eq(sessions.activeRunId, runId)));
    return true;
  });
}

export async function storeRunLedger(
  runId: string,
  artifact: SessionArtifactWrite,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [run] = await tx
      .select({ sessionId: processingRuns.sessionId, status: processingRuns.status })
      .from(processingRuns)
      .where(eq(processingRuns.id, runId))
      .for("update");
    if (!run || run.status !== "summarizing") return false;

    await tx
      .insert(sessionArtifacts)
      .values({
        sessionId: run.sessionId,
        generatedByRunId: runId,
        kind: "session_ledger",
        ...artifact,
      })
      .onConflictDoUpdate({
        target: [sessionArtifacts.generatedByRunId, sessionArtifacts.kind],
        set: artifact,
      });

    const rows = await tx
      .update(processingRuns)
      .set({
        status: "recapping",
        ledgerNaming: sql`${processingRuns.transcriptNaming}`,
        keptAnswer: null,
        updatedAt: new Date(),
      })
      .where(and(eq(processingRuns.id, runId), eq(processingRuns.status, "summarizing")))
      .returning({ id: processingRuns.id });
    return rows.length > 0;
  });
}

export async function storeRunRecap(
  runId: string,
  recap: string,
  recapSections: SessionRecap,
): Promise<boolean> {
  const rows = await db
    .update(processingRuns)
    .set({
      recap,
      recapSections,
      recapNaming: sql`${processingRuns.transcriptNaming}`,
      status: "titling",
      updatedAt: new Date(),
    })
    .where(and(eq(processingRuns.id, runId), eq(processingRuns.status, "recapping")))
    .returning({ id: processingRuns.id });
  return rows.length > 0;
}

export async function storeRunTitle(runId: string, title: string): Promise<boolean> {
  const rows = await db
    .update(processingRuns)
    .set({ title, updatedAt: new Date() })
    .where(and(eq(processingRuns.id, runId), eq(processingRuns.status, "titling")))
    .returning({ id: processingRuns.id });
  return rows.length > 0;
}

// False when the run is not at its end, or when voices were renamed since its
// transcript was made: then it is back at aggregating, and its job goes on. So
// it is when a job that read a transcript without lines ends the run after
// another job, or a voice brought back, gave it some.
export async function completeProcessingRun(runId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const run = await lockRunToPublish(tx, runId);
    if (!run || !["aggregating", "summarizing", "titling"].includes(run.status)) return false;
    if (await useNewNames(runId, tx)) return false;
    if (run.status === "titling") return publishRun(tx, run);
    if (await hasLinesNow(tx, runId)) {
      await tx
        .update(processingRuns)
        .set({ status: "aggregating", keptAnswer: null, updatedAt: new Date() })
        .where(eq(processingRuns.id, runId));
      return false;
    }
    // A run that never reached titling has no lines, so no recap. One it wrote
    // before going back for names is out of date, as are the notes it made
    // then. The run keeps neither: transcriptSilentSql goes by its recap.
    const nothing = { recap: null, recapSections: null, title: null };
    await tx
      .update(processingRuns)
      .set({ ...nothing, recapNaming: null })
      .where(eq(processingRuns.id, runId));
    if (!(await publishRun(tx, { ...run, ...nothing }))) return false;
    await retireNotes(tx, run);
    if (run.worldCampaignId) {
      // Notes it left may be usable again: a voice left out was brought back.
      await rejoinWorld(tx, run.sessionId, run.worldCampaignId);
      await skipWithoutNotes(tx, run.sessionId);
    }
    return true;
  });
}

// The session's notes once a run without lines has published. A
// re-transcription that found no speech keeps the ones there were. But when
// there are no lines because voices are left out, or the notes may hold what
// one left out since said (notesHoldLeftOutSql), nothing reads them any more.
// Notes the run made itself, before it went back for names, always go.
async function retireNotes(tx: DatabaseTransaction, run: RunToPublish): Promise<void> {
  const leftOut = await hasTranscribedLines(run.id, tx);
  await putAwayNotes(
    tx,
    run.sessionId,
    sql`(${leftOut} or ${sessionArtifacts.generatedByRunId} = ${run.id} or exists (
      select 1 from ${sessions} where ${sessions.id} = ${run.sessionId} and ${notesHoldLeftOutSql()}
    ))`,
  );
}

type RunToPublish = NonNullable<Awaited<ReturnType<typeof lockRunToPublish>>>;

async function lockRunToPublish(tx: DatabaseTransaction, runId: string) {
  const [run] = await tx
    .select({
      id: processingRuns.id,
      sessionId: processingRuns.sessionId,
      status: processingRuns.status,
      recap: processingRuns.recap,
      recapSections: processingRuns.recapSections,
      title: processingRuns.title,
      notificationStatus: processingRuns.notificationStatus,
      // The campaign of the session's world update while it is failed or
      // skipped, or pending and so could still be before this run commits.
      worldCampaignId: worldUpdates.campaignId,
    })
    .from(processingRuns)
    .leftJoin(
      worldUpdates,
      and(
        eq(worldUpdates.sessionId, processingRuns.sessionId),
        inArray(worldUpdates.status, ["failed", "skipped", "pending"]),
      ),
    )
    .where(eq(processingRuns.id, runId))
    .for("update", { of: processingRuns });
  return run;
}

// Makes a run's results the session's. `failure` is set when the run could
// not write its recap again (publishWrittenRecap), and stays on it.
async function publishRun(
  tx: DatabaseTransaction,
  run: RunToPublish,
  failure?: string,
): Promise<boolean> {
  // A session whose world update failed or was skipped gets it back once this run has
  // published, read from the new ledger and recap. The world lock comes
  // before the session row, as in hand edits, so the two cannot deadlock.
  if (run.worldCampaignId) await lockWorld(tx, run.worldCampaignId);

  const generatedArtifacts = await tx
    .select({ kind: sessionArtifacts.kind })
    .from(sessionArtifacts)
    .where(
      and(
        eq(sessionArtifacts.generatedByRunId, run.id),
        eq(sessionArtifacts.sessionId, run.sessionId),
      ),
    );

  const updated = await tx
    .update(sessions)
    .set({
      recap: run.recap,
      recapSections: run.recapSections,
      // A run that went back before it chose a title keeps the session's.
      title: failure !== undefined && run.title === null ? sql`${sessions.title}` : run.title,
      status: "done",
      activeRunId: null,
    })
    .where(and(eq(sessions.id, run.sessionId), eq(sessions.activeRunId, run.id)))
    .returning({ id: sessions.id });
  if (!updated[0]) return false;

  if (generatedArtifacts.length > 0) {
    await tx
      .update(sessionArtifacts)
      .set({ isCurrent: false })
      .where(
        and(
          eq(sessionArtifacts.sessionId, run.sessionId),
          inArray(
            sessionArtifacts.kind,
            generatedArtifacts.map(({ kind }) => kind),
          ),
        ),
      );
    await tx
      .update(sessionArtifacts)
      .set({ isCurrent: true })
      .where(
        and(
          eq(sessionArtifacts.generatedByRunId, run.id),
          eq(sessionArtifacts.sessionId, run.sessionId),
        ),
      );
  }

  await tx
    .update(processingRuns)
    .set({
      status: "done",
      error: failure ?? null,
      keptAnswer: null,
      ...(failure === undefined
        ? {}
        : {
            failedStep: run.status,
            waitingFor: null,
            waitingSince: null,
            waitingReasonSince: null,
            billingWaitingSince: null,
          }),
      updatedAt: new Date(),
      finishedAt: new Date(),
    })
    .where(eq(processingRuns.id, run.id));
  // Only when this run wrote a new ledger (a re-transcription that found
  // no speech has none), and only while no later session has been
  // applied, as an admin's retry; otherwise it stays as it is.
  if (run.worldCampaignId && generatedArtifacts.some(({ kind }) => kind === "session_ledger")) {
    await requeueWorldUpdate(tx, run.sessionId, run.worldCampaignId, ["failed", "skipped"]);
  }
  return true;
}

// What became of a run that failed for good: "failed", "published" (it had
// gone back for new names, so the recap it wrote before was published), or
// null when it had already finished.
export type FailedRunOutcome = "failed" | "published" | null;

export async function failProcessingRun(runId: string, message: string): Promise<FailedRunOutcome> {
  await startJobQueue();
  return db.transaction((tx) =>
    rejoinWorldAfter(tx, runId, async () => {
      const outcome = (await publishWrittenRecap(tx, runId, message))
        ? "published"
        : (await failRun(tx, runId, message))
          ? "failed"
          : null;
      if (outcome) await retireNotesOfNobody(tx, runId);
      return outcome;
    }),
  );
}

// When everyone is left out, a run that failed can't publish its transcript
// without lines, but the session's notes go all the same: they hold only what
// voices left out said. Its old transcript and recap stay, listed as having old
// names. A voice brought back starts a run that writes new notes
// (namesInUseSql).
async function retireNotesOfNobody(tx: DatabaseTransaction, runId: string): Promise<void> {
  const [run] = await tx
    .select({ sessionId: processingRuns.sessionId })
    .from(processingRuns)
    .where(eq(processingRuns.id, runId));
  if (!run || !(await everyoneLeftOut(tx, run.sessionId))) return;
  await putAwayNotes(tx, run.sessionId);
  await skipWithoutNotes(tx, run.sessionId);
}

// A run that went back for new names already has a recap, with the names from
// before. When a step it repeats fails for good, that recap is published
// rather than lost. The run keeps its error and the step that failed, and its
// recap_naming says the recap lacks the new names, so the session page says
// so and the failures page lists it (speaker-naming.ts). The world and the
// recap link then go on as after any run that finished.
async function publishWrittenRecap(
  tx: DatabaseTransaction,
  runId: string,
  message: string,
): Promise<boolean> {
  const [written] = await tx
    .select({
      status: processingRuns.status,
      recap: processingRuns.recap,
      title: processingRuns.title,
    })
    .from(processingRuns)
    .where(eq(processingRuns.id, runId))
    .for("update");
  if (!written?.recap) return false;
  // Only going back leaves a recap on a run before titling, or a title on one
  // still choosing it. (One that has just chosen its title is finished too.)
  const wentBack =
    ["aggregating", "summarizing", "recapping"].includes(written.status) ||
    (written.status === "titling" && written.title !== null);
  if (!wentBack) return false;
  const run = await lockRunToPublish(tx, runId);
  if (!run || !(await publishRun(tx, run, message))) return false;

  const [session] = await tx
    .select({ campaignId: sessions.campaignId })
    .from(sessions)
    .where(eq(sessions.id, run.sessionId));
  if (session) await enqueueWorldUpdate({ campaignId: session.campaignId }, 0, tx);
  if (run.notificationStatus === "pending") {
    await enqueueJob(
      tx,
      JOB_QUEUES.advanceProcessingRun,
      { runId, notice: "ready" },
      recapLinkJobId(runId),
    );
  }
  return true;
}

// Keeps the latest retryable error on a run that is still going, so a run that
// later runs out of retries can say what went wrong. A run that was held is
// now spending its attempts, so it stops saying it waits; the hold's time
// stays, as in interruptProcessingRunWait, so a hold that comes back keeps
// the give-up clock it had. Returns false when the run has already finished.
export async function recordProcessingRunError(runId: string, message: string): Promise<boolean> {
  const rows = await db
    .update(processingRuns)
    .set({ error: message, waitingFor: null, waitingReasonSince: null, updatedAt: new Date() })
    .where(and(eq(processingRuns.id, runId), notInArray(processingRuns.status, ["done", "failed"])))
    .returning({ id: processingRuns.id });
  return rows.length > 0;
}

// Leaves a run at its stage when it cannot go on yet (no model is set for its
// job) and checks it again after a delay, instead of spending the job's
// retries. The reason is kept on the run (waiting_for) so the session page can
// say what it is waiting for, and the message as its error. A run that
// finished meanwhile stops waiting. The next job's id is derived from this
// one, so a redelivered job does not start a second chain of checks.
// This job ends along with it (endJobAttempt), so the run always has one; a worker
// that had lost the job changes nothing.
export async function waitProcessingRun(
  runId: string,
  attempt: { id: string; retryCount: number },
  reason: HoldReason,
  message: string,
  delaySeconds: number,
  slowHolds?: number,
): Promise<void> {
  await startJobQueue();
  await db.transaction(async (tx) => {
    await lockRun(tx, runId);
    if (!(await endJobAttempt(tx, JOB_QUEUES.advanceProcessingRun, attempt))) return;
    if (!(await markProcessingRunWaiting(tx, runId, reason, message))) return;
    await enqueueJob(
      tx,
      JOB_QUEUES.advanceProcessingRun,
      { runId, ...(slowHolds ? { slowHolds } : {}) },
      waitingRunJobId(attempt.id),
      delaySeconds,
    );
  });
}

// Queues the job that posts a finished run's recap link to the /start
// channel. It has its own retries, so an outage that used up most of a run's
// attempts does not leave the link a few short ones. A recording in which
// nobody spoke has no recap; its notice waits for the bot to say so itself
// (settleNoSpeechNotice).
export async function enqueueRecapLinkNotice(runId: string): Promise<void> {
  const boss = await startJobQueue();
  const [run] = await db
    .select({ kind: processingRuns.kind, recap: processingRuns.recap })
    .from(processingRuns)
    .where(eq(processingRuns.id, runId));
  const noSpeech = run?.kind === "recording" && !run.recap;
  await boss.send(
    JOB_QUEUES.advanceProcessingRun,
    { runId, notice: "ready" },
    { id: recapLinkJobId(runId), ...(noSpeech ? { startAfter: NOTICE_DELAY_SECONDS } : {}) },
  );
}

// Fails a run whose job used up its retries, keeping the last recorded error.
// A finished run keeps its recap: if its recap link job used up its retries,
// only the notification is marked failed; if another job died after the run
// finished, the link still gets its own job.
export async function exhaustProcessingRun(
  job: AdvanceProcessingRunJob,
  message: string,
): Promise<FailedRunOutcome> {
  const [run] = await db
    .select({
      status: processingRuns.status,
      error: processingRuns.error,
      notificationStatus: processingRuns.notificationStatus,
    })
    .from(processingRuns)
    .where(eq(processingRuns.id, job.runId));
  if (run?.status === "done") {
    if (run.notificationStatus !== "pending") return null;
    if (job.notice === "ready") {
      await markNotificationFailed(job.runId, "Posting the recap link exhausted its retry limit");
    } else {
      await enqueueRecapLinkNotice(job.runId);
    }
    return null;
  }
  return failProcessingRun(job.runId, run?.error ? `${message}: ${run.error}` : message);
}

export async function startInferenceRegeneration(sessionId: string): Promise<string> {
  await startJobQueue();
  const runId = randomUUID();
  await db.transaction(async (tx) => {
    const [session] = await tx
      .select({ activeRunId: sessions.activeRunId, nothingToRecap: nothingToRecapSql() })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .for("update");
    if (!session) throw new Error(`Session ${sessionId} was not found`);
    if (session.activeRunId) throw new Error(`Session ${sessionId} is already being processed`);
    if (session.nothingToRecap) throw new Error(`Session ${sessionId} has no lines to recap`);
    const [transcriptArtifact] = await tx
      .select({
        id: sessionArtifacts.id,
        // The names in it, from the run that made it. When the session's have
        // changed since (a rewrite for them failed), this run goes back for
        // them (useNewNames).
        naming: sql<string | null>`(
          select "maker"."transcript_naming" from "processing_runs" "maker"
          where "maker"."id" = "session_artifacts"."generated_by_run_id"
        )`,
      })
      .from(sessionArtifacts)
      .where(
        and(
          eq(sessionArtifacts.sessionId, sessionId),
          eq(sessionArtifacts.kind, "transcript"),
          eq(sessionArtifacts.isCurrent, true),
        ),
      )
      .limit(1);
    if (!transcriptArtifact) throw new Error(`Session ${sessionId} has no transcript`);

    await tx.insert(processingRuns).values({
      id: runId,
      sessionId,
      kind: "inference",
      status: "summarizing",
      sourceTranscriptArtifactId: transcriptArtifact.id,
      transcriptNaming: transcriptArtifact.naming,
      ...(await laterRunNotification(tx, sessionId)),
    });
    await tx
      .update(sessions)
      .set({ activeRunId: runId, ...laterRunSession("summarizing") })
      .where(eq(sessions.id, sessionId));
    await enqueueJob(tx, JOB_QUEUES.advanceProcessingRun, { runId }, runId);
  });
  return runId;
}

export async function reconcilePendingJobs(): Promise<void> {
  await startJobQueue();
  await putAwayNotesLeftBehind();
  await db.transaction(async (tx) => {
    // Held runs and speaker detection that lost their job.
    const withoutJob = await tx
      .select({ id: processingRuns.id })
      .from(processingRuns)
      .innerJoin(sessions, eq(sessions.activeRunId, processingRuns.id))
      .where(
        and(
          or(eq(processingRuns.status, "detecting"), isNotNull(processingRuns.waitingFor)),
          sql`not ${runJobAliveSql()}`,
        ),
      );

    const segments = await tx
      .select({
        sessionId: sessionSegments.sessionId,
        runId: sessionSegments.transcriptionRunId,
        segmentId: sessionSegments.segmentId,
        jobId: sessionSegments.transcriptionJobId,
      })
      .from(sessionSegments)
      .innerJoin(processingRuns, eq(sessionSegments.transcriptionRunId, processingRuns.id))
      .innerJoin(sessions, eq(processingRuns.sessionId, sessions.id))
      .where(
        and(
          eq(sessionSegments.audioStatus, "ready"),
          inArray(sessionSegments.transcriptionStatus, ["pending", "processing"]),
          inArray(processingRuns.status, ["recording", "transcribing"]),
          eq(sessions.activeRunId, processingRuns.id),
          // A clip parked for billing has no job on purpose (parkSegment).
          or(
            isNull(processingRuns.billingWaitingSince),
            isNotNull(sessionSegments.transcriptionJobId),
          ),
        ),
      );

    const transcriptionJobs: { id: string; data: TranscribeSegmentJob }[] = [];
    for (const segment of segments) {
      if (!segment.runId) continue;
      const jobId = segment.jobId ?? randomUUID();
      if (!segment.jobId) {
        await tx
          .update(sessionSegments)
          .set({ transcriptionJobId: jobId, updatedAt: new Date() })
          .where(
            and(
              eq(sessionSegments.sessionId, segment.sessionId),
              eq(sessionSegments.segmentId, segment.segmentId),
              eq(sessionSegments.transcriptionRunId, segment.runId),
            ),
          );
      }
      transcriptionJobs.push({
        id: jobId,
        data: {
          jobId,
          sessionId: segment.sessionId,
          runId: segment.runId,
          segmentId: segment.segmentId,
        },
      });
    }
    await enqueueJobs(tx, JOB_QUEUES.transcribeSegment, transcriptionJobs);

    const runnableRuns = await tx
      .select({ id: processingRuns.id })
      .from(processingRuns)
      .where(
        or(
          and(
            inArray(processingRuns.status, ["aggregating", "summarizing", "recapping", "titling"]),
            isNull(processingRuns.billingWaitingSince),
          ),
          and(eq(processingRuns.status, "done"), eq(processingRuns.notificationStatus, "pending")),
        ),
      )
      .for("update");
    await enqueueMissingRunJobs(
      tx,
      runnableRuns.map((run) => run.id),
    );

    // Room recordings still waiting for speaker detection.
    const detectingRuns = await tx
      .select({ id: processingRuns.id, sessionId: processingRuns.sessionId })
      .from(processingRuns)
      .innerJoin(sessions, eq(sessions.activeRunId, processingRuns.id))
      .where(
        and(eq(processingRuns.status, "detecting"), isNull(processingRuns.billingWaitingSince)),
      );
    await enqueueMissingSpeakerDetectionJobs(
      tx,
      detectingRuns.map((run) => ({ sessionId: run.sessionId, runId: run.id })),
    );
    // Per-player tracks still waiting to be cut into clips.
    await enqueueMissingTrackSplitJobs(tx, await waitingTracks(tx));

    // These are off the failures page as soon as they have a job, and write
    // nothing while they wait, so the new job is their newest change: losing it
    // too is a new stall. Other runs stay listed until they move.
    if (withoutJob.length > 0) {
      await tx
        .update(processingRuns)
        .set({ updatedAt: new Date() })
        .where(
          and(
            inArray(
              processingRuns.id,
              withoutJob.map((run) => run.id),
            ),
            runJobAliveSql(),
          ),
        );
    }

    const transcribingRuns = await tx
      .select({ id: processingRuns.id })
      .from(processingRuns)
      .where(eq(processingRuns.status, "transcribing"));
    for (const run of transcribingRuns) {
      const hasPublishedLines = await takeOverClipsLeftBehind(tx, run.id);
      await advanceTranscriptionBarrier(tx, run.id, { hasPublishedLines });
    }
  });
}
export async function markNotificationComplete(runId: string): Promise<void> {
  await db
    .update(processingRuns)
    .set({ notificationStatus: "completed", updatedAt: new Date() })
    .where(and(eq(processingRuns.id, runId), eq(processingRuns.notificationStatus, "pending")));
}

// A failed run keeps the error that failed it, so its notice's own error is
// passed as null and only logged.
export async function markNotificationFailed(runId: string, message: string | null): Promise<void> {
  await db
    .update(processingRuns)
    .set({
      notificationStatus: "failed",
      ...(message === null ? {} : { error: message }),
      updatedAt: new Date(),
    })
    .where(and(eq(processingRuns.id, runId), eq(processingRuns.notificationStatus, "pending")));
}
