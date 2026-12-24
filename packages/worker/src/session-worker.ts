import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  JOB_QUEUES,
  SPLIT_TRACK_RETRIES,
  claimAggregationIfReady,
  describeDatabaseError,
  describeKeptError,
  enqueueCampaignBackfill,
  enqueueRecapLinkNotice,
  enqueueRecapLinks,
  enqueueWorldUpdate,
  errorForLog,
  markWorldUpdateSkipped,
  nextBackfillStep,
  nextRecapLinkStep,
  nextWorldStep,
  onlyClipHeldForStorage,
  recordRecapLinkFailure,
  recordRecapLinks,
  recordWorldUpdate,
  recordWorldUpdateFailure,
  startInferenceRegeneration,
  claimSegmentForTranscription,
  describeMissingClipAudio,
  parkCampaignWork,
  parkRun,
  parkSegment,
  releaseBillingWaits,
  completeProcessingRun,
  completeSegmentTranscription,
  clearStoppedWork,
  exhaustProcessingRun,
  putBackLapsedJob,
  recordStoppedWork,
  type StoppableCampaignWork,
  exhaustTrackSplit,
  TRACK_BREAKS_FFMPEG,
  TRACK_RECORDING_GONE,
  TRACK_SPLIT_EXHAUSTED,
  failProcessingRun,
  type FailedRunOutcome,
  failRunWithoutSpeech,
  recordProcessingRunError,
  failSpeakerDetection,
  failTrackSplit,
  requeueTrackOverTime,
  getSpeakerDetectionTarget,
  storedErrorMessage,
  waitSpeakerDetection,
  failSegmentTranscription,
  getProcessingRun,
  getPublishedLinesToKeep,
  getTranscriptGaps,
  hasTranscribedLines,
  keepPublishedLines,
  getTranscriptSegments,
  listTranscriptsWithoutGaps,
  markNotificationComplete,
  markNotificationFailed,
  noteTranscriptGaps,
  reconcilePendingJobs,
  releaseActiveJobs,
  startJobQueue,
  workQueue,
  stopJobQueue,
  storeAggregatedTranscript,
  storeRunLedger,
  storeRunRecap,
  storeRunTitle,
  useNewNames,
  waitProcessingRun,
  waitSegmentTranscription,
  waitWorldUpdate,
  clearProcessingRunWait,
  interruptProcessingRunWait,
  endStorageHold,
  getKeptAnswer,
  getStorageHold,
  keepAnswer,
  STORAGE_WAIT_REASON,
  waitTrackSplit,
  type AdvanceProcessingRunJob,
  type AiWaitReason,
  type BackfillCampaignRecapsJob,
  type DetectSpeakersJob,
  type HoldReason,
  type LinkCampaignRecapsJob,
  type ProcessingRunData,
  type ProcessingRunStatus,
  type SessionArtifactKind,
  type SessionArtifactRef,
  type SessionLedger,
  type SegmentForTranscription,
  type SplitTrackJob,
  type Transcript,
  type TranscribeSegmentJob,
  type UpdateCampaignWorldJob,
} from "@rainbot/db";
import {
  ArtifactIntegrityError,
  artifactContentHash,
  artifactObjectKey,
  getArtifactStorage,
  getAudioStorage,
  loadSessionLedgerArtifact,
  loadTranscriptArtifact,
  sweepOrphanedObjects,
  sweepStoredUploads,
} from "@rainbot/storage";
import { AUDIO_SWEEP_MS, sweepAudioWaits } from "./audio-sweep.ts";
import { billingStartupLine, inferenceAllowed } from "./billing.ts";
import { FfmpegError } from "./clip-audio.ts";
import { detectSpeakers } from "./detect-speakers.ts";
import { splitTrack } from "./split-track.ts";
import {
  AiConfigurationError,
  AiServiceUnavailableError,
  ClipAudioNotFoundError,
  ContextOverflowError,
  FfmpegStepError,
  TrackGoneError,
  TranscriptionServerError,
  UnrecoverableTaskError,
} from "./errors.ts";
import { ActiveJobs, drainAndStop } from "./job-shutdown.ts";
import {
  heldTooLong,
  holdForOutage,
  outageGaveUpMessage,
  slowHold,
  slowHoldsInARow,
  TRANSCRIPTION_SLOW_HOLD_LIMIT,
} from "./outage.ts";
import {
  isDatabaseAway,
  JobBatch,
  onceDatabaseAnswers,
  runJob,
  watchDatabase,
} from "./database-outage.ts";
import {
  storageGaveUpMessage,
  storageHeldTooLong,
  storageHoldSeconds,
  StorageUnavailableError,
  useStorage,
  watchStorage,
} from "./storage-outage.ts";
import { postSessionLink, sessionLinkPosted } from "./notify.ts";
import { type QueueGate, startGatedLoops } from "./queue-gate.ts";
import {
  generateTitle,
  linkRecap,
  recap,
  summarize,
  transcribeSegment,
  transcriptionModel,
  updateWorld,
} from "./tasks.ts";

const PROCESSING_CONCURRENCY = positiveInteger("PROCESSING_CONCURRENCY", 2);
const TRANSCRIPTION_CONCURRENCY = positiveInteger("TRANSCRIPTION_CONCURRENCY", 4);
// Per-player tracks split at once; each runs ffmpeg over a whole recording.
const TRACK_SPLIT_CONCURRENCY = 2;

function positiveInteger(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function errorMessage(error: Error): string {
  // A known cause whose message says it all, for admins to read.
  if (error instanceof ContextOverflowError || error instanceof ClipAudioNotFoundError) {
    return error.message;
  }
  return describeDatabaseError(error) ?? (error.stack || error.message);
}

async function noCleanup(): Promise<void> {}

async function uploadSessionArtifact(
  campaignId: string,
  sessionId: string,
  runId: string,
  kind: SessionArtifactKind,
  body: string,
  contentType: string,
) {
  const objectKey = artifactObjectKey(
    campaignId,
    sessionId,
    runId,
    kind,
    artifactContentHash(body),
  );
  const storage = getArtifactStorage();
  return useStorage(storage, "write", objectKey, () =>
    storage.uploadArtifact(objectKey, body, contentType),
  );
}

function readArtifact<T>(
  artifact: SessionArtifactRef,
  load: (artifact: SessionArtifactRef) => Promise<T>,
): Promise<T> {
  return useStorage(
    getArtifactStorage(),
    "read",
    artifact.objectKey,
    () => load(artifact),
    artifact.bucket,
  );
}

async function materializeAudio(
  segment: SegmentForTranscription,
): Promise<{ audioPath: string; cleanup: () => Promise<void> }> {
  const directory = await mkdtemp(path.join(tmpdir(), "rainbot-audio-"));
  const extension = path.extname(segment.audioObjectKey) || ".ogg";
  const audioPath = path.join(directory, `${segment.segmentId}${extension}`);
  try {
    const storage = getAudioStorage();
    await useStorage(storage, "read", segment.audioObjectKey, () =>
      storage.downloadFile(segment.audioObjectKey, audioPath),
    ).catch(async (error: unknown) => {
      if (!(await storage.isMissing(error))) throw error;
      // Trying again finds nothing either, and no provider is to blame.
      const { sessionId, segmentId } = segment;
      const message = await describeMissingClipAudio(sessionId, segmentId, storage.bucket);
      console.warn(`[worker] session ${sessionId} segment ${segmentId}: ${message}`);
      throw new ClipAudioNotFoundError(message);
    });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    audioPath,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

// How long work waits for the AI settings before it checks again. A missing
// model costs one query to check; a provider that refused a clip is sent the
// clip again, so those checks are spaced further apart.
export const MODEL_WAIT_SECONDS = 60;
export const PROVIDER_WAIT_SECONDS = 300;

export function aiWaitSeconds(reason: AiWaitReason): number {
  return reason === "transcription_no_model" ||
    reason === "recaps_no_model" ||
    reason === "diarization_no_model"
    ? MODEL_WAIT_SECONDS
    : PROVIDER_WAIT_SECONDS;
}

// One line an admin can act on: what is waiting, why, and which provider and
// model said so.
function logAiWait(subject: string, failure: AiConfigurationError): void {
  const target = failure.provider
    ? `provider "${failure.provider}", model "${failure.model}"`
    : "no provider or model set";
  console.warn(
    `[worker] ${subject} is waiting for the AI settings (${failure.reason}; ${target}): ${failure.message}`,
  );
}

// All of the storage being away is logged once, when it begins (useStorage).
function logStorageWait(subject: string, failure: StorageUnavailableError): void {
  if (failure.outage) return;
  console.warn(
    `[worker] ${subject} waits for one object the storage doesn't give or take: ${failure.message}`,
  );
}

async function failRunHeldTooLong(runId: string, message: string): Promise<void> {
  logPublishedRecap(runId, await failProcessingRun(runId, message));
}

// The most of an error's message a retry's log line carries: a server's error
// body can be long.
const RETRY_LOG_MESSAGE_CHARS = 500;

// What transcribeOne knows of the attempt beyond its retry count: the job's
// own retry limit (pg-boss stores it on the job when it is sent), the
// worker's shutdown signal, which tells a job stopped by a shutdown from one
// whose claim was lost, and whether a shutdown released the job
// (releaseActiveJobs), which spends no attempt.
export interface TranscriptionAttempt {
  retryLimit?: number;
  shutdown?: AbortSignal;
  released?: () => boolean;
}

// One line per clip attempt that spends a retry, and one when a clip that
// needed retries transcribes, so an admin can tell a flaky transcription
// server from a healthy one without reading pg-boss's tables. Only the
// error's status and message are logged, never audio or keys.
function logTranscriptionRetry(
  segment: { sessionId: string; segmentId: string },
  retryCount: number,
  retryLimit: number | undefined,
  failure: Error,
): void {
  const attempt = retryCount + 1;
  const status = failure instanceof TranscriptionServerError ? ` (status ${failure.status})` : "";
  let outcome = "";
  if (retryLimit !== undefined) {
    outcome =
      retryCount < retryLimit
        ? "; pg-boss will retry it"
        : "; no retries left, so it becomes a gap";
  }
  // One line, however many lines the server's error body had.
  const flat = storedErrorMessage(failure).replace(/\s+/g, " ").trim();
  const message =
    flat.length > RETRY_LOG_MESSAGE_CHARS ? `${flat.slice(0, RETRY_LOG_MESSAGE_CHARS)}…` : flat;
  const of = retryLimit === undefined ? "" : ` of ${retryLimit + 1}`;
  console.warn(
    `[worker] session ${segment.sessionId} segment ${segment.segmentId} transcription attempt ` +
      `${attempt}${of} failed${status}${outcome}: ${message}`,
  );
}

function logTranscriptionRecovered(segment: SegmentForTranscription, retryCount: number): void {
  console.log(
    `[worker] session ${segment.sessionId} segment ${segment.segmentId} transcribed on attempt ` +
      `${retryCount + 1} after ${retryCount} failed ${retryCount === 1 ? "attempt" : "attempts"}`,
  );
}

// Every throw spends one of the clip's attempts, whatever threw (the
// transcription server, storage or the database), so each is logged here,
// once. A job a shutdown hands back spends none and is not logged.
export async function transcribeOne(
  jobId: string,
  payload: TranscribeSegmentJob,
  signal?: AbortSignal,
  retryCount = 0,
  attempt: TranscriptionAttempt = {},
): Promise<void> {
  try {
    await transcribeClip(jobId, payload, signal, retryCount);
  } catch (error) {
    const stoppedByShutdown = signal?.aborted && attempt.shutdown?.aborted;
    if (!stoppedByShutdown && !attempt.released?.() && !(await isDatabaseAway(error))) {
      logTranscriptionRetry(payload, retryCount, attempt.retryLimit, asError(error));
    }
    throw error;
  }
}

async function transcribeClip(
  jobId: string,
  payload: TranscribeSegmentJob,
  signal: AbortSignal | undefined,
  retryCount: number,
): Promise<void> {
  if (payload.jobId !== jobId) {
    throw new UnrecoverableTaskError(`Transcription job id mismatch: ${jobId}`);
  }
  const segment = await claimSegmentForTranscription(
    jobId,
    payload.runId,
    payload.sessionId,
    payload.segmentId,
  );
  if (!segment) return;
  // The clip is saved whatever billing says; only its transcription waits.
  if (!(await inferenceAllowed(segment.sessionId))) {
    await parkSegment(jobId, segment.runId, segment.sessionId, segment.segmentId);
    return;
  }

  let cleanup: () => Promise<void> = noCleanup;
  try {
    const target = await transcriptionModel(segment.campaignId);
    const materialized = await materializeAudio(segment);
    cleanup = materialized.cleanup;
    const transcript = await transcribeSegment(materialized.audioPath, segment, target, signal);
    await onceDatabaseAnswers(() =>
      completeSegmentTranscription(
        jobId,
        segment.runId,
        segment.sessionId,
        segment.segmentId,
        transcript,
      ),
    );
    if (retryCount > 0) logTranscriptionRecovered(segment, retryCount);
    if (segment.runWaiting) await clearProcessingRunWait(segment.runId);
  } catch (error) {
    // The job goes back uncounted (runJob).
    if (await isDatabaseAway(error)) throw error;
    const { failure, slowHolds } = slowHold(
      asError(error),
      slowHoldsInARow(payload.slowHolds, retryCount, TRANSCRIPTION_SLOW_HOLD_LIMIT),
      TRANSCRIPTION_SLOW_HOLD_LIMIT,
    );
    if (failure instanceof StorageUnavailableError) {
      const hold = await getStorageHold(segment.runId);
      // A recording under way is never ended for this.
      if (!hold?.recording && storageHeldTooLong(hold?.since)) {
        const message = storageGaveUpMessage(failure);
        // With all of the storage away, or other files failing too, leaving this
        // clip out would soon leave out the others.
        if (failure.outage || !(await onlyClipHeldForStorage(segment.runId, segment.segmentId))) {
          await failRunHeldTooLong(segment.runId, message);
        } else {
          await failSegmentTranscription(
            jobId,
            segment.runId,
            segment.sessionId,
            segment.segmentId,
            message,
          );
        }
        return;
      }
      const wait = await waitSegmentTranscription(
        jobId,
        segment.runId,
        segment.sessionId,
        segment.segmentId,
        STORAGE_WAIT_REASON,
        failure.message,
        storageHoldSeconds(hold?.since),
      );
      if (wait === "began") {
        logStorageWait(`session ${segment.sessionId} segment ${segment.segmentId}`, failure);
      }
      return;
    }
    if (failure instanceof AiServiceUnavailableError) {
      // The provider is down: hold the clip until a probe finds it answering,
      // spending none of its attempts. The outage itself is logged once.
      const hold = await holdForOutage(failure);
      if (heldTooLong(segment.runWaitingSince, hold.outageSince)) {
        await failSegmentTranscription(
          jobId,
          segment.runId,
          segment.sessionId,
          segment.segmentId,
          outageGaveUpMessage(failure),
        );
        return;
      }
      await waitSegmentTranscription(
        jobId,
        segment.runId,
        segment.sessionId,
        segment.segmentId,
        failure.reason,
        failure.message,
        hold.delaySeconds,
        slowHolds,
      );
      return;
    }
    if (failure instanceof AiConfigurationError) {
      // Every clip would fail the same way, so none is dropped: each waits and
      // is tried again once the settings may have changed. The clip that
      // begins the run's wait says so; later checks stay quiet.
      const result = await waitSegmentTranscription(
        jobId,
        segment.runId,
        segment.sessionId,
        segment.segmentId,
        failure.reason,
        failure.message,
        aiWaitSeconds(failure.reason),
      );
      if (result === "began") {
        logAiWait(`session ${segment.sessionId} segment ${segment.segmentId}`, failure);
      }
      return;
    }
    // Not held: the clip fails, or spends an attempt. A run that was held
    // stops saying so once no other clip is held (a busy hold would otherwise
    // stay on every page while the clips use up their attempts), keeping the
    // hold's time. A job stopped by a shutdown or a restart is neither.
    if (segment.runWaiting && !signal?.aborted) {
      await interruptProcessingRunWait(
        segment.runId,
        errorMessage(failure),
        segment.segmentId,
      ).catch((waitError) =>
        console.error(`[worker] could not end the wait of run ${segment.runId}:`, waitError),
      );
    }
    if (failure instanceof UnrecoverableTaskError) {
      await failSegmentTranscription(
        jobId,
        segment.runId,
        segment.sessionId,
        segment.segmentId,
        errorMessage(failure),
      );
      return;
    }
    throw failure;
  } finally {
    await cleanup();
  }
}

// A clip this run couldn't transcribe keeps the line the published transcript
// has of it, so putting a transcript together again never loses one.
async function keepLines(runId: string): Promise<void> {
  const kept = await getPublishedLinesToKeep(runId);
  if (!kept) return;
  const missing = new Set(kept.segmentIds);
  const published = await readArtifact(kept.artifact, loadTranscriptArtifact);
  const lines = published.segments.filter((line) => missing.has(line.segmentId));
  if (lines.length > 0) await keepPublishedLines(runId, lines);
}

async function aggregateRun(run: ProcessingRunData): Promise<void> {
  await keepLines(run.id);
  const [segments, gaps] = await Promise.all([
    getTranscriptSegments(run.id),
    getTranscriptGaps(run.sessionId, run.id),
  ]);
  // Lines of voices left out as not part of the game are speech too: without
  // them the session ends without a recap, which is what its DM asked for.
  if (segments.length === 0 && gaps.length > 0 && !(await hasTranscribedLines(run.id))) {
    await failRunWithoutSpeech(run.id);
    return;
  }
  // Clips that failed are recorded as gaps, which marks the transcript partial.
  const transcript: Transcript = {
    version: 1,
    segments,
    ...(gaps.length > 0 ? { gaps } : {}),
  };
  const artifact = await uploadSessionArtifact(
    run.campaignId,
    run.sessionId,
    run.id,
    "transcript",
    JSON.stringify(transcript),
    "application/json",
  );
  if (!(await storeAggregatedTranscript(run.id, artifact, run.naming))) return;
  if (transcript.segments.length === 0) await completeRun(run);
}

// Ends a run, and its campaign's world goes on from it.
async function completeRun(run: ProcessingRunData): Promise<void> {
  let tries = 0;
  const completed = await onceDatabaseAnswers(() => {
    tries++;
    return completeProcessingRun(run.id);
  });
  // Tried again, it can't tell whether the first try ended the run. A world
  // job too many finds nothing to do.
  if (completed || tries > 1) {
    await onceDatabaseAnswers(() => enqueueWorldUpdate({ campaignId: run.campaignId }));
  }
}

function transcriptArtifact(run: ProcessingRunData): SessionArtifactRef {
  const artifact =
    run.kind === "inference" ? run.sourceTranscriptArtifact : run.generatedTranscriptArtifact;
  if (!artifact) throw new UnrecoverableTaskError(`Run ${run.id} has no transcript artifact`);
  return artifact;
}

async function readTranscript(run: ProcessingRunData): Promise<Transcript> {
  return readArtifact(transcriptArtifact(run), loadTranscriptArtifact);
}

async function readLedger(run: ProcessingRunData): Promise<SessionLedger> {
  if (!run.generatedLedgerArtifact) {
    throw new UnrecoverableTaskError(`Run ${run.id} has no session ledger artifact`);
  }
  return readArtifact(run.generatedLedgerArtifact, loadSessionLedgerArtifact);
}

// The stages of a run that call a model.
const INFERENCE_STAGES: readonly ProcessingRunStatus[] = ["summarizing", "recapping", "titling"];

async function processCurrentStage(
  run: ProcessingRunData,
  payload: AdvanceProcessingRunJob,
): Promise<void> {
  switch (run.status) {
    case "transcribing":
      await claimAggregationIfReady(run.id);
      return;
    case "aggregating":
      await aggregateRun(run);
      return;
    case "summarizing": {
      const transcript = await readTranscript(run);
      // Nothing to recap, so no model is asked: the run ends as aggregateRun
      // ends one.
      if (transcript.segments.length === 0) {
        await completeRun(run);
        return;
      }
      const transcriptSha256 = transcriptArtifact(run).sha256;
      const kept = await getKeptAnswer(run.id, "summarizing");
      const known = kept?.transcriptSha256 === transcriptSha256 ? kept?.ledger : undefined;
      // A slow model's time doesn't count as waiting for the storage.
      if (!known) await endStorageHold(run.id);
      const ledger = known ?? (await summarize(transcript, run.campaignId, run.sessionId));
      try {
        const artifact = await uploadSessionArtifact(
          run.campaignId,
          run.sessionId,
          run.id,
          "session_ledger",
          JSON.stringify(ledger),
          "application/json",
        );
        await onceDatabaseAnswers(() => storeRunLedger(run.id, artifact));
      } catch (error) {
        await onceDatabaseAnswers(() =>
          keepAnswer(run.id, { step: "summarizing", transcriptSha256, ledger }),
        ).catch((keepError: unknown) =>
          console.error(`[worker] could not keep the ledger of run ${run.id}:`, keepError),
        );
        throw error;
      }
      return;
    }
    case "recapping": {
      const [transcript, ledger] = await Promise.all([readTranscript(run), readLedger(run)]);
      const result = await recap(transcript, ledger, run.campaignId, run.sessionId);
      await onceDatabaseAnswers(() => storeRunRecap(run.id, result.markdown, result.recap));
      return;
    }
    case "titling": {
      if (!run.recap) throw new UnrecoverableTaskError(`Run ${run.id} has no recap`);
      const title = await generateTitle(run.campaignId, run.sessionId, run.recap);
      if (await onceDatabaseAnswers(() => storeRunTitle(run.id, title))) await completeRun(run);
      return;
    }
    case "done":
      if (run.notificationStatus !== "pending" || !run.notificationChannelId) return;
      // Only the run's recap link job posts, with retries of its own; any
      // other job that finds the run done hands the link to it.
      if (payload.notice === "ready") await notifyChannel(run, "ready");
      else await enqueueRecapLinkNotice(run.id);
      return;
  }
}

// Tells the /start channel how processing ended. A failure notice is tried
// once. A recap link Discord could not take throws so pg-boss retries its job;
// when the retries run out, the dead-letter handler marks it failed. A recap
// link after an earlier run's failure notice says Libby got there after all. A
// session in which nobody spoke finishes without a recap, and says that.
async function notifyChannel(run: ProcessingRunData, result: "ready" | "failed"): Promise<void> {
  if (run.notificationStatus !== "pending" || !run.notificationChannelId) return;
  const outcome =
    result === "failed"
      ? "failed"
      : !run.recap
        ? "no-speech"
        : run.failureNoticePosted
          ? "recovered"
          : "ready";
  const notification = {
    channelId: run.notificationChannelId,
    campaignId: run.campaignId,
    sessionId: run.sessionId,
    title: run.title,
  };
  try {
    // A retry may follow a send that reached Discord before its reply was
    // lost, or before the status below was saved.
    if (outcome !== "failed" && (await sessionLinkPosted(notification, outcome))) {
      await onceDatabaseAnswers(() => markNotificationComplete(run.id));
      return;
    }
    await postSessionLink(notification, outcome);
  } catch (error) {
    const failure = asError(error);
    const message = errorMessage(failure);
    if (outcome === "failed") {
      // Keep the error that failed the run; that is what the session page shows.
      console.error(`[worker] could not post the failure notice for run ${run.id}:`, message);
      await onceDatabaseAnswers(() => markNotificationFailed(run.id, null));
      return;
    }
    if (failure instanceof UnrecoverableTaskError) {
      // Discord refused the message itself (no access, no channel): sending
      // it again cannot help.
      await onceDatabaseAnswers(() => markNotificationFailed(run.id, message));
      return;
    }
    if (await isDatabaseAway(error)) throw error;
    // An outage or rate limit: pg-boss retries the job, and the dead-letter
    // handler marks the notification failed once the retries run out.
    console.error(`[worker] could not post the recap link for run ${run.id}:`, message);
    throw failure;
  }
  await onceDatabaseAnswers(() => markNotificationComplete(run.id));
}

function logPublishedRecap(runId: string, outcome: FailedRunOutcome): void {
  if (outcome !== "published") return;
  console.warn(
    `[worker] run ${runId} could not write its recap again with new names, so its earlier recap was published`,
  );
}

export async function processRun(
  jobId: string,
  payload: AdvanceProcessingRunJob,
  retryCount = 0,
): Promise<void> {
  let sessionId: string | null = null;
  let waitingFor: HoldReason | null = null;
  let waitingSince: Date | null = null;
  // Slow holds count one stage's: a stage that completes here starts the
  // next one's count again.
  // A retry after an ordinary failure starts again from zero too
  // (slowHoldsInARow).
  let slowHoldsSoFar = slowHoldsInARow(payload.slowHolds, retryCount);
  let worked = false;
  try {
    while (true) {
      const run = await getProcessingRun(payload.runId);
      if (!run) return;
      sessionId = run.sessionId;
      waitingFor = run.waitingFor;
      waitingSince = run.waitingSince;
      if (run.status === "failed") {
        // failRun queues one job to post this; any other job that sees the
        // run failed would post the same nonce, which Discord drops. This job
        // leaves it to that one when it failed the run itself: the notice may
        // have to wait (NOTICE_DELAY_SECONDS).
        if (!worked) await notifyChannel(run, "failed");
        return;
      }
      if (run.status === "transcribing") {
        await claimAggregationIfReady(run.id);
        return;
      }
      // Voices named since the transcript was made: it is put together again.
      if (run.namesChanged && (await useNewNames(run.id))) continue;
      // Billing can lapse between stages, so each asks. The run keeps what it
      // has so far and goes on from this stage once billing is active.
      if (
        INFERENCE_STAGES.includes(run.status) &&
        !(await inferenceAllowed(run.sessionId, { inTurn: true }))
      ) {
        await parkRun(run.id, run.status);
        return;
      }
      await processCurrentStage(run, payload);
      worked = true;
      slowHoldsSoFar = 0;
      // The stage got past what the run was waiting for (or was held for
      // until an ordinary failure, which keeps the hold's time).
      if (run.waitingFor || run.waitingSince) await clearProcessingRunWait(run.id);
      if (run.status === "done") return;
    }
  } catch (error) {
    // The job goes back uncounted (runJob).
    if (await isDatabaseAway(error)) throw error;
    const { failure, slowHolds } = slowHold(asError(error), slowHoldsSoFar);
    const logFailedStep = () =>
      console.error(
        `[worker] session ${sessionId ?? "?"} run ${payload.runId} failed at a step:`,
        errorForLog(failure),
      );
    if (failure instanceof UnrecoverableTaskError || failure instanceof ArtifactIntegrityError) {
      logFailedStep();
      logPublishedRecap(
        payload.runId,
        await failProcessingRun(payload.runId, errorMessage(failure)),
      );
      return;
    }
    if (failure instanceof StorageUnavailableError) {
      const hold = await getStorageHold(payload.runId);
      if (storageHeldTooLong(hold?.since)) {
        await failRunHeldTooLong(payload.runId, storageGaveUpMessage(failure));
        return;
      }
      if (!hold) logStorageWait(`session ${sessionId ?? "?"} run ${payload.runId}`, failure);
      await waitProcessingRun(
        payload.runId,
        { id: jobId, retryCount },
        STORAGE_WAIT_REASON,
        failure.message,
        storageHoldSeconds(hold?.since),
      );
      return;
    }
    if (failure instanceof AiServiceUnavailableError) {
      // Held at this stage until its provider answers, without spending the
      // job's retries; after the upper bound it fails like any other run.
      const hold = await holdForOutage(failure);
      if (heldTooLong(waitingSince, hold.outageSince)) {
        logPublishedRecap(
          payload.runId,
          await failProcessingRun(payload.runId, outageGaveUpMessage(failure)),
        );
        return;
      }
      await waitProcessingRun(
        payload.runId,
        { id: jobId, retryCount },
        failure.reason,
        failure.message,
        hold.delaySeconds,
        slowHolds,
      );
      return;
    }
    if (failure instanceof AiConfigurationError) {
      // Nothing an outage-sized retry window can fix: wait at this stage until
      // an admin fixes the settings, however long that takes.
      // Said once when the wait begins; the checks after it stay quiet.
      if (waitingFor !== failure.reason) {
        logAiWait(`session ${sessionId ?? "?"} run ${payload.runId}`, failure);
      }
      await waitProcessingRun(
        payload.runId,
        { id: jobId, retryCount },
        failure.reason,
        failure.message,
        aiWaitSeconds(failure.reason),
      );
      return;
    }
    logFailedStep();
    await recordProcessingRunError(payload.runId, errorMessage(failure)).catch((recordError) =>
      console.error(`[worker] could not record error for run ${payload.runId}:`, recordError),
    );
    throw failure;
  }
}

// How long a backfill waits between checks on the session it started.
const BACKFILL_POLL_SECONDS = 60;

// One step of a campaign backfill: start regenerating the oldest session that
// lacks a sectioned recap, then check back later. Each regeneration is an
// ordinary inference run, so it reuses every idempotency rule of the pipeline.
export async function backfillCampaignStep(payload: BackfillCampaignRecapsJob): Promise<void> {
  const step = await nextBackfillStep(payload.campaignId);
  if (step.kind === "finished") {
    console.log(`[backfill] campaign ${payload.campaignId} has no sessions left to backfill`);
    // The world waits for older sessions' ledgers, so it resumes from here.
    await enqueueWorldUpdate(payload);
    return;
  }
  if (step.kind === "world") {
    // The world chain may have stopped at a session that needed a recap;
    // the queue keeps one per campaign, so this never runs two.
    await enqueueWorldUpdate(payload);
  }
  if (step.kind === "next") {
    // Rewriting an old recap waits for billing before it starts, so the
    // session keeps the one it has.
    if (!(await inferenceAllowed(step.sessionId))) {
      await parkCampaignWork(payload.campaignId, "backfill", step.sessionId);
      await enqueueRecapLinks(payload);
      return;
    }
    try {
      await startInferenceRegeneration(step.sessionId);
      console.log(`[backfill] campaign ${payload.campaignId}: regenerating ${step.sessionId}`);
    } catch (error) {
      // Another run claimed the session first; check again on the next poll.
      if (!(error instanceof Error && error.message.includes("already being processed"))) {
        throw error;
      }
    }
  }
  await enqueueCampaignBackfill(payload, BACKFILL_POLL_SECONDS);
}

// A failed world update gets the same retries as a run step: thirteen
// attempts backing off to five minutes, about 40 minutes in all, so a cold
// model or a short blip does not cost the session its world update. Then the
// world moves on without it rather than stalling the campaign, and an admin
// can retry it (requestWorldUpdateRetry).
export const WORLD_UPDATE_ATTEMPTS = 13;

// The wait before the next attempt, after `attempts` failed ones: 10 seconds,
// doubling, at most five minutes.
export function worldUpdateRetrySeconds(attempts: number): number {
  return Math.min(300, 10 * 2 ** Math.max(0, attempts - 1));
}

// Parks the world chain at a session. Recaps of the sessions already in the
// world are linked meanwhile: the chain may not finish, which is when it asks
// for that, for months.
async function parkWorld(payload: UpdateCampaignWorldJob, sessionId: string): Promise<void> {
  await parkCampaignWork(payload.campaignId, "world", sessionId);
  await enqueueRecapLinks(payload);
}

// One step of a campaign's world: apply the oldest finished session the world
// has not seen, then continue with the next. A live session finishing, or a
// recap backfill completing, starts the chain.
export async function updateCampaignWorldStep(
  job: UpdateCampaignWorldJob,
  retryCount = 0,
): Promise<void> {
  // The next job in the chain, which carries no slow holds unless this one
  // ends in one.
  const payload: UpdateCampaignWorldJob = { campaignId: job.campaignId };
  const step = await nextWorldStep(payload.campaignId);
  switch (step.kind) {
    case "finished":
      // Recaps link once the world has caught up with them, including a recap
      // regenerated after its session's world update.
      await enqueueRecapLinks(payload);
      return;
    case "waiting":
      await enqueueWorldUpdate(payload, BACKFILL_POLL_SECONDS);
      return;
    case "billing":
      await parkWorld(payload, step.sessionId);
      return;
    case "needs-recap":
      console.log(
        `[world] campaign ${payload.campaignId}: session ${step.sessionId} has no ledger yet; ` +
          "run the recap backfill to continue the world",
      );
      return;
    case "skip":
      await markWorldUpdateSkipped(payload.campaignId, step.sessionId);
      await enqueueWorldUpdate(payload);
      return;
    case "next":
      if (!(await inferenceAllowed(step.sessionId, { work: "world" }))) {
        await parkWorld(payload, step.sessionId);
        return;
      }
      try {
        const ledger = await readArtifact(step.ledgerArtifact, loadSessionLedgerArtifact);
        const { update, cast } = await updateWorld(
          payload.campaignId,
          ledger,
          step.recapSections,
          step.speakers,
        );
        const outcome = await onceDatabaseAnswers(() =>
          recordWorldUpdate(
            payload.campaignId,
            step.sessionId,
            update,
            step.recapSections ?? { epicMoments: [], openThreads: [], newFaces: [] },
            cast,
            step.worldVersion,
            step.ledgerArtifact.id,
          ),
        );
        if (outcome === "stale") {
          // A session was deleted and its update taken back out of the world
          // while this one was written from it, or its notes were rewritten or
          // a voice was left out since they were read: start again from things
          // as they are now, spending no attempt.
          console.log(
            `[world] campaign ${payload.campaignId}: the world changed under ${step.sessionId}; starting it again`,
          );
          await enqueueWorldUpdate(payload);
          return;
        }
        console.log(
          outcome === "recorded"
            ? `[world] campaign ${payload.campaignId}: applied ${step.sessionId} (${update.pages.length} pages)`
            : `[world] campaign ${payload.campaignId}: did not apply ${step.sessionId}; ` +
                "it was already settled or an earlier session goes first",
        );
      } catch (error) {
        // The job goes back uncounted (runJob).
        if (await isDatabaseAway(error)) throw error;
        const { failure, slowHolds } = slowHold(
          asError(error),
          slowHoldsInARow(job.slowHolds, retryCount),
        );
        if (failure instanceof StorageUnavailableError) {
          const wait = await waitWorldUpdate(
            payload.campaignId,
            step.sessionId,
            STORAGE_WAIT_REASON,
            failure.message,
          );
          if (wait?.began) logStorageWait(`world update for session ${step.sessionId}`, failure);
          if (storageHeldTooLong(wait?.reasonSince)) {
            const message = storageGaveUpMessage(failure);
            await recordWorldUpdateFailure(payload.campaignId, step.sessionId, message, 1);
            console.error(`[world] session ${step.sessionId} failed (failed): ${message}`);
            await enqueueWorldUpdate(payload);
            return;
          }
          await enqueueWorldUpdate(payload, storageHoldSeconds(wait?.reasonSince));
          return;
        }
        if (failure instanceof AiServiceUnavailableError) {
          // The provider is down: hold the world here, spending no attempts,
          // until it answers or the hold runs past its upper bound.
          const hold = await holdForOutage(failure);
          const wait = await waitWorldUpdate(
            payload.campaignId,
            step.sessionId,
            failure.reason,
            failure.message,
          );
          if (wait && heldTooLong(wait.since, hold.outageSince)) {
            const message = outageGaveUpMessage(failure);
            await recordWorldUpdateFailure(payload.campaignId, step.sessionId, message, 1);
            console.error(`[world] session ${step.sessionId} failed (failed): ${message}`);
            await enqueueWorldUpdate(payload);
            return;
          }
          await enqueueWorldUpdate({ ...payload, slowHolds }, hold.delaySeconds);
          return;
        }
        if (failure instanceof AiConfigurationError) {
          // Not this session's fault, and no number of attempts fixes it: hold
          // the world here until an admin picks a model.
          const wait = await waitWorldUpdate(
            payload.campaignId,
            step.sessionId,
            failure.reason,
            failure.message,
          );
          if (wait?.began) logAiWait(`world update for session ${step.sessionId}`, failure);
          await enqueueWorldUpdate(payload, aiWaitSeconds(failure.reason));
          return;
        }
        const unrecoverable =
          failure instanceof UnrecoverableTaskError || failure instanceof ArtifactIntegrityError;
        const counted = await recordWorldUpdateFailure(
          payload.campaignId,
          step.sessionId,
          errorMessage(failure),
          unrecoverable ? 1 : WORLD_UPDATE_ATTEMPTS,
        );
        if (!counted) {
          // Another delivery settled it meanwhile; carry on with the chain.
          await enqueueWorldUpdate(payload);
          return;
        }
        console.error(
          `[world] session ${step.sessionId} failed (${counted.status}, attempt ${counted.attempts}):`,
          errorForLog(failure),
        );
        await enqueueWorldUpdate(
          counted.status === "pending" ? { ...payload, slowHolds } : payload,
          counted.status === "pending" ? worldUpdateRetrySeconds(counted.attempts) : 0,
        );
        return;
      }
      await enqueueWorldUpdate(payload);
      return;
  }
}

// Campaigns whose recap linking is waiting for the AI settings, and why, so
// the wait is logged when it begins rather than on every check.
const linkWaitsLogged = new Map<string, AiWaitReason>();

// One step of linking a campaign's recaps: link the oldest recap whose
// session the world has handled and whose current text has no links yet, then
// continue with the next. A failure is recorded so one bad recap cannot stall
// the rest; it is tried again when the recap changes.
export async function linkCampaignRecapsStep(
  payload: LinkCampaignRecapsJob,
  retryCount = 0,
): Promise<void> {
  const step = await nextRecapLinkStep(payload.campaignId);
  if (step.kind === "finished") return;
  if (step.kind === "billing" || !(await inferenceAllowed(step.sessionId, { work: "links" }))) {
    await parkCampaignWork(payload.campaignId, "links", step.sessionId);
    return;
  }
  try {
    const { links, pageIds } = await linkRecap(
      payload.campaignId,
      step.sessionId,
      step.recapSections,
    );
    const outcome = await onceDatabaseAnswers(() =>
      recordRecapLinks(
        payload.campaignId,
        step.sessionId,
        step.recapHash,
        step.recapSections,
        links.flatMap((link) => {
          const pageId = pageIds.get(link.slug);
          return pageId ? [{ ...link, pageId }] : [];
        }),
      ),
    );
    console.log(
      `[links] campaign ${payload.campaignId}: ${outcome} ${step.sessionId} (${links.length} links)`,
    );
    linkWaitsLogged.delete(payload.campaignId);
  } catch (error) {
    // The job goes back uncounted (runJob).
    if (await isDatabaseAway(error)) throw error;
    const { failure, slowHolds } = slowHold(
      asError(error),
      slowHoldsInARow(payload.slowHolds, retryCount),
    );
    if (failure instanceof AiConfigurationError) {
      // Linking waits like the other stages: for an admin to pick a recaps
      // model, or for the provider to answer, spending no attempts. Links
      // keep no wait state, so the settings wait is logged once per campaign
      // per process; outages are logged by holdForOutage.
      let delaySeconds: number;
      const next: LinkCampaignRecapsJob = { campaignId: payload.campaignId, slowHolds };
      if (failure instanceof AiServiceUnavailableError) {
        const hold = await holdForOutage(failure);
        // Links keep no wait of their own, so the outage's age bounds them.
        if (heldTooLong(hold.outageSince, hold.outageSince)) {
          const message = outageGaveUpMessage(failure);
          await recordRecapLinkFailure(payload.campaignId, step.sessionId, step.recapHash, message);
          console.error(`[links] session ${step.sessionId} failed: ${message}`);
          await enqueueRecapLinks({ campaignId: payload.campaignId });
          return;
        }
        delaySeconds = hold.delaySeconds;
      } else {
        delaySeconds = aiWaitSeconds(failure.reason);
        if (linkWaitsLogged.get(payload.campaignId) !== failure.reason) {
          linkWaitsLogged.set(payload.campaignId, failure.reason);
          logAiWait(`recap links for campaign ${payload.campaignId}`, failure);
        }
      }
      await enqueueRecapLinks(next, delaySeconds);
      return;
    }
    if (!(failure instanceof UnrecoverableTaskError)) throw failure;
    await recordRecapLinkFailure(
      payload.campaignId,
      step.sessionId,
      step.recapHash,
      errorMessage(failure),
    );
    console.error(`[links] session ${step.sessionId} failed:`, failure);
  }
  await enqueueRecapLinks({ campaignId: payload.campaignId });
}

function abortPromise(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) =>
    signal.addEventListener("abort", () => resolve(), { once: true }),
  );
}

export const SPEAKER_DETECTION_EXHAUSTED = "Speaker detection exhausted its retry limit";
export const SPEAKER_DETECTION_SLOW_HOLD_LIMIT = 2;

// Finds a room recording's speakers. A failure retrying cannot fix fails the
// run at once. Missing or wrong AI settings, and an unreachable provider,
// hold the run (waiting_for) and look again later without spending attempts,
// like a run stage; after the outage bound it fails. Anything else goes back
// to pg-boss to retry.
export async function detectSpeakersOne(
  jobId: string,
  job: DetectSpeakersJob,
  signal?: AbortSignal,
  retryCount = 0,
) {
  if (!(await inferenceAllowed(job.sessionId))) {
    await parkRun(job.runId, "detecting");
    return;
  }
  try {
    await detectSpeakers(job, signal);
  } catch (error) {
    // The job goes back uncounted (runJob).
    if (await isDatabaseAway(error)) throw error;
    // A recording slower than the timeout is sent again only twice in a row:
    // each try can take hours.
    const { failure, slowHolds } = slowHold(
      asError(error),
      slowHoldsInARow(job.slowHolds, retryCount, SPEAKER_DETECTION_SLOW_HOLD_LIMIT),
      SPEAKER_DETECTION_SLOW_HOLD_LIMIT,
    );
    // A job stopped by a shutdown says nothing about the recording.
    if (failure instanceof UnrecoverableTaskError && !signal?.aborted) {
      console.error(`[speakers] session ${job.sessionId} failed:`, failure);
      await failSpeakerDetection(job.sessionId, job.runId, failure.message);
      return;
    }
    if (failure instanceof StorageUnavailableError) {
      const hold = await getStorageHold(job.runId);
      if (storageHeldTooLong(hold?.since)) {
        await failSpeakerDetection(job.sessionId, job.runId, storageGaveUpMessage(failure));
        return;
      }
      const wait = await waitSpeakerDetection(
        { sessionId: job.sessionId, runId: job.runId },
        { id: jobId, retryCount },
        STORAGE_WAIT_REASON,
        failure.message,
        storageHoldSeconds(hold?.since),
      );
      if (wait === "began") logStorageWait(`session ${job.sessionId} speaker detection`, failure);
      return;
    }
    if (failure instanceof AiServiceUnavailableError) {
      const hold = await holdForOutage(failure);
      const target = await getSpeakerDetectionTarget(job.sessionId, job.runId);
      if (target && heldTooLong(target.waitingSince, hold.outageSince)) {
        await failSpeakerDetection(job.sessionId, job.runId, outageGaveUpMessage(failure));
        return;
      }
      await waitSpeakerDetection(
        { ...job, slowHolds },
        { id: jobId, retryCount },
        failure.reason,
        failure.message,
        hold.delaySeconds,
      );
      return;
    }
    if (failure instanceof AiConfigurationError) {
      const wait = await waitSpeakerDetection(
        { sessionId: job.sessionId, runId: job.runId },
        { id: jobId, retryCount },
        failure.reason,
        failure.message,
        aiWaitSeconds(failure.reason),
      );
      // Said once when the wait begins; the checks after it stay quiet.
      if (wait === "began") logAiWait(`session ${job.sessionId} speaker detection`, failure);
      return;
    }
    // Not held: pg-boss retries it, spending an attempt. A run that was held
    // stops saying so, keeping the hold's time. A job stopped by a shutdown
    // or a restart is neither.
    if (!signal?.aborted) {
      await interruptProcessingRunWait(job.runId, errorMessage(failure)).catch((waitError) =>
        console.error(`[speakers] could not end the wait of run ${job.runId}:`, waitError),
      );
    }
    throw failure;
  }
}

// What a run stores, and the session page shows, when Libby gave up cutting a
// readable track into clips; the error behind it goes to the log only.
export { TRACK_SPLIT_EXHAUSTED };
// What a track ffmpeg can't read stores as its error; ffmpeg's own words go
// to the log only.
export const TRACK_SPLIT_UNREADABLE =
  "Libby couldn't read this recording, so it is missing from the transcript.";

// Cuts a per-player track into speech clips. A track ffmpeg read to the end
// and refused, or that is gone, is a gap at once: no retry reads it. Anything
// else (a decode that was killed or ran out of disk, finding the silences,
// cutting a clip, or the database) goes back to pg-boss to retry with its
// backoff, and a track that never splits fails the run from the dead letter
// queue (exhaustTrackSplit), so the session shows as failed rather than missing
// a player, and an admin can run it again. Storage that can't be reached holds it instead (storage-outage.ts).
export async function splitTrackOne(
  jobId: string,
  job: SplitTrackJob,
  signal?: AbortSignal,
  retryCount = 0,
): Promise<void> {
  try {
    await splitTrack(job, signal);
  } catch (error) {
    // The job goes back uncounted (runJob).
    if (await isDatabaseAway(error)) throw error;
    const failure = asError(error);
    if (failure instanceof StorageUnavailableError) {
      const hold = await getStorageHold(job.runId);
      if (storageHeldTooLong(hold?.since)) {
        const message = storageGaveUpMessage(failure);
        if (await exhaustTrackSplit(job, message)) {
          console.error(`[tracks] session ${job.sessionId} track ${job.segmentId}: ${message}`);
        }
        return;
      }
      const wait = await waitTrackSplit(
        job,
        { id: jobId, retryCount },
        failure.message,
        storageHoldSeconds(hold?.since),
      );
      if (wait === "began") {
        logStorageWait(`session ${job.sessionId} track ${job.segmentId}`, failure);
      }
      return;
    }
    // A job stopped by a shutdown or a restart never writes the track off:
    // ffmpeg may have died with it. The job goes back to the queue.
    if (failure instanceof UnrecoverableTaskError && !signal?.aborted) {
      console.error(`[tracks] session ${job.sessionId} track ${job.segmentId} failed:`, failure);
      await failTrackSplit(
        job,
        failure instanceof TrackGoneError ? TRACK_RECORDING_GONE : TRACK_SPLIT_UNREADABLE,
      );
      return;
    }
    // A crash or a run without an end may be this attempt's bad luck. When the
    // last attempt ends so too, minutes after the others and with the whole file
    // in reach, it is the file, and it doesn't cost the other tracks. "Run again"
    // still tries it, since a newer ffmpeg may get through it. Anything the machine did, such as running out of memory or disk, never counts.
    // The second run into the time limit is enough, and it waits its turn behind
    // the tracks in the queue: each takes up to hours, in which other people's
    // tracks wait.
    const suspect = signal?.aborted ? null : fileSuspect(failure);
    const lastAttempt = retryCount >= SPLIT_TRACK_RETRIES;
    const requeued =
      suspect === "too slow" &&
      !lastAttempt &&
      (await requeueTrackOverTime(job, { id: jobId, retryCount }));
    if (!requeued && (suspect === "too slow" || (suspect && lastAttempt))) {
      const how = lastAttempt ? "breaks ffmpeg every time" : "ran into the time limit twice";
      console.error(`[tracks] session ${job.sessionId} track ${job.segmentId} ${how}:`, failure);
      await failTrackSplit(job, TRACK_BREAKS_FFMPEG);
      return;
    }
    if (!signal?.aborted) {
      console.error(
        `[tracks] session ${job.sessionId} track ${job.segmentId} failed, will retry:`,
        failure,
      );
      // It spends an attempt now, so a run held for it stops saying so.
      await endStorageHold(job.runId).catch((waitError: unknown) =>
        console.error(`[tracks] could not end the wait of run ${job.runId}:`, waitError),
      );
    }
    if (requeued) return;
    throw failure;
  }
}

// How the file itself may have broken ffmpeg, if it did.
function fileSuspect(failure: Error): FfmpegError["suspect"] {
  if (!(failure instanceof FfmpegStepError) || failure.step !== "decode") return null;
  return failure.cause instanceof FfmpegError ? failure.cause.suspect : null;
}

// A track's split jobs all failed: its run fails, saying so in Libby's words.
export async function exhaustTrackSplitJob(job: SplitTrackJob): Promise<void> {
  if (await exhaustTrackSplit(job)) {
    console.error(
      `[tracks] session ${job.sessionId} track ${job.segmentId} could not be split ` +
        `after every retry; run ${job.runId} failed`,
    );
  }
}

// A campaign's recap links or recap backfill used up its attempts: no job is
// left to go on with it, so the admin failures page lists it.
export async function stopCampaignWork(
  work: StoppableCampaignWork,
  job: { data: { campaignId: string }; sourceOutput?: unknown },
): Promise<void> {
  // pg-boss puts its own words, such as a lapsed heartbeat's, under `value`.
  const output = job.sourceOutput as { value?: unknown } | null | undefined;
  const said = describeKeptError(output) ?? describeKeptError(output?.value);
  // A query can be long.
  const error = said?.slice(0, 2000) ?? "The job gave up without saying why";
  await recordStoppedWork(job.data.campaignId, work, error);
  console.error(`[${work}] campaign ${job.data.campaignId}: gave up after every retry: ${error}`);
}

// How long a shutdown lets running handlers finish before it releases them.
// docker-compose.yml gives the worker 30 seconds before it is killed.
export const SHUTDOWN_DRAIN_MS = 15_000;
// How long it then waits for pg-boss to settle handlers that just finished.
export const SHUTDOWN_SETTLE_MS = 2_000;
const SHUTDOWN_ANSWER_MS = 3_000;

// How often the worker removes stored objects whose rows were deleted (see
// orphaned_objects), besides once at start.
const ORPHAN_SWEEP_MS = 60 * 60 * 1000;

// Removes stored objects left behind when the web app could not remove a
// deleted session's audio, transcripts or avatars itself (a crash or a storage
// outage after the rows were gone). Never throws: the next sweep tries again.
export async function sweepOrphans(sweep?: typeof sweepOrphanedObjects): Promise<void> {
  try {
    const { removed, left } = await (sweep ?? sweepOrphanedObjects)();
    if (removed || left) {
      console.log(`[worker] removed ${removed} orphaned objects; ${left} left for the next sweep`);
    }
  } catch (error) {
    console.error("[worker] could not sweep orphaned objects:", error);
  }
}

// How many transcripts one round of noteOldTranscriptGaps reads.
const OLD_TRANSCRIPTS = 50;

// Which clips a published transcript lacks stands in the database, but for one
// from before that was kept only in its file. The worker reads those once, after
// it starts, so that no page misses a gap that a later run hides. Nothing waits for
// it, and it never throws: until a file is read its transcript goes by the old
// rule, and one that can't be read is tried again at the next start.
export async function noteOldTranscriptGaps(signal: AbortSignal): Promise<void> {
  let noted = 0;
  let after: string | undefined;
  try {
    while (!signal.aborted) {
      const transcripts = await listTranscriptsWithoutGaps(OLD_TRANSCRIPTS, after);
      for (const artifact of transcripts) {
        if (signal.aborted) return;
        try {
          const { gaps = [] } = await readArtifact(artifact, loadTranscriptArtifact);
          await noteTranscriptGaps(
            artifact.id,
            gaps.map((gap) => gap.segmentId),
          );
          noted++;
        } catch (error) {
          console.error(`[worker] could not read the gaps of ${artifact.objectKey}:`, error);
          // Neither can it read the others now.
          if (error instanceof StorageUnavailableError && error.outage) return;
        }
      }
      after = transcripts.at(-1)?.id;
      if (transcripts.length < OLD_TRANSCRIPTS) break;
    }
  } catch (error) {
    console.error("[worker] could not look for transcripts without their gaps:", error);
  }
  if (noted > 0) console.log(`[worker] noted the gaps of ${noted} older transcripts`);
}

// How often the worker makes the sessions of uploads that are stored and have
// none, because the database was away or the web app stopped just then. People
// were told that theirs appears, so soon.
const UPLOAD_SWEEP_MS = 60 * 1000;

// Never throws or overlaps: the next sweep tries again.
let sweepingUploads = false;
export async function sweepUploads(sweep = sweepStoredUploads): Promise<void> {
  if (sweepingUploads) return;
  sweepingUploads = true;
  try {
    await useStorage(getAudioStorage(), "read", "uploads/", () => sweep());
  } catch (error) {
    // useStorage told of an outage once; this would each minute.
    if (error instanceof StorageUnavailableError && error.outage) return;
    console.error("[worker] could not look for uploads without a session:", error);
  } finally {
    sweepingUploads = false;
  }
}

// How often the worker looks for sessions whose billing wait is over. A DM's
// payment starts them at once (billingChanged in @rainbot/db); this catches
// whatever that missed, and starts the next session of a campaign once the
// one before it is done.
export const BILLING_SWEEP_MS = 60 * 1000;

let sweepingBilling = false;

// Never throws, and never runs beside itself: the next sweep tries again.
export async function sweepBillingWaits(): Promise<void> {
  if (sweepingBilling) return;
  sweepingBilling = true;
  try {
    const released = await releaseBillingWaits();
    if (released) console.log(`[billing] started ${released} waiting for billing`);
  } catch (error) {
    console.error("[billing] could not look for work waiting for billing:", error);
  } finally {
    sweepingBilling = false;
  }
}

export async function runSessionWorker(signal: AbortSignal): Promise<void> {
  console.log(billingStartupLine());
  const boss = await startJobQueue({ worker: true });
  const active = new ActiveJobs();

  // The queues whose jobs need the storage. A worker that can't reach it leaves
  // them to one that can (watchStorage).
  const transcriptionWork = {
    batchSize: TRANSCRIPTION_CONCURRENCY,
    perJobResults: true,
    // For each job's own retry limit, in its retry log line.
    includeMetadata: true,
  } as const;
  const storageQueues: [name: string, loops: number, startLoop: () => Promise<string[]>][] = [
    [
      JOB_QUEUES.transcribeSegment,
      1,
      () =>
        workQueue<TranscribeSegmentJob, typeof transcriptionWork>(
          boss,
          JOB_QUEUES.transcribeSegment,
          1,
          transcriptionWork,
          async (jobs) => {
            const batch = new JobBatch(jobs.length);
            return Promise.all(
              jobs.map(async (job) => {
                const transcribe = () =>
                  transcribeOne(job.id, job.data, job.signal, job.retryCount, {
                    retryLimit: job.retryLimit,
                    shutdown: signal,
                    released: () => active.released(JOB_QUEUES.transcribeSegment, job.id),
                  });
                try {
                  await runJob(
                    active,
                    JOB_QUEUES.transcribeSegment,
                    job,
                    () => batch.run(transcribe),
                    batch.over,
                  );
                  return { id: job.id, status: "completed" as const };
                } catch (error) {
                  return {
                    id: job.id,
                    status: "failed" as const,
                    output: errorMessage(asError(error)),
                  };
                }
              }),
            );
          },
        ),
    ],
    [
      JOB_QUEUES.advanceProcessingRun,
      PROCESSING_CONCURRENCY,
      () =>
        workQueue<AdvanceProcessingRunJob>(
          boss,
          JOB_QUEUES.advanceProcessingRun,
          1,
          {},
          async ([job]) => {
            if (job)
              await runJob(active, JOB_QUEUES.advanceProcessingRun, job, () =>
                processRun(job.id, job.data, job.retryCount),
              );
          },
        ),
    ],
    // Speaker detection holds a whole recording in memory on the diarization
    // server, so one at a time.
    [
      JOB_QUEUES.detectSpeakers,
      1,
      () =>
        workQueue<DetectSpeakersJob>(boss, JOB_QUEUES.detectSpeakers, 1, {}, async ([job]) => {
          if (!job) return;
          await runJob(active, JOB_QUEUES.detectSpeakers, job, () =>
            detectSpeakersOne(job.id, job.data, job.signal, job.retryCount),
          );
        }),
    ],
    // ffmpeg reads a whole track at a time.
    [
      JOB_QUEUES.splitTrack,
      TRACK_SPLIT_CONCURRENCY,
      () =>
        workQueue<SplitTrackJob>(boss, JOB_QUEUES.splitTrack, 1, {}, async ([job]) => {
          if (!job) return;
          await runJob(active, JOB_QUEUES.splitTrack, job, () =>
            splitTrackOne(job.id, job.data, job.signal, job.retryCount),
          );
        }),
    ],
    [
      JOB_QUEUES.updateCampaignWorld,
      1,
      async () => [
        await boss.work<UpdateCampaignWorldJob>(JOB_QUEUES.updateCampaignWorld, async ([job]) => {
          if (job)
            await runJob(active, JOB_QUEUES.updateCampaignWorld, job, () =>
              updateCampaignWorldStep(job.data, job.retryCount),
            );
        }),
      ],
    ],
  ];
  const storageGates: QueueGate[] = [];
  for (const [name, loops, startLoop] of storageQueues)
    storageGates.push(...(await startGatedLoops(boss, name, loops, startLoop, signal)));
  await boss.work<BackfillCampaignRecapsJob>(JOB_QUEUES.backfillCampaignRecaps, async ([job]) => {
    if (job)
      await runJob(active, JOB_QUEUES.backfillCampaignRecaps, job, () =>
        backfillCampaignStep(job.data).then(() =>
          clearStoppedWork(job.data.campaignId, "backfill"),
        ),
      );
  });
  await boss.work<LinkCampaignRecapsJob>(JOB_QUEUES.linkCampaignRecaps, async ([job]) => {
    if (job)
      await runJob(active, JOB_QUEUES.linkCampaignRecaps, job, () =>
        linkCampaignRecapsStep(job.data, job.retryCount).then(() =>
          clearStoppedWork(job.data.campaignId, "links"),
        ),
      );
  });
  // Gives work up once its attempts are spent, unless the last one only lapsed.
  const runDeadJob = (
    name: string,
    job: { id: string; retryCount: number },
    giveUp: () => Promise<unknown>,
  ) =>
    runJob(active, name, job, async () => {
      if (await onceDatabaseAnswers(() => putBackLapsedJob(name, job.id))) {
        console.log(`[worker] ${name}: job ${job.id} lapsed on its last attempt; not given up`);
        return;
      }
      // Nobody would hear of the work if this failed as often as it may.
      await onceDatabaseAnswers(giveUp);
    });
  await boss.work<TranscribeSegmentJob>(JOB_QUEUES.transcribeSegmentDead, async ([job]) => {
    if (!job) return;
    await runDeadJob(JOB_QUEUES.transcribeSegmentDead, job, () =>
      failSegmentTranscription(
        job.data.jobId,
        job.data.runId,
        job.data.sessionId,
        job.data.segmentId,
        "Transcription exhausted its retry limit",
      ),
    );
  });
  await boss.work<DetectSpeakersJob>(JOB_QUEUES.detectSpeakersDead, async ([job]) => {
    if (!job) return;
    await runDeadJob(JOB_QUEUES.detectSpeakersDead, job, () =>
      failSpeakerDetection(job.data.sessionId, job.data.runId, SPEAKER_DETECTION_EXHAUSTED),
    );
  });
  await boss.work<SplitTrackJob>(JOB_QUEUES.splitTrackDead, async ([job]) => {
    if (!job) return;
    await runDeadJob(JOB_QUEUES.splitTrackDead, job, () => exhaustTrackSplitJob(job.data));
  });
  await boss.work<AdvanceProcessingRunJob>(JOB_QUEUES.advanceProcessingRunDead, async ([job]) => {
    if (!job) return;
    await runDeadJob(JOB_QUEUES.advanceProcessingRunDead, job, async () =>
      logPublishedRecap(
        job.data.runId,
        await exhaustProcessingRun(job.data, "Processing exhausted its retry limit"),
      ),
    );
  });
  const linksDead = JOB_QUEUES.linkCampaignRecapsDead;
  await boss.work<LinkCampaignRecapsJob>(linksDead, { includeMetadata: true }, async ([job]) => {
    if (job) await runDeadJob(linksDead, job, () => stopCampaignWork("links", job));
  });
  const backfillDead = JOB_QUEUES.backfillCampaignRecapsDead;
  await boss.work<BackfillCampaignRecapsJob>(
    backfillDead,
    { includeMetadata: true },
    async ([job]) => {
      if (job) await runDeadJob(backfillDead, job, () => stopCampaignWork("backfill", job));
    },
  );
  const worldDead = JOB_QUEUES.updateCampaignWorldDead;
  await boss.work<UpdateCampaignWorldJob>(worldDead, async ([job]) => {
    if (!job) return;
    await runDeadJob(worldDead, job, async () =>
      // The failures page lists it by the session it stopped at.
      console.error(`[world] campaign ${job.data.campaignId}: its world job gave up`),
    );
  });

  const endStorageWatch = watchStorage((cutOff) => {
    if (signal.aborted) return;
    for (const gate of storageGates) void gate.set(!cutOff);
  });
  const stopWatching = watchDatabase(active);
  // The jobs taken up above would end with the worker, so this waits out a lock.
  // A stop doesn't wait for it: those jobs must go back in time.
  await Promise.race([onceDatabaseAnswers(reconcilePendingJobs), abortPromise(signal)]);
  console.log("[worker] pg-boss workers started");
  void sweepOrphans();
  const orphanSweep = setInterval(() => void sweepOrphans(), ORPHAN_SWEEP_MS);
  orphanSweep.unref();
  void noteOldTranscriptGaps(signal);
  void sweepUploads();
  const uploadSweep = setInterval(() => void sweepUploads(), UPLOAD_SWEEP_MS);
  uploadSweep.unref();
  void sweepBillingWaits();
  const billingSweep = setInterval(() => void sweepBillingWaits(), BILLING_SWEEP_MS);
  billingSweep.unref();
  void sweepAudioWaits();
  const audioSweep = setInterval(() => void sweepAudioWaits(), AUDIO_SWEEP_MS);
  audioSweep.unref();
  await abortPromise(signal);
  clearInterval(orphanSweep);
  clearInterval(uploadSweep);
  clearInterval(billingSweep);
  clearInterval(audioSweep);
  endStorageWatch();
  await drainAndStop({
    queues: Object.values(JOB_QUEUES),
    active,
    offWork: (name) => boss.offWork(name, { wait: true }),
    releaseActiveJobs,
    stop: () => stopJobQueue({ graceful: false }),
    drainMs: SHUTDOWN_DRAIN_MS,
    settleMs: SHUTDOWN_SETTLE_MS,
    answerMs: SHUTDOWN_ANSWER_MS,
  });
  stopWatching();
  console.log("[worker] pg-boss workers stopped");
}
