import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProcessingRunData } from "@rainbot/db";
import { FfmpegError } from "./clip-audio.ts";
import {
  AiConfigurationError,
  AiServiceUnavailableError,
  FfmpegStepError,
  TrackGoneError,
  ContextOverflowError,
  UnrecoverableTaskError,
} from "./errors.ts";

// An in-memory processing run: the db fakes below move it through its stages
// the way the conditional transitions in @rainbot/db do, so processRun's loop
// can be driven end to end.
const state = vi.hoisted(() => ({ run: null as ProcessingRunData | null }));

const JOB_QUEUES = vi.hoisted(() => ({
  transcribeSegment: "transcribe-segment",
  transcribeSegmentDead: "transcribe-segment-dead",
  advanceProcessingRun: "advance-processing-run",
  advanceProcessingRunDead: "advance-processing-run-dead",
  backfillCampaignRecaps: "backfill-campaign-recaps",
  backfillCampaignRecapsDead: "backfill-campaign-recaps-dead",
  updateCampaignWorld: "update-campaign-world",
  updateCampaignWorldDead: "update-campaign-world-dead",
  linkCampaignRecaps: "link-campaign-recaps",
  linkCampaignRecapsDead: "link-campaign-recaps-dead",
  detectSpeakers: "detect-speakers",
  detectSpeakersDead: "detect-speakers-dead",
  splitTrack: "split-track",
  splitTrackDead: "split-track-dead",
}));

const db = vi.hoisted(() => ({
  putBackLapsedJob: vi.fn(async () => false),
  recordWorldUpdate: vi.fn(),
  recordWorldUpdateFailure: vi.fn(),
  recordStoppedWork: vi.fn(async () => undefined),
  clearStoppedWork: vi.fn(async () => undefined),
  endStorageHold: vi.fn(async () => undefined),
  claimInference: vi.fn(),
  parkRun: vi.fn(),
  parkSegment: vi.fn(),
  parkCampaignWork: vi.fn(),
  nextWorldStep: vi.fn(),
  nextRecapLinkStep: vi.fn(),
  useNewNames: vi.fn(),
  nextBackfillStep: vi.fn(),
  startInferenceRegeneration: vi.fn(),
  releaseBillingWaits: vi.fn(),
  getProcessingRun: vi.fn(),
  claimAggregationIfReady: vi.fn(),
  getTranscriptSegments: vi.fn(),
  getTranscriptGaps: vi.fn(),
  hasTranscribedLines: vi.fn(async () => false),
  getPublishedLinesToKeep: vi.fn(),
  keepPublishedLines: vi.fn(),
  storeAggregatedTranscript: vi.fn(),
  storeRunLedger: vi.fn(),
  storeRunRecap: vi.fn(),
  storeRunTitle: vi.fn(),
  completeProcessingRun: vi.fn(),
  enqueueWorldUpdate: vi.fn(),
  enqueueRecapLinks: vi.fn(),
  failProcessingRun: vi.fn(),
  exhaustProcessingRun: vi.fn(),
  enqueueRecapLinkNotice: vi.fn(),
  recordProcessingRunError: vi.fn(),
  waitProcessingRun: vi.fn(),
  clearProcessingRunWait: vi.fn(),
  interruptProcessingRunWait: vi.fn(),
  markNotificationComplete: vi.fn(),
  markNotificationFailed: vi.fn(),
  claimSegmentForTranscription: vi.fn(),
  completeSegmentTranscription: vi.fn(),
  failSegmentTranscription: vi.fn(),
  waitSegmentTranscription: vi.fn(),
  startJobQueue: vi.fn(),
  stopJobQueue: vi.fn(),
  reconcilePendingJobs: vi.fn(),
  releaseActiveJobs: vi.fn(),
  failSpeakerDetection: vi.fn(),
  waitSpeakerDetection: vi.fn(),
  getSpeakerDetectionTarget: vi.fn(),
  failTrackSplit: vi.fn(),
  requeueTrackOverTime: vi.fn(),
  exhaustTrackSplit: vi.fn(),
  listTranscriptsWithoutGaps: vi.fn(async (): Promise<unknown[]> => []),
  noteTranscriptGaps: vi.fn(),
}));
const speakers = vi.hoisted(() => ({ detectSpeakers: vi.fn() }));
const tracks = vi.hoisted(() => ({ splitTrack: vi.fn() }));
const storage = vi.hoisted(() => ({
  uploadArtifact: vi.fn(),
  downloadFile: vi.fn(),
  loadTranscriptArtifact: vi.fn(),
  loadSessionLedgerArtifact: vi.fn(),
  sweepOrphanedObjects: vi.fn(),
  sweepStoredUploads: vi.fn(),
  isAnswering: vi.fn(async () => true),
}));
const tasks = vi.hoisted(() => ({
  summarize: vi.fn(),
  recap: vi.fn(),
  generateTitle: vi.fn(),
  updateWorld: vi.fn(),
  transcriptionModel: vi.fn(),
  transcribeSegment: vi.fn(),
}));
const notify = vi.hoisted(() => ({ postSessionLink: vi.fn(), sessionLinkPosted: vi.fn() }));

vi.mock("@rainbot/db", async (importOriginal) => ({
  ...(await import("./testing/storage-mocks.ts")).storageDbMock,
  JOB_QUEUES,
  aiHeldJob: (reason: string) => reason.slice(0, reason.indexOf("_")),
  isAiBusyWait: (reason: string | null) => reason?.endsWith("_busy") ?? false,
  workQueue: (await importOriginal<typeof import("@rainbot/db")>()).workQueue,
  ...(await import("../../db/src/unsplit-tracks.ts")),
  SPLIT_TRACK_RETRIES: 3,
  dmBillingEnabled: () => false,
  ...db,
}));
vi.mock("@rainbot/storage", async () => ({
  ...(await import("./testing/storage-mocks.ts")).storageMock,
  ArtifactIntegrityError: class ArtifactIntegrityError extends Error {},
  artifactContentHash: (body: string) => `hash-${body.length}`,
  artifactObjectKey: (...parts: string[]) => parts.join("/"),
  getArtifactStorage: () => ({ uploadArtifact: storage.uploadArtifact }),
  getAudioStorage: () => ({
    bucket: "audio",
    downloadFile: storage.downloadFile,
    isAnswering: storage.isAnswering,
    isMissing: async () => false,
  }),
  loadTranscriptArtifact: storage.loadTranscriptArtifact,
  loadSessionLedgerArtifact: storage.loadSessionLedgerArtifact,
  sweepOrphanedObjects: storage.sweepOrphanedObjects,
  sweepStoredUploads: storage.sweepStoredUploads,
}));
vi.mock("./tasks.ts", () => tasks);
vi.mock("./notify.ts", () => notify);
vi.mock("./detect-speakers.ts", () => speakers);
vi.mock("./split-track.ts", () => tracks);

const { TRACK_BREAKS_FFMPEG } = await import("@rainbot/db");
const { ArtifactIntegrityError } = await import("@rainbot/storage");
const {
  MODEL_WAIT_SECONDS,
  PROVIDER_WAIT_SECONDS,
  detectSpeakersOne,
  sweepBillingWaits,
  sweepUploads,
  updateCampaignWorldStep,
  linkCampaignRecapsStep,
  backfillCampaignStep,
  processRun,
  runSessionWorker,
  TRACK_SPLIT_EXHAUSTED,
  TRACK_SPLIT_UNREADABLE,
  exhaustTrackSplitJob,
  splitTrackOne,
  transcribeOne,
} = await import("./session-worker.ts");

const TRANSCRIPT = { version: 1, segments: [{ text: "We enter the Mirrorways." }] };
const LEDGER = { events: ["entered"] };
const RECAP = { markdown: "# Recap", recap: { epicMoments: [], openThreads: [], newFaces: [] } };

function baseRun(overrides: Partial<ProcessingRunData> = {}): ProcessingRunData {
  return {
    id: "run-1",
    sessionId: "session-1",
    campaignId: "campaign-1",
    kind: "recording",
    status: "aggregating",
    sourceTranscriptArtifact: null,
    generatedTranscriptArtifact: null,
    generatedLedgerArtifact: null,
    recap: null,
    title: null,
    notificationChannelId: null,
    notificationStatus: null,
    failureNoticePosted: false,
    waitingFor: null,
    waitingSince: null,
    naming: null,
    namesChanged: false,
    startedAt: new Date(0),
    ...overrides,
  };
}

function artifactRef(kind: string) {
  return {
    id: `${kind}-artifact`,
    kind,
    bucket: "artifacts",
    objectKey: `${kind}.json`,
    contentType: "application/json",
    formatVersion: 1,
    byteSize: 1,
    sha256: "sha",
  } as ProcessingRunData["generatedTranscriptArtifact"];
}

// Each transition only applies when the run is still at the stage it expects,
// like the WHERE status = ... in processing-runs.ts.
function advance(from: ProcessingRunData["status"], patch: Partial<ProcessingRunData>): boolean {
  if (!state.run || state.run.status !== from) return false;
  state.run = { ...state.run, ...patch };
  return true;
}

let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  state.run = baseRun();
  db.claimInference.mockResolvedValue(true);

  db.getProcessingRun.mockImplementation(async () => (state.run ? { ...state.run } : null));
  db.claimAggregationIfReady.mockResolvedValue(false);
  db.getTranscriptSegments.mockResolvedValue(TRANSCRIPT.segments);
  db.getTranscriptGaps.mockResolvedValue([]);
  db.getPublishedLinesToKeep.mockResolvedValue(null);
  db.storeAggregatedTranscript.mockImplementation(async () =>
    advance("aggregating", {
      status: "summarizing",
      generatedTranscriptArtifact: artifactRef("transcript"),
    }),
  );
  db.storeRunLedger.mockImplementation(async () =>
    advance("summarizing", {
      status: "recapping",
      generatedLedgerArtifact: artifactRef("session_ledger"),
    }),
  );
  db.storeRunRecap.mockImplementation(async (_runId: string, markdown: string) =>
    advance("recapping", { status: "titling", recap: markdown }),
  );
  db.storeRunTitle.mockImplementation(async (_runId: string, title: string) =>
    advance("titling", { title }),
  );
  db.completeProcessingRun.mockImplementation(async () =>
    state.run && ["aggregating", "summarizing", "titling"].includes(state.run.status)
      ? advance(state.run.status, { status: "done" })
      : false,
  );
  db.markNotificationComplete.mockImplementation(async () => {
    if (state.run) state.run = { ...state.run, notificationStatus: "completed" };
  });
  db.markNotificationFailed.mockResolvedValue(undefined);
  db.enqueueWorldUpdate.mockResolvedValue(undefined);
  db.failProcessingRun.mockResolvedValue(undefined);
  db.recordProcessingRunError.mockResolvedValue(true);
  db.waitProcessingRun.mockResolvedValue(undefined);
  db.clearProcessingRunWait.mockResolvedValue(undefined);
  db.interruptProcessingRunWait.mockResolvedValue(undefined);

  storage.uploadArtifact.mockImplementation(async (objectKey: string) => ({ objectKey }));
  storage.loadTranscriptArtifact.mockResolvedValue(TRANSCRIPT);
  storage.loadSessionLedgerArtifact.mockResolvedValue(LEDGER);
  tasks.summarize.mockResolvedValue(LEDGER);
  tasks.recap.mockResolvedValue(RECAP);
  tasks.generateTitle.mockResolvedValue("Into the Mirrorways");
  notify.postSessionLink.mockResolvedValue(undefined);
  notify.sessionLinkPosted.mockResolvedValue(false);
});

function uploadedKinds(): string[] {
  return storage.uploadArtifact.mock.calls.map(([key]) => String(key).split("/")[3]!);
}

describe("processRun stage loop", () => {
  it("takes an aggregating run through every stage to done in one job", async () => {
    state.run = baseRun({ notificationChannelId: "channel-1", notificationStatus: "pending" });

    await processRun("job-1", { runId: "run-1" });

    expect(state.run.status).toBe("done");
    expect(state.run.title).toBe("Into the Mirrorways");
    expect(uploadedKinds()).toEqual(["transcript", "session_ledger"]);
    expect(JSON.parse(storage.uploadArtifact.mock.calls[0]![1] as string)).toEqual(TRANSCRIPT);
    expect(JSON.parse(storage.uploadArtifact.mock.calls[1]![1] as string)).toEqual(LEDGER);
    expect(tasks.summarize).toHaveBeenCalledWith(TRANSCRIPT, "campaign-1", "session-1");
    expect(tasks.recap).toHaveBeenCalledWith(TRANSCRIPT, LEDGER, "campaign-1", "session-1");
    expect(tasks.generateTitle).toHaveBeenCalledWith("campaign-1", "session-1", "# Recap");
    expect(db.storeRunRecap).toHaveBeenCalledWith("run-1", RECAP.markdown, RECAP.recap);
    expect(db.enqueueWorldUpdate).toHaveBeenCalledOnce();
    expect(db.enqueueWorldUpdate).toHaveBeenCalledWith({ campaignId: "campaign-1" });
    // The pipeline job hands the recap link to the run's own link job.
    expect(db.enqueueRecapLinkNotice).toHaveBeenCalledExactlyOnceWith("run-1");
    expect(notify.postSessionLink).not.toHaveBeenCalled();
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    expect(db.clearProcessingRunWait).not.toHaveBeenCalled();
  });

  it("keeps the published lines of clips it couldn't transcribe, before reading its lines", async () => {
    state.run = baseRun();
    const artifact = artifactRef("transcript");
    const [lost, other] = [{ segmentId: "clip-1" }, { segmentId: "clip-2" }];
    db.getPublishedLinesToKeep.mockResolvedValue({ artifact, segmentIds: ["clip-1", "clip-3"] });
    storage.loadTranscriptArtifact.mockResolvedValueOnce({ version: 1, segments: [lost, other] });

    await processRun("job-1", { runId: "run-1" });

    expect(storage.loadTranscriptArtifact).toHaveBeenNthCalledWith(1, artifact);
    expect(db.keepPublishedLines).toHaveBeenCalledExactlyOnceWith("run-1", [lost]);
    expect(db.keepPublishedLines.mock.invocationCallOrder[0]).toBeLessThan(
      db.getTranscriptSegments.mock.invocationCallOrder[0]!,
    );
    expect(state.run.status).toBe("done");
  });

  it("resumes a redelivered run at its stage without redoing earlier ones", async () => {
    state.run = baseRun({
      status: "recapping",
      generatedTranscriptArtifact: artifactRef("transcript"),
      generatedLedgerArtifact: artifactRef("session_ledger"),
    });

    await processRun("job-2", { runId: "run-1" });

    expect(state.run.status).toBe("done");
    expect(tasks.summarize).not.toHaveBeenCalled();
    expect(db.storeAggregatedTranscript).not.toHaveBeenCalled();
    expect(storage.uploadArtifact).not.toHaveBeenCalled();
    expect(storage.loadSessionLedgerArtifact).toHaveBeenCalledWith(artifactRef("session_ledger"));
    expect(tasks.recap).toHaveBeenCalledOnce();
    expect(tasks.generateTitle).toHaveBeenCalledOnce();
  });

  it("resumes at titling from the stored recap", async () => {
    state.run = baseRun({ status: "titling", recap: "# Stored recap" });

    await processRun("job-3", { runId: "run-1" });

    expect(tasks.recap).not.toHaveBeenCalled();
    expect(tasks.generateTitle).toHaveBeenCalledWith("campaign-1", "session-1", "# Stored recap");
    expect(state.run.status).toBe("done");
    expect(db.enqueueWorldUpdate).toHaveBeenCalledOnce();
  });

  it("summarizes an inference run from its source transcript", async () => {
    const source = artifactRef("transcript");
    state.run = baseRun({
      kind: "inference",
      status: "summarizing",
      sourceTranscriptArtifact: source,
    });

    await processRun("job-4", { runId: "run-1" });

    expect(storage.loadTranscriptArtifact).toHaveBeenCalledWith(source);
    expect(state.run.status).toBe("done");
  });

  it("ends an inference run whose source transcript has no lines without a model", async () => {
    state.run = baseRun({
      kind: "inference",
      status: "summarizing",
      sourceTranscriptArtifact: artifactRef("transcript"),
    });
    storage.loadTranscriptArtifact.mockResolvedValue({ version: 1, segments: [] });

    await processRun("job-4", { runId: "run-1" });

    expect(state.run.status).toBe("done");
    expect(tasks.summarize).not.toHaveBeenCalled();
    expect(db.enqueueWorldUpdate).toHaveBeenCalledOnce();
  });

  it("leaves a transcribing run to the aggregation barrier", async () => {
    state.run = baseRun({ status: "transcribing" });
    db.claimAggregationIfReady.mockResolvedValue(true);

    await processRun("job-5", { runId: "run-1" });

    expect(db.claimAggregationIfReady).toHaveBeenCalledWith("run-1");
    expect(db.getProcessingRun).toHaveBeenCalledOnce();
    expect(tasks.summarize).not.toHaveBeenCalled();
  });

  it("does nothing for a run that no longer exists", async () => {
    state.run = null;

    await expect(processRun("job-6", { runId: "run-1" })).resolves.toBeUndefined();

    expect(db.failProcessingRun).not.toHaveBeenCalled();
  });

  it("finishes a run with no transcribed speech without inference", async () => {
    db.getTranscriptSegments.mockResolvedValue([]);
    db.storeAggregatedTranscript.mockResolvedValue(true);
    db.completeProcessingRun.mockImplementation(async () =>
      advance("aggregating", { status: "done" }),
    );

    await processRun("job-7", { runId: "run-1" });

    expect(state.run!.status).toBe("done");
    expect(tasks.summarize).not.toHaveBeenCalled();
    expect(db.enqueueWorldUpdate).toHaveBeenCalledOnce();
  });

  it("records lost clips as gaps in the aggregated transcript", async () => {
    const gaps = [{ segmentId: "segment-2", reason: "audio_lost" }];
    db.getTranscriptGaps.mockResolvedValue(gaps);
    db.storeRunLedger.mockImplementation(async () => {
      state.run = null;
      return false;
    });

    await processRun("job-8", { runId: "run-1" });

    expect(db.getTranscriptGaps).toHaveBeenCalledWith("session-1", "run-1");
    const transcript = JSON.parse(storage.uploadArtifact.mock.calls[0]![1] as string);
    expect(transcript).toEqual({ ...TRANSCRIPT, gaps });
  });

  it("does not complete a run another job already moved past aggregation", async () => {
    db.getTranscriptSegments.mockResolvedValue([]);
    db.storeAggregatedTranscript.mockImplementation(async () => {
      state.run = null;
      return false;
    });

    await processRun("job-9", { runId: "run-1" });

    expect(db.completeProcessingRun).not.toHaveBeenCalled();
    expect(db.enqueueWorldUpdate).not.toHaveBeenCalled();
  });

  it("does not queue a world update when the title was already stored by another job", async () => {
    state.run = baseRun({ status: "titling", recap: "# Recap" });
    db.storeRunTitle.mockImplementation(async () => {
      state.run = { ...state.run!, status: "done" };
      return false;
    });

    await processRun("job-10", { runId: "run-1" });

    expect(db.completeProcessingRun).not.toHaveBeenCalled();
    expect(db.enqueueWorldUpdate).not.toHaveBeenCalled();
  });

  it("starts the slow count again for the next stage once one completes", async () => {
    // The ledger was held for slowness before; this job finishes it, then the
    // recap is slow too.
    state.run = baseRun({
      status: "summarizing",
      generatedTranscriptArtifact: artifactRef("transcript"),
    });
    tasks.recap.mockRejectedValue(
      new AiServiceUnavailableError(
        "recaps_busy",
        "slow to answer",
        { providerId: "p1", baseUrl: "http://gpu.test/v1", provider: "Home GPU", model: "qwen" },
        { slow: true, delaySeconds: 60 },
      ),
    );

    await processRun("job-12", { runId: "run-1", slowHolds: 5 });

    expect(state.run.status).toBe("recapping");
    expect(db.waitProcessingRun).toHaveBeenCalledWith(
      "run-1",
      { id: "job-12", retryCount: 0 },
      "recaps_busy",
      "slow to answer",
      60,
      1,
    );
  });

  it("clears a run's wait once a stage completes", async () => {
    state.run = baseRun({ status: "titling", recap: "# Recap", waitingFor: "recaps_no_model" });

    await processRun("job-11", { runId: "run-1" });

    expect(db.clearProcessingRunWait).toHaveBeenCalledWith("run-1");
    expect(state.run.status).toBe("done");
  });

  describe("errors", () => {
    it("fails the run when titling finds no recap", async () => {
      state.run = baseRun({ status: "titling", recap: null });

      await processRun("job-1", { runId: "run-1" });

      expect(db.failProcessingRun).toHaveBeenCalledWith(
        "run-1",
        expect.stringContaining("has no recap"),
      );
      expect(tasks.generateTitle).not.toHaveBeenCalled();
    });

    it("fails the run when recapping finds no ledger", async () => {
      state.run = baseRun({
        status: "recapping",
        generatedTranscriptArtifact: artifactRef("transcript"),
      });

      await processRun("job-1", { runId: "run-1" });

      expect(db.failProcessingRun).toHaveBeenCalledWith(
        "run-1",
        expect.stringContaining("no session ledger artifact"),
      );
      expect(tasks.recap).not.toHaveBeenCalled();
    });

    it("fails the run when summarizing finds no transcript", async () => {
      state.run = baseRun({ status: "summarizing" });

      await processRun("job-1", { runId: "run-1" });

      expect(db.failProcessingRun).toHaveBeenCalledWith(
        "run-1",
        expect.stringContaining("no transcript artifact"),
      );
    });

    it("fails the run when a stored artifact does not match its hash", async () => {
      state.run = baseRun({
        status: "summarizing",
        generatedTranscriptArtifact: artifactRef("transcript"),
      });
      storage.loadTranscriptArtifact.mockRejectedValue(new ArtifactIntegrityError("sha mismatch"));

      await expect(processRun("job-1", { runId: "run-1" })).resolves.toBeUndefined();

      expect(db.failProcessingRun).toHaveBeenCalledWith(
        "run-1",
        expect.stringContaining("sha mismatch"),
      );
      expect(db.recordProcessingRunError).not.toHaveBeenCalled();
    });

    it("fails the run at once when the session is too long for the model, storing no stack", async () => {
      state.run = baseRun({
        status: "summarizing",
        generatedTranscriptArtifact: artifactRef("transcript"),
      });
      const overflow = new ContextOverflowError(
        "Home GPU/qwen",
        { contextTokens: 32768, requestTokens: 75528 },
        " (400): the request exceeds the available context size, try increasing it",
      );
      tasks.summarize.mockRejectedValue(overflow);

      await expect(processRun("job-1", { runId: "run-1" })).resolves.toBeUndefined();

      expect(db.failProcessingRun).toHaveBeenCalledWith("run-1", overflow.message);
      expect(overflow.message).not.toMatch(/\n\s+at /);
      expect(db.recordProcessingRunError).not.toHaveBeenCalled();
    });

    it("keeps the progress of earlier stages when a later one hits an outage", async () => {
      tasks.recap.mockRejectedValue(new Error("502 Bad Gateway"));

      await expect(processRun("job-1", { runId: "run-1" })).rejects.toThrow("502");

      expect(state.run!.status).toBe("recapping");
      expect(db.recordProcessingRunError).toHaveBeenCalledWith(
        "run-1",
        expect.stringContaining("502"),
      );
      expect(db.failProcessingRun).not.toHaveBeenCalled();
      expect(errors).toHaveBeenCalledExactlyOnceWith(
        "[worker] session session-1 run run-1 failed at a step:",
        expect.stringMatching(/^Error: 502 Bad Gateway\n +at /),
      );
    });

    it("still throws the outage when recording its error fails too", async () => {
      state.run = baseRun({
        status: "summarizing",
        generatedTranscriptArtifact: artifactRef("transcript"),
      });
      tasks.summarize.mockRejectedValue(new Error("503 Service Unavailable"));
      db.recordProcessingRunError.mockRejectedValue(new Error("db down"));

      await expect(processRun("job-1", { runId: "run-1" })).rejects.toThrow("503");

      expect(errors).toHaveBeenCalledWith(
        "[worker] could not record error for run run-1:",
        expect.objectContaining({ message: "db down" }),
      );
    });

    it("waits at the stage it reached when the AI settings stop it", async () => {
      const noModel = "No model is set for Recaps and world.";
      tasks.generateTitle.mockRejectedValue(new AiConfigurationError("recaps_no_model", noModel));

      await processRun("job-1", { runId: "run-1" });

      expect(state.run!.status).toBe("titling");
      expect(db.waitProcessingRun).toHaveBeenCalledWith(
        "run-1",
        { id: "job-1", retryCount: 0 },
        "recaps_no_model",
        noModel,
        MODEL_WAIT_SECONDS,
      );
      expect(db.recordProcessingRunError).not.toHaveBeenCalled();
    });
  });

  describe("notifications", () => {
    it("posts the failure notice for a failed run once", async () => {
      state.run = baseRun({
        status: "failed",
        notificationChannelId: "channel-1",
        notificationStatus: "pending",
      });

      await processRun("job-1", { runId: "run-1" });
      await processRun("job-1", { runId: "run-1" });

      expect(notify.postSessionLink).toHaveBeenCalledOnce();
      expect(notify.postSessionLink).toHaveBeenCalledWith(
        { channelId: "channel-1", campaignId: "campaign-1", sessionId: "session-1", title: null },
        "failed",
      );
      expect(db.markNotificationComplete).toHaveBeenCalledOnce();
    });

    it("keeps the run's own error when the failure notice cannot be posted", async () => {
      state.run = baseRun({
        status: "failed",
        notificationChannelId: "channel-1",
        notificationStatus: "pending",
      });
      notify.postSessionLink.mockRejectedValue(new Error("Missing Access"));

      await expect(processRun("job-1", { runId: "run-1" })).resolves.toBeUndefined();

      expect(db.markNotificationFailed).toHaveBeenCalledWith("run-1", null);
      expect(db.markNotificationComplete).not.toHaveBeenCalled();
    });

    it("posts the recap link once from the run's link job", async () => {
      state.run = baseRun({
        status: "done",
        recap: "They found the vault.",
        notificationChannelId: "channel-1",
        notificationStatus: "pending",
      });

      await processRun("job-1", { runId: "run-1", notice: "ready" });

      expect(notify.postSessionLink).toHaveBeenCalledExactlyOnceWith(
        { channelId: "channel-1", campaignId: "campaign-1", sessionId: "session-1", title: null },
        "ready",
      );
      expect(db.markNotificationComplete).toHaveBeenCalledWith("run-1");
      expect(db.enqueueRecapLinkNotice).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      "says nobody spoke when there is no recap, with a failure notice before it: %s",
      async (failureNoticePosted) => {
        state.run = baseRun({
          status: "done",
          notificationChannelId: "channel-1",
          notificationStatus: "pending",
          failureNoticePosted,
        });

        await processRun("job-1", { runId: "run-1", notice: "ready" });

        expect(notify.postSessionLink).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sessionId: "session-1" }),
          "no-speech",
        );
      },
    );

    it("says Libby finished after all when an earlier run posted a failure notice", async () => {
      state.run = baseRun({
        kind: "retranscription",
        status: "done",
        recap: "They found the vault.",
        title: "The Sunken Vault",
        notificationChannelId: "channel-1",
        notificationStatus: "pending",
        failureNoticePosted: true,
      });

      await processRun("job-1", { runId: "run-1", notice: "ready" });

      const notification = {
        channelId: "channel-1",
        campaignId: "campaign-1",
        sessionId: "session-1",
        title: "The Sunken Vault",
      };
      expect(notify.sessionLinkPosted).toHaveBeenCalledWith(notification, "recovered");
      expect(notify.postSessionLink).toHaveBeenCalledExactlyOnceWith(notification, "recovered");
      expect(db.markNotificationComplete).toHaveBeenCalledWith("run-1");
    });

    it("records why Discord refused the recap link", async () => {
      state.run = baseRun({
        status: "done",
        recap: "They found the vault.",
        notificationChannelId: "channel-1",
        notificationStatus: "pending",
      });
      notify.postSessionLink.mockRejectedValue(
        new UnrecoverableTaskError("Discord refused (403): Missing Access"),
      );

      await processRun("job-1", { runId: "run-1", notice: "ready" });

      expect(db.markNotificationFailed).toHaveBeenCalledWith(
        "run-1",
        expect.stringContaining("Missing Access"),
      );
      expect(db.markNotificationComplete).not.toHaveBeenCalled();
    });

    it.each([
      ["no channel", { notificationChannelId: null, notificationStatus: "pending" as const }],
      ["already sent", { notificationChannelId: "c", notificationStatus: "completed" as const }],
    ])("posts nothing for a done run with %s", async (_label, patch) => {
      state.run = baseRun({ status: "done", ...patch });

      await processRun("job-1", { runId: "run-1" });
      await processRun("job-2", { runId: "run-1", notice: "ready" });

      expect(notify.postSessionLink).not.toHaveBeenCalled();
      expect(db.enqueueRecapLinkNotice).not.toHaveBeenCalled();
      expect(db.markNotificationComplete).not.toHaveBeenCalled();
    });
  });
});

describe("transcribeOne", () => {
  const job = { jobId: "job-1", sessionId: "session-1", runId: "run-1", segmentId: "segment-1" };
  const claimed = {
    ...job,
    campaignId: "campaign-1",
    audioObjectKey: "audio/session-1/segment-1.ogg",
    timestamp: "2026-12-18T00:00:00.000Z",
    userId: "user-1",
    runWaiting: false,
  };
  const target = { provider: { name: "Cloud Whisper" }, model: "whisper-1" };
  let audioPaths: string[];

  beforeEach(() => {
    audioPaths = [];
    db.claimSegmentForTranscription.mockResolvedValue(claimed);
    db.completeSegmentTranscription.mockResolvedValue(undefined);
    db.failSegmentTranscription.mockResolvedValue(undefined);
    db.waitSegmentTranscription.mockResolvedValue("began");
    tasks.transcriptionModel.mockResolvedValue(target);
    storage.downloadFile.mockImplementation(async (_key: string, audioPath: string) => {
      audioPaths.push(audioPath);
      await writeFile(audioPath, "audio");
    });
  });

  it("rejects a job whose payload names another job", async () => {
    await expect(transcribeOne("job-2", job)).rejects.toBeInstanceOf(UnrecoverableTaskError);
    expect(db.claimSegmentForTranscription).not.toHaveBeenCalled();
  });

  it("does nothing when the clip is no longer this job's to transcribe", async () => {
    db.claimSegmentForTranscription.mockResolvedValue(null);

    await transcribeOne("job-1", job);

    expect(db.claimSegmentForTranscription).toHaveBeenCalledWith(
      "job-1",
      "run-1",
      "session-1",
      "segment-1",
    );
    expect(storage.downloadFile).not.toHaveBeenCalled();
  });

  it("transcribes the downloaded clip, stores it and removes the temp file", async () => {
    const segmentTranscript = { text: "Hello, Libby." };
    const signal = new AbortController().signal;
    tasks.transcribeSegment.mockImplementation(async (audioPath: string) => {
      expect(existsSync(audioPath)).toBe(true);
      return segmentTranscript;
    });

    await transcribeOne("job-1", job, signal);

    expect(storage.downloadFile).toHaveBeenCalledWith(claimed.audioObjectKey, audioPaths[0]);
    expect(path.basename(audioPaths[0]!)).toBe("segment-1.ogg");
    expect(tasks.transcribeSegment).toHaveBeenCalledWith(audioPaths[0], claimed, target, signal);
    expect(db.completeSegmentTranscription).toHaveBeenCalledWith(
      "job-1",
      "run-1",
      "session-1",
      "segment-1",
      segmentTranscript,
    );
    expect(db.clearProcessingRunWait).not.toHaveBeenCalled();
    expect(existsSync(path.dirname(audioPaths[0]!))).toBe(false);
  });

  it("throws an outage for pg-boss to retry, keeping the clip pending", async () => {
    tasks.transcribeSegment.mockRejectedValue(new Error("Transcription server returned 503"));

    await expect(transcribeOne("job-1", job)).rejects.toThrow("503");

    expect(db.failSegmentTranscription).not.toHaveBeenCalled();
    expect(db.waitSegmentTranscription).not.toHaveBeenCalled();
    expect(db.completeSegmentTranscription).not.toHaveBeenCalled();
    expect(existsSync(path.dirname(audioPaths[0]!))).toBe(false);
  });

  it("retries a clip whose audio could not be downloaded, leaving no temp files", async () => {
    storage.downloadFile.mockImplementation(async (_key: string, audioPath: string) => {
      audioPaths.push(audioPath);
      throw new Error("storage timeout");
    });

    await expect(transcribeOne("job-1", job)).rejects.toThrow("storage timeout");

    expect(tasks.transcribeSegment).not.toHaveBeenCalled();
    expect(db.failSegmentTranscription).not.toHaveBeenCalled();
    expect(existsSync(path.dirname(audioPaths[0]!))).toBe(false);
  });

  it("fails only this clip when the provider rejects it", async () => {
    tasks.transcribeSegment.mockRejectedValue(new UnrecoverableTaskError("413 Content Too Large"));

    await expect(transcribeOne("job-1", job)).resolves.toBeUndefined();

    expect(db.failSegmentTranscription).toHaveBeenCalledWith(
      "job-1",
      "run-1",
      "session-1",
      "segment-1",
      expect.stringContaining("413 Content Too Large"),
    );
    expect(existsSync(path.dirname(audioPaths[0]!))).toBe(false);
  });

  it("holds the clip, and removes its temp file, when the provider refuses the key", async () => {
    tasks.transcribeSegment.mockRejectedValue(
      new AiConfigurationError("transcription_refused", "401 Unauthorized", {
        provider: "Cloud Whisper",
        model: "whisper-1",
      }),
    );

    await expect(transcribeOne("job-1", job)).resolves.toBeUndefined();

    expect(db.waitSegmentTranscription).toHaveBeenCalledWith(
      "job-1",
      "run-1",
      "session-1",
      "segment-1",
      "transcription_refused",
      "401 Unauthorized",
      PROVIDER_WAIT_SECONDS,
    );
    expect(db.failSegmentTranscription).not.toHaveBeenCalled();
    expect(existsSync(path.dirname(audioPaths[0]!))).toBe(false);
  });

  it("throws when recording a failed clip fails, so pg-boss retries it", async () => {
    tasks.transcribeSegment.mockRejectedValue(new UnrecoverableTaskError("413"));
    db.failSegmentTranscription.mockRejectedValue(new Error("db down"));

    await expect(transcribeOne("job-1", job)).rejects.toThrow("db down");
    expect(existsSync(path.dirname(audioPaths[0]!))).toBe(false);
  });
});

function segmentJob(jobId: string) {
  return { jobId, runId: "run-1", sessionId: "s", segmentId: jobId };
}

describe("runSessionWorker", () => {
  type Handler = (jobs: unknown[]) => Promise<unknown>;
  let handlers: Map<string, Handler>;
  let loops: string[];
  const notifyWorker = vi.fn();

  async function startWorker(): Promise<void> {
    handlers = new Map();
    loops = [];
    notifyWorker.mockReset();
    db.startJobQueue.mockResolvedValue({
      work: vi.fn(async (queue: string, options: unknown, handler?: Handler) => {
        handlers.set(queue, (handler ?? options) as Handler);
        return `${queue}:${loops.push(queue)}`;
      }),
      notifyWorker,
      offWork: vi.fn(async () => {}),
    });
    db.reconcilePendingJobs.mockResolvedValue(undefined);
    db.stopJobQueue.mockResolvedValue(undefined);
    const controller = new AbortController();
    controller.abort();
    await runSessionWorker(controller.signal);
  }

  it("registers every queue, reconciles pending jobs and stops when aborted", async () => {
    await startWorker();

    expect(db.startJobQueue).toHaveBeenCalledWith({ worker: true });
    // Against the real queue list, so a new queue without a handler fails here.
    const actual = await vi.importActual<typeof import("@rainbot/db")>("@rainbot/db");
    expect(JOB_QUEUES).toEqual(actual.JOB_QUEUES);
    expect([...handlers.keys()].toSorted()).toEqual(Object.values(actual.JOB_QUEUES).toSorted());
    expect(db.reconcilePendingJobs).toHaveBeenCalledOnce();
    // Objects a deleted session left in storage are swept at start.
    expect(storage.sweepOrphanedObjects).toHaveBeenCalledOnce();
    // So are uploads that are stored and have no session yet.
    expect(storage.sweepStoredUploads).toHaveBeenCalledOnce();
    // Nothing was running, so nothing is released, and pg-boss stops without
    // its graceful wait, which would fail running jobs and spend an attempt.
    expect(db.releaseActiveJobs).not.toHaveBeenCalled();
    expect(db.stopJobQueue).toHaveBeenCalledExactlyOnceWith({ graceful: false });
  });

  it("reads the gaps of older transcripts once it has started", async () => {
    db.startJobQueue.mockResolvedValue({ work: async () => {}, offWork: async () => {} });
    db.stopJobQueue.mockResolvedValue(undefined);
    db.reconcilePendingJobs.mockReset().mockResolvedValue(undefined);
    db.listTranscriptsWithoutGaps.mockResolvedValueOnce([{ id: "old", objectKey: "old.json" }]);
    storage.loadTranscriptArtifact.mockResolvedValueOnce({
      version: 1,
      segments: [],
      gaps: [{ segmentId: "clip-2" }],
    });
    const controller = new AbortController();
    const worker = runSessionWorker(controller.signal);
    try {
      await vi.waitFor(() =>
        expect(db.noteTranscriptGaps).toHaveBeenCalledExactlyOnceWith("old", ["clip-2"]),
      );
    } finally {
      controller.abort();
      await worker;
    }
  });

  // With boss.work alone, jobs already waiting on these queues would be picked
  // up only every 30 seconds.
  it.each([
    [JOB_QUEUES.transcribeSegment, 1],
    [JOB_QUEUES.advanceProcessingRun, 2],
    [JOB_QUEUES.detectSpeakers, 1],
    [JOB_QUEUES.splitTrack, 2],
  ])("looks for the next %s job as soon as one is done, in %i loops", async (queue, count) => {
    await startWorker();
    expect(loops.filter((name) => name === queue)).toHaveLength(count);

    await handlers.get(queue)!([]);

    expect(notifyWorker).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(`^${queue}:`));
  });

  it("hands a track's job its signal and how often it was tried", async () => {
    await startWorker();
    const broken = new FfmpegStepError(
      "decode",
      new FfmpegError("ffmpeg failed (crashed)", false, null, "crashed"),
    );
    tracks.splitTrack.mockReset().mockRejectedValue(broken);
    db.failTrackSplit.mockReset();
    const data = { sessionId: "manual-1", runId: "run-1", segmentId: "track-02" };
    const { signal } = new AbortController();
    const run = (retryCount: number) =>
      handlers.get(JOB_QUEUES.splitTrack)!([{ id: "job-1", data, signal, retryCount }]);
    await expect(run(2)).rejects.toBe(broken);
    expect(db.failTrackSplit).not.toHaveBeenCalled();
    await run(3);
    expect(db.failTrackSplit).toHaveBeenCalledOnce();
    expect(tracks.splitTrack).toHaveBeenCalledWith(data, signal);
    tracks.splitTrack.mockReset();
  });

  it("drops a clip whose transcription ran out of retries", async () => {
    await startWorker();
    db.failSegmentTranscription.mockResolvedValue(undefined);

    await handlers.get(JOB_QUEUES.transcribeSegmentDead)!([
      {
        id: "dead-1",
        data: { jobId: "job-1", runId: "run-1", sessionId: "session-1", segmentId: "segment-1" },
      },
    ]);

    expect(db.failSegmentTranscription).toHaveBeenCalledWith(
      "job-1",
      "run-1",
      "session-1",
      "segment-1",
      "Transcription exhausted its retry limit",
    );
  });

  it("fails a run whose step ran out of retries", async () => {
    await startWorker();
    db.exhaustProcessingRun.mockResolvedValue(undefined);

    await handlers.get(JOB_QUEUES.advanceProcessingRunDead)!([
      { id: "dead-2", data: { runId: "run-1" } },
    ]);

    expect(db.exhaustProcessingRun).toHaveBeenCalledWith(
      { runId: "run-1" },
      "Processing exhausted its retry limit",
    );
  });

  it("fails speaker detection that ran out of retries", async () => {
    await startWorker();
    db.failSpeakerDetection.mockResolvedValue(undefined);

    await handlers.get(JOB_QUEUES.detectSpeakersDead)!([
      { id: "dead-3", data: { sessionId: "session-1", runId: "run-1" } },
    ]);

    expect(db.failSpeakerDetection).toHaveBeenCalledWith(
      "session-1",
      "run-1",
      "Speaker detection exhausted its retry limit",
    );
  });

  it.each([
    [JOB_QUEUES.linkCampaignRecapsDead, "links"],
    [JOB_QUEUES.backfillCampaignRecapsDead, "backfill"],
  ])("notes for the failures page what a job in %s leaves undone", async (queue, work) => {
    await startWorker();
    const job = { id: "dead-4", data: { campaignId: "campaign-1" } };
    await handlers.get(queue)!([{ ...job, sourceOutput: { message: "no such column" } }]);
    expect(db.recordStoppedWork).toHaveBeenLastCalledWith("campaign-1", work, "no such column");
    const lapsed = { value: { message: "job heartbeat timeout" } };
    await handlers.get(queue)!([{ ...job, sourceOutput: lapsed }]);
    expect(db.recordStoppedWork).toHaveBeenLastCalledWith(
      "campaign-1",
      work,
      "job heartbeat timeout",
    );
    const refused = {
      message: "Failed query: insert … values ($1)\nparams: a secret",
      query: "insert … values ($1)",
      params: ["a secret"],
      cause: { message: "permission denied", code: "42501", severity: "ERROR" },
    };
    errors.mockClear();
    await handlers.get(queue)!([{ ...job, sourceOutput: refused }]);
    const said = "Database error: permission denied (42501)\nFailed query: insert … values ($1)";
    expect(db.recordStoppedWork).toHaveBeenLastCalledWith("campaign-1", work, said);
    expect(errors.mock.calls).toEqual([[expect.stringContaining(said)]]);
    expect(JSON.stringify(errors.mock.calls)).not.toContain("a secret");
    await handlers.get(queue)!([{ ...job, sourceOutput: null }]);
    expect(db.recordStoppedWork).toHaveBeenLastCalledWith(
      "campaign-1",
      work,
      "The job gave up without saying why",
    );
  });

  it("notes it too when a lock is in the way, or the connection breaks", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await startWorker();
      db.putBackLapsedJob.mockRejectedValueOnce(gone());
      db.recordStoppedWork.mockRejectedValueOnce(canceled()).mockRejectedValueOnce(canceled());
      const job = { id: "dead-5", data: { campaignId: "campaign-1" } };
      const done = handlers.get(JOB_QUEUES.linkCampaignRecapsDead)!([job]);
      expect(await runToEnd(done)).toBeNull();
      expect(db.recordStoppedWork).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts though a lock is in the way, and still stops when asked", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await startWorker();
      const controller = new AbortController();
      db.reconcilePendingJobs
        .mockReset()
        .mockRejectedValueOnce(canceled())
        .mockRejectedValueOnce(gone())
        .mockImplementationOnce(async () => controller.abort());
      expect(await runToEnd(runSessionWorker(controller.signal))).toBeNull();
      expect(db.reconcilePendingJobs).toHaveBeenCalledTimes(3);

      db.stopJobQueue.mockClear();
      db.reconcilePendingJobs.mockReturnValue(new Promise(() => {}));
      expect(await runToEnd(runSessionWorker(AbortSignal.timeout(50)))).toBeNull();
      expect(db.stopJobQueue).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes it off the page once a job of that work gets somewhere", async () => {
    await startWorker();
    db.nextRecapLinkStep.mockResolvedValue({ kind: "finished" });
    const job = { id: "job-1", data: { campaignId: "campaign-1" } };
    await handlers.get(JOB_QUEUES.linkCampaignRecaps)!([job]);
    expect(db.clearStoppedWork.mock.calls).toEqual([["campaign-1", "links"]]);

    db.nextRecapLinkStep.mockRejectedValue(new Error("no such column"));
    await expect(handlers.get(JOB_QUEUES.linkCampaignRecaps)!([job])).rejects.toThrow("column");
    expect(db.clearStoppedWork).toHaveBeenCalledOnce();
  });

  it("does so for a recap rewrite too", async () => {
    await startWorker();
    db.nextBackfillStep.mockResolvedValue({ kind: "finished" });
    const job = { id: "job-1", data: { campaignId: "campaign-1" } };
    await handlers.get(JOB_QUEUES.backfillCampaignRecaps)!([job]);
    expect(db.clearStoppedWork.mock.calls).toEqual([["campaign-1", "backfill"]]);

    db.nextBackfillStep.mockRejectedValue(new Error("no such column"));
    await expect(handlers.get(JOB_QUEUES.backfillCampaignRecaps)!([job])).rejects.toThrow("column");
    expect(db.clearStoppedWork).toHaveBeenCalledOnce();
  });

  it("gives nothing up whose last attempt only lapsed", async () => {
    await startWorker();
    db.putBackLapsedJob.mockResolvedValue(true);
    const data = { runId: "run-1", sessionId: "session-1", segmentId: "s-1", campaignId: "c" };
    const dead = Object.values(JOB_QUEUES).filter((queue) => queue.endsWith("-dead"));
    expect(dead).toHaveLength(7);
    for (const queue of dead) {
      await handlers.get(queue)!([{ id: `in-${queue}`, data }]);
      expect(db.putBackLapsedJob).toHaveBeenLastCalledWith(queue, `in-${queue}`);
    }
    db.putBackLapsedJob.mockResolvedValue(false);
    for (const giveUp of [
      db.failSegmentTranscription,
      db.exhaustProcessingRun,
      db.failSpeakerDetection,
      db.exhaustTrackSplit,
      db.recordStoppedWork,
    ]) {
      expect(giveUp).not.toHaveBeenCalled();
    }
  });

  it("ignores an empty batch on the dead-letter queues", async () => {
    await startWorker();

    await handlers.get(JOB_QUEUES.transcribeSegmentDead)!([]);
    await handlers.get(JOB_QUEUES.advanceProcessingRunDead)!([]);

    expect(db.failSegmentTranscription).not.toHaveBeenCalled();
    expect(db.exhaustProcessingRun).not.toHaveBeenCalled();
  });

  it("reports each clip in a batch on its own, so one outage does not fail the rest", async () => {
    await startWorker();
    db.claimSegmentForTranscription.mockImplementation(
      async (jobId: string, runId: string, sessionId: string, segmentId: string) =>
        jobId === "job-ok" ? null : { jobId, runId, sessionId, segmentId, campaignId: "c" },
    );
    tasks.transcriptionModel.mockRejectedValue(new Error("503 resolving the transcription model"));

    const results = await handlers.get(JOB_QUEUES.transcribeSegment)!([
      { id: "job-ok", data: segmentJob("job-ok") },
      { id: "job-down", data: segmentJob("job-down") },
      { id: "job-bad", data: segmentJob("job-other") },
    ]);

    expect(results).toEqual([
      { id: "job-ok", status: "completed" },
      { id: "job-down", status: "failed", output: expect.stringContaining("503") },
      { id: "job-bad", status: "failed", output: expect.stringContaining("job id mismatch") },
    ]);
  });

  it("advances the run named by a processing job", async () => {
    await startWorker();
    state.run = baseRun({ status: "titling", recap: "# Recap" });

    await handlers.get(JOB_QUEUES.advanceProcessingRun)!([
      { id: "job-1", data: { runId: "run-1" } },
    ]);

    expect(state.run.status).toBe("done");
  });
});

const canceled = () => {
  const cause = Object.assign(new Error("canceling statement"), { code: "57014" });
  return new Error("Failed query", { cause });
};
const gone = () => {
  const cause = Object.assign(new Error("write CONNECTION_CLOSED"), {
    code: "CONNECTION_CLOSED",
  });
  return new Error("Failed query", { cause });
};
// Runs work to its end on fake timers, and returns what it threw. Files are
// really read and written meanwhile, so it leaves them time.
async function runToEnd(work: Promise<unknown>): Promise<unknown> {
  const run = { ended: false };
  const outcome = work
    .then(
      () => null,
      (error: unknown) => error,
    )
    .finally(() => (run.ended = true));
  while (!run.ended) {
    await vi.advanceTimersByTimeAsync(500);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return outcome;
}

// The database is there again by the time each of these tries again; how long
// it may be away is in database-outage.test.ts.
describe("a database that goes away", () => {
  const artifacts = {
    generatedTranscriptArtifact: artifactRef("transcript"),
    generatedLedgerArtifact: artifactRef("session_ledger"),
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks no model twice for what it couldn't store", async () => {
    state.run = baseRun({ status: "summarizing", ...artifacts });
    db.storeRunLedger.mockRejectedValueOnce(gone());
    db.storeRunRecap.mockRejectedValueOnce(gone());
    db.storeRunTitle.mockRejectedValueOnce(gone());
    db.enqueueWorldUpdate.mockRejectedValueOnce(gone());

    expect(await runToEnd(processRun("job-1", { runId: "run-1" }))).toBeNull();

    expect(state.run.status).toBe("done");
    for (const task of [tasks.summarize, tasks.recap, tasks.generateTitle]) {
      expect(task).toHaveBeenCalledOnce();
    }
    expect(db.enqueueWorldUpdate).toHaveBeenCalledTimes(2);
  });

  it("goes on with the world when the run had ended before the connection broke", async () => {
    state.run = baseRun({ status: "titling", recap: "# Recap" });
    db.completeProcessingRun.mockImplementationOnce(async () => {
      advance("titling", { status: "done" });
      throw gone();
    });
    expect(await runToEnd(processRun("job-1", { runId: "run-1" }))).toBeNull();
    expect(db.enqueueWorldUpdate).toHaveBeenCalledExactlyOnceWith({ campaignId: "campaign-1" });
  });

  it("stores a clip's transcript once it is back", async () => {
    db.claimSegmentForTranscription.mockResolvedValue({
      jobId: "job-1",
      runId: "run-1",
      sessionId: "session-1",
      segmentId: "segment-1",
      campaignId: "campaign-1",
      audioObjectKey: "audio/segment-1.ogg",
    });
    tasks.transcriptionModel.mockResolvedValue({});
    tasks.transcribeSegment.mockResolvedValue(null);
    db.completeSegmentTranscription.mockRejectedValueOnce(gone());
    const job = { jobId: "job-1", runId: "run-1", sessionId: "session-1", segmentId: "segment-1" };
    expect(await runToEnd(transcribeOne("job-1", job))).toBeNull();
    expect(tasks.transcribeSegment).toHaveBeenCalledOnce();
    expect(db.completeSegmentTranscription).toHaveBeenCalledTimes(2);
  });

  it("applies a world update once it is back, or once a lock is gone", async () => {
    db.nextWorldStep.mockResolvedValue({
      kind: "next",
      sessionId: "session-1",
      ledgerArtifact: artifactRef("session_ledger"),
      recapSections: null,
      speakers: [],
    });
    tasks.updateWorld.mockResolvedValue({ update: { pages: [] }, cast: [] });
    db.recordWorldUpdate
      .mockRejectedValueOnce(gone())
      .mockRejectedValueOnce(canceled())
      .mockResolvedValue("recorded");
    expect(await runToEnd(updateCampaignWorldStep({ campaignId: "campaign-1" }))).toBeNull();
    expect(tasks.updateWorld).toHaveBeenCalledOnce();
    expect(db.recordWorldUpdate).toHaveBeenCalledTimes(3);
    expect(db.recordWorldUpdateFailure).not.toHaveBeenCalled();
  });

  // Each handler passes the error on as it is, and runJob takes the job back.
  it("counts nothing against the work, and fails and holds nothing", async () => {
    state.run = baseRun({ status: "summarizing", waitingFor: "recaps_busy", ...artifacts });
    storage.loadTranscriptArtifact.mockRejectedValue(gone());
    expect(await runToEnd(processRun("job-1", { runId: "run-1" }))).toMatchObject({
      message: "Failed query",
    });

    db.nextWorldStep.mockResolvedValue({
      kind: "next",
      sessionId: "session-1",
      ledgerArtifact: artifactRef("session_ledger"),
      recapSections: null,
      speakers: [],
    });
    storage.loadSessionLedgerArtifact.mockRejectedValue(gone());
    expect(await runToEnd(updateCampaignWorldStep({ campaignId: "c" }))).toMatchObject({
      message: "Failed query",
    });

    const job = { sessionId: "session-1", runId: "run-1" };
    speakers.detectSpeakers.mockRejectedValue(gone());
    expect(await runToEnd(detectSpeakersOne("job-1", job))).toMatchObject({
      message: "Failed query",
    });

    db.claimSegmentForTranscription.mockResolvedValue({ ...job, jobId: "job-1", runWaiting: true });
    tasks.transcriptionModel.mockRejectedValue(gone());
    const clip = { ...job, jobId: "job-1", segmentId: "segment-1" };
    expect(await runToEnd(transcribeOne("job-1", clip))).toMatchObject({ message: "Failed query" });

    tracks.splitTrack.mockRejectedValue(gone());
    expect(await runToEnd(splitTrackOne("job-1", clip))).toMatchObject({
      message: "Failed query",
    });

    for (const effect of [
      db.recordProcessingRunError,
      db.failProcessingRun,
      db.endStorageHold,
      db.waitProcessingRun,
      db.recordWorldUpdateFailure,
      db.enqueueWorldUpdate,
      db.interruptProcessingRunWait,
      db.failSpeakerDetection,
    ]) {
      expect(effect).not.toHaveBeenCalled();
    }
  });

  it("gives a clip whose job it cut off back to the queue, not to a retry", async () => {
    let handler!: (jobs: unknown[]) => Promise<unknown>;
    db.startJobQueue.mockResolvedValue({
      work: async (queue: string, _options: unknown, handle: typeof handler) => {
        if (queue === JOB_QUEUES.transcribeSegment) handler = handle;
      },
      offWork: async () => undefined,
    });
    const controller = new AbortController();
    controller.abort();
    await runToEnd(runSessionWorker(controller.signal));

    db.claimSegmentForTranscription.mockRejectedValue(gone());
    db.releaseActiveJobs.mockResolvedValue(1);
    const data = { jobId: "job-1", runId: "run-1", sessionId: "s", segmentId: "c" };
    await runToEnd(handler([{ id: "job-1", retryCount: 11, retryLimit: 11, data }]));
    expect(db.releaseActiveJobs).toHaveBeenCalledExactlyOnceWith([
      { name: "transcribe-segment", id: "job-1", retryCount: 11 },
    ]);
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe("speaker detection", () => {
  const job = { sessionId: "session-1", runId: "run-1" };
  const target = {
    providerId: "p1",
    baseUrl: "http://audio.test/v1",
    provider: "llama-swap",
    model: "nemotron-3-diar",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.waitSpeakerDetection.mockResolvedValue("began");
  });

  it("waits for a model without spending attempts", async () => {
    speakers.detectSpeakers.mockRejectedValue(
      new AiConfigurationError("diarization_no_model", "No model is set for Speaker detection."),
    );
    await detectSpeakersOne("job-1", job, undefined, 2);
    expect(db.waitSpeakerDetection).toHaveBeenCalledWith(
      job,
      { id: "job-1", retryCount: 2 },
      "diarization_no_model",
      "No model is set for Speaker detection.",
      MODEL_WAIT_SECONDS,
    );
    expect(db.failSpeakerDetection).not.toHaveBeenCalled();

    speakers.detectSpeakers.mockRejectedValue(
      new AiConfigurationError("diarization_unsupported", "No speakers in the answer", {
        provider: "llama-swap",
        model: "whisper",
      }),
    );
    await detectSpeakersOne("job-2", job);
    expect(db.waitSpeakerDetection).toHaveBeenLastCalledWith(
      job,
      { id: "job-2", retryCount: 0 },
      "diarization_unsupported",
      "No speakers in the answer",
      PROVIDER_WAIT_SECONDS,
    );
  });

  it("holds through an outage, then fails once held too long", async () => {
    db.getSpeakerDetectionTarget.mockResolvedValue({ waitingSince: new Date() });
    speakers.detectSpeakers.mockRejectedValue(
      new AiServiceUnavailableError("diarization_unreachable", "connection refused", target, {
        delaySeconds: 45,
        outageSince: new Date(),
      }),
    );
    await detectSpeakersOne("job-1", job);
    expect(db.waitSpeakerDetection).toHaveBeenCalledWith(
      job,
      { id: "job-1", retryCount: 0 },
      "diarization_unreachable",
      "connection refused",
      45,
    );

    const longAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    db.getSpeakerDetectionTarget.mockResolvedValue({ waitingSince: longAgo });
    speakers.detectSpeakers.mockRejectedValue(
      new AiServiceUnavailableError("diarization_unreachable", "connection refused", target, {
        delaySeconds: 600,
        outageSince: longAgo,
      }),
    );
    await detectSpeakersOne("job-2", job);
    expect(db.failSpeakerDetection).toHaveBeenCalledWith(
      "session-1",
      "run-1",
      expect.stringContaining("stopped waiting"),
    );
  });

  it("holds for a slow server twice in a row without spending attempts, then retries", async () => {
    const slow = () =>
      new AiServiceUnavailableError("diarization_busy", "slow to answer", target, {
        slow: true,
        delaySeconds: 60,
      });
    speakers.detectSpeakers.mockRejectedValue(slow());
    await detectSpeakersOne("job-1", job);
    await detectSpeakersOne("job-2", { ...job, slowHolds: 1 });
    expect(db.waitSpeakerDetection).toHaveBeenNthCalledWith(
      1,
      { ...job, slowHolds: 1 },
      { id: "job-1", retryCount: 0 },
      "diarization_busy",
      "slow to answer",
      60,
    );
    expect(db.waitSpeakerDetection).toHaveBeenNthCalledWith(
      2,
      { ...job, slowHolds: 2 },
      { id: "job-2", retryCount: 0 },
      "diarization_busy",
      "slow to answer",
      60,
    );
    expect(db.failSpeakerDetection).not.toHaveBeenCalled();

    // Each try can take hours, so a third slow answer spends an attempt.
    await expect(detectSpeakersOne("job-3", { ...job, slowHolds: 2 })).rejects.toThrow(
      "slow to answer (3 times in a row)",
    );
    expect(db.waitSpeakerDetection).toHaveBeenCalledTimes(2);
  });

  it("drops the slow count after an ordinary failure", async () => {
    speakers.detectSpeakers.mockRejectedValue(
      new AiServiceUnavailableError("diarization_busy", "slow to answer", target, {
        slow: true,
        delaySeconds: 60,
      }),
    );
    await detectSpeakersOne("job-1", { ...job, slowHolds: 1 }, undefined, 1);
    expect(db.waitSpeakerDetection).toHaveBeenCalledWith(
      { ...job, slowHolds: 1 },
      { id: "job-1", retryCount: 1 },
      "diarization_busy",
      "slow to answer",
      60,
    );
  });

  it("fails at once on what retrying can't fix, and retries the rest", async () => {
    speakers.detectSpeakers.mockRejectedValue(new UnrecoverableTaskError("ffmpeg failed"));
    await detectSpeakersOne("job-1", job);
    expect(db.failSpeakerDetection).toHaveBeenCalledWith("session-1", "run-1", "ffmpeg failed");

    speakers.detectSpeakers.mockRejectedValue(new Error("500 from the server"));
    await expect(detectSpeakersOne("job-2", job)).rejects.toThrow("500 from the server");
    expect(db.waitSpeakerDetection).not.toHaveBeenCalled();
    // A run that was held stops saying so while pg-boss retries it.
    expect(db.interruptProcessingRunWait).toHaveBeenCalledWith(
      "run-1",
      expect.stringContaining("500 from the server"),
    );
  });

  it("fails nothing for good when its job was stopped by a shutdown", async () => {
    const stop = new AbortController();
    stop.abort();
    db.failSpeakerDetection.mockClear();
    speakers.detectSpeakers.mockRejectedValue(new UnrecoverableTaskError("ffmpeg failed"));
    await expect(detectSpeakersOne("job-1", job, stop.signal)).rejects.toThrow("ffmpeg failed");
    expect(db.failSpeakerDetection).not.toHaveBeenCalled();
  });

  it("leaves the wait alone when the detection job was stopped", async () => {
    const stop = new AbortController();
    stop.abort();
    speakers.detectSpeakers.mockRejectedValue(new Error("This operation was aborted"));
    await expect(detectSpeakersOne("job-1", job, stop.signal)).rejects.toThrow("aborted");
    expect(db.interruptProcessingRunWait).not.toHaveBeenCalled();
  });
});

const broke = (suspect: "crashed" | "too slow") =>
  new FfmpegStepError(
    "decode",
    new FfmpegError(`ffmpeg failed (${suspect})`, false, null, suspect),
  );

describe("splitTrackOne", () => {
  const job = { sessionId: "manual-1", runId: "run-1", segmentId: "track-02" };

  beforeEach(() => {
    tracks.splitTrack.mockReset();
    db.failTrackSplit.mockReset();
    db.exhaustTrackSplit.mockReset();
  });

  it("makes a track ffmpeg can't decode a gap at once", async () => {
    tracks.splitTrack.mockRejectedValueOnce(
      new UnrecoverableTaskError("ffmpeg failed: bad header"),
    );
    await splitTrackOne("job-1", job);
    // ffmpeg's stderr goes to the log, never into the stored error.
    expect(db.failTrackSplit).toHaveBeenCalledWith(job, TRACK_SPLIT_UNREADABLE);
  });

  it("makes a track storage no longer has a gap at once", async () => {
    tracks.splitTrack.mockRejectedValueOnce(new TrackGoneError(new Error("NoSuchKey")));
    await splitTrackOne("job-1", job);
    expect(db.failTrackSplit).toHaveBeenCalledWith(
      job,
      "Libby no longer has this recording, so it is missing from the transcript.",
    );
  });

  it("never writes a track off when its job was stopped by a shutdown", async () => {
    const stop = new AbortController();
    stop.abort();
    tracks.splitTrack.mockRejectedValueOnce(
      new UnrecoverableTaskError("ffmpeg failed: Exiting normally, received signal 15."),
    );
    // Back to the queue, which releases it without spending an attempt.
    await expect(splitTrackOne("job-1", job, stop.signal)).rejects.toThrow("received signal");
    expect(db.failTrackSplit).not.toHaveBeenCalled();
  });

  it.each(["silencedetect", "cut"] as const)(
    "leaves a %s failure to pg-boss's retries",
    async (step) => {
      tracks.splitTrack.mockRejectedValueOnce(
        new FfmpegStepError(step, new UnrecoverableTaskError("ffmpeg failed: No space left")),
      );
      await expect(splitTrackOne("job-1", job)).rejects.toThrow(FfmpegStepError);
      expect(db.failTrackSplit).not.toHaveBeenCalled();
      expect(db.exhaustTrackSplit).not.toHaveBeenCalled();
    },
  );

  it("gives up only the track when the last attempt crashes ffmpeg as the others did", async () => {
    const broken = broke("crashed");
    tracks.splitTrack.mockRejectedValue(broken);
    for (const retry of [0, 1, 2]) {
      await expect(splitTrackOne("job-1", job, undefined, retry)).rejects.toBe(broken);
    }
    expect(db.failTrackSplit).not.toHaveBeenCalled();
    await splitTrackOne("job-1", job, undefined, 3);
    expect(db.failTrackSplit).toHaveBeenCalledExactlyOnceWith(job, TRACK_BREAKS_FFMPEG);
    expect(db.requeueTrackOverTime).not.toHaveBeenCalled();
    tracks.splitTrack.mockReset();
  });

  it("gives a track up when its last attempt runs into the time limit", async () => {
    tracks.splitTrack.mockRejectedValueOnce(broke("too slow"));
    await splitTrackOne("job-1", job, undefined, 3);
    expect(db.failTrackSplit).toHaveBeenCalledExactlyOnceWith(job, TRACK_BREAKS_FFMPEG);
    expect(db.requeueTrackOverTime).not.toHaveBeenCalled();
  });

  it("gives a track up at its second run into the time limit, whatever came between", async () => {
    db.requeueTrackOverTime.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    tracks.splitTrack.mockRejectedValueOnce(broke("crashed"));
    await expect(splitTrackOne("job-1", job)).rejects.toThrow("crashed");
    // Its job ends here: the one that was queued behind the others goes on.
    tracks.splitTrack.mockRejectedValueOnce(broke("too slow"));
    await splitTrackOne("job-1", job, undefined, 1);
    expect(db.requeueTrackOverTime).toHaveBeenCalledExactlyOnceWith(job, {
      id: "job-1",
      retryCount: 1,
    });
    // It spent an attempt, so a run held for the storage stops saying so.
    expect(db.endStorageHold).toHaveBeenLastCalledWith(job.runId);

    tracks.splitTrack.mockRejectedValueOnce(broke("crashed"));
    await expect(splitTrackOne("job-2", job)).rejects.toThrow("crashed");
    // A worker that was stopped says nothing about the file.
    const stop = new AbortController();
    stop.abort();
    tracks.splitTrack.mockRejectedValueOnce(broke("too slow"));
    await expect(splitTrackOne("job-2", job, stop.signal, 1)).rejects.toThrow("too slow");
    expect(db.requeueTrackOverTime).toHaveBeenCalledOnce();
    expect(db.failTrackSplit).not.toHaveBeenCalled();

    tracks.splitTrack.mockRejectedValueOnce(broke("too slow"));
    await splitTrackOne("job-2", job, undefined, 1);
    expect(db.failTrackSplit).toHaveBeenCalledExactlyOnceWith(job, TRACK_BREAKS_FFMPEG);
  });

  it.each([
    ["the machine stopped ffmpeg", "decode", null],
    ["ffmpeg crashed on Libby's own copy", "cut", "crashed"],
  ] as const)("never gives a track up when %s, also at the end", async (_what, step, suspect) => {
    const failure = new FfmpegStepError(
      step,
      new FfmpegError("ffmpeg failed", false, null, suspect),
    );
    tracks.splitTrack.mockRejectedValueOnce(failure);
    await expect(splitTrackOne("job-1", job, undefined, 3)).rejects.toBe(failure);
    expect(db.failTrackSplit).not.toHaveBeenCalled();
  });

  it("leaves other failures to pg-boss's retries", async () => {
    tracks.splitTrack.mockRejectedValueOnce(new Error("storage down"));
    await expect(splitTrackOne("job-1", job)).rejects.toThrow("storage down");
    expect(db.failTrackSplit).not.toHaveBeenCalled();
  });

  it("fails the run in Libby's words once the retries are used up", async () => {
    db.exhaustTrackSplit.mockResolvedValueOnce(true);
    await exhaustTrackSplitJob(job);
    expect(db.exhaustTrackSplit).toHaveBeenCalledWith(job);
    expect(TRACK_SPLIT_EXHAUSTED).toMatch(/^Libby couldn't/);
    expect(TRACK_SPLIT_EXHAUSTED).not.toMatch(/ffmpeg/);
  });
});

// Every step that calls a model asks billing first, and parks when told no.
describe("work waiting for billing", () => {
  const clip = { jobId: "job-1", sessionId: "session-1", runId: "run-1", segmentId: "segment-1" };

  beforeEach(() => {
    db.claimSegmentForTranscription.mockResolvedValue({
      ...clip,
      campaignId: "campaign-1",
      audioObjectKey: "audio/a.ogg",
      timestamp: "2026-12-18T00:00:00.000Z",
      userId: "user-1",
      runWaiting: false,
    });
  });

  it("parks a clip untranscribed, without failing it", async () => {
    db.claimInference.mockResolvedValue(false);
    await transcribeOne("job-1", clip);
    expect(db.parkSegment).toHaveBeenCalledExactlyOnceWith(
      "job-1",
      "run-1",
      "session-1",
      "segment-1",
    );
    expect(tasks.transcribeSegment).not.toHaveBeenCalled();
    expect(db.failSegmentTranscription).not.toHaveBeenCalled();
  });

  it("parks speaker detection", async () => {
    db.claimInference.mockResolvedValue(false);
    await detectSpeakersOne("job-1", {
      jobId: "job-1",
      sessionId: "session-1",
      runId: "run-1",
    } as never);
    expect(db.parkRun).toHaveBeenCalledExactlyOnceWith("run-1", "detecting");
    expect(speakers.detectSpeakers).not.toHaveBeenCalled();
  });

  it("parks a campaign's world chain, recap links and recap backfill", async () => {
    db.claimInference.mockResolvedValue(false);
    const next = { kind: "next", sessionId: "session-1" };
    db.nextWorldStep.mockResolvedValue(next);
    db.nextRecapLinkStep.mockResolvedValue(next);
    db.nextBackfillStep.mockResolvedValue(next);
    const payload = { campaignId: "campaign-1" };
    // Going on would fail: none of these steps has anything to work with.
    await updateCampaignWorldStep(payload);
    await linkCampaignRecapsStep(payload);
    await backfillCampaignStep(payload);
    expect(db.parkCampaignWork.mock.calls).toEqual([
      ["campaign-1", "world", "session-1"],
      ["campaign-1", "links", "session-1"],
      ["campaign-1", "backfill", "session-1"],
    ]);
    expect(db.claimInference.mock.calls.map(([, options]) => options)).toEqual([
      { work: "world" },
      { work: "links" },
      {},
    ]);
    expect(db.startInferenceRegeneration).not.toHaveBeenCalled();
    // The recaps already in the world are linked while the rest waits.
    expect(db.enqueueRecapLinks.mock.calls).toEqual([[payload], [payload]]);
  });

  it("parks at the session the world or the recap links name", async () => {
    const billing = { kind: "billing", sessionId: "session-1" };
    db.nextWorldStep.mockResolvedValue(billing);
    db.nextRecapLinkStep.mockResolvedValue(billing);
    const payload = { campaignId: "campaign-1" };
    await updateCampaignWorldStep(payload);
    await linkCampaignRecapsStep(payload);
    expect(db.parkCampaignWork.mock.calls).toEqual([
      ["campaign-1", "world", "session-1"],
      ["campaign-1", "links", "session-1"],
    ]);
    expect(db.enqueueRecapLinks).toHaveBeenCalledExactlyOnceWith(payload);
    expect(db.claimInference).not.toHaveBeenCalled();
  });

  it("puts the transcript together again, before asking billing, when names changed", async () => {
    db.useNewNames.mockResolvedValue(true);
    const named = "the new names";
    db.getProcessingRun
      .mockResolvedValueOnce(baseRun({ status: "summarizing", namesChanged: true }))
      .mockResolvedValueOnce(baseRun({ status: "aggregating", naming: named }))
      .mockResolvedValue(baseRun({ status: "summarizing" }));
    db.claimInference.mockResolvedValue(false);
    await processRun("job-1", { runId: "run-1" });
    expect(db.useNewNames).toHaveBeenCalledExactlyOnceWith("run-1");
    expect(db.storeAggregatedTranscript).toHaveBeenCalledExactlyOnceWith(
      "run-1",
      expect.anything(),
      named,
    );
    expect(db.parkRun).toHaveBeenCalledExactlyOnceWith("run-1", "summarizing");
  });

  it("stops between steps when billing lapses, and goes on from there", async () => {
    db.claimInference.mockResolvedValueOnce(true).mockResolvedValue(false);
    await processRun("job-1", { runId: "run-1" });
    expect(tasks.summarize).toHaveBeenCalledOnce();
    expect(tasks.recap).not.toHaveBeenCalled();
    expect(db.parkRun).toHaveBeenCalledExactlyOnceWith("run-1", "recapping");
    expect(db.failProcessingRun).not.toHaveBeenCalled();

    db.claimInference.mockResolvedValue(true);
    await processRun("job-2", { runId: "run-1" });
    expect(tasks.summarize).toHaveBeenCalledOnce();
    expect(state.run?.status).toBe("done");
  });

  it("parks when the check errors, spending no attempt", async () => {
    db.claimInference.mockRejectedValue(new Error("db down"));
    await expect(transcribeOne("job-1", clip)).resolves.toBeUndefined();
    await expect(processRun("job-1", { runId: "run-1" })).resolves.toBeUndefined();
    expect(db.parkSegment).toHaveBeenCalledOnce();
    expect(db.parkRun).toHaveBeenCalledExactlyOnceWith("run-1", "summarizing");
    expect(tasks.summarize).not.toHaveBeenCalled();
  });

  it("parks when the check never answers", async () => {
    vi.useFakeTimers();
    db.claimInference.mockReturnValue(new Promise(() => {}));
    const parked = transcribeOne("job-1", clip);
    await vi.advanceTimersByTimeAsync(10_000);
    await parked;
    vi.useRealTimers();
    expect(db.parkSegment).toHaveBeenCalledOnce();
  });

  it("sweeps without throwing, one sweep at a time", async () => {
    let finish!: (released: number) => void;
    db.releaseBillingWaits.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const first = sweepBillingWaits();
    await sweepBillingWaits();
    expect(db.releaseBillingWaits).toHaveBeenCalledOnce();
    finish(1);
    await first;
    db.releaseBillingWaits.mockRejectedValueOnce(new Error("db down"));
    await expect(sweepBillingWaits()).resolves.toBeUndefined();
    await sweepBillingWaits();
    expect(db.releaseBillingWaits).toHaveBeenCalledTimes(3);
  });
});

describe("sweepUploads", () => {
  it("runs every minute until the worker stops", async () => {
    db.startJobQueue.mockResolvedValue({
      work: vi.fn(async () => "id"),
      notifyWorker: vi.fn(),
      offWork: vi.fn(async () => {}),
    });
    db.reconcilePendingJobs.mockResolvedValue(undefined);
    db.stopJobQueue.mockResolvedValue(undefined);
    storage.sweepStoredUploads.mockClear();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const controller = new AbortController();
    try {
      const worker = runSessionWorker(controller.signal);
      const swept = async (times: number) => {
        for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
        expect(storage.sweepStoredUploads).toHaveBeenCalledTimes(times);
      };
      await swept(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await swept(2);
      await vi.advanceTimersByTimeAsync(60_000);
      await swept(3);
      controller.abort();
      await worker;
      await vi.advanceTimersByTimeAsync(120_000);
      await swept(3);
    } finally {
      controller.abort();
      vi.useRealTimers();
    }
  });

  it("runs one sweep at a time, and goes on after one that failed", async () => {
    let finish!: () => void;
    const sweep = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const first = sweepUploads(sweep);
    await vi.waitFor(() => expect(sweep).toHaveBeenCalledOnce());
    await sweepUploads(sweep);
    expect(sweep).toHaveBeenCalledOnce();
    finish();
    await first;

    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    sweep.mockRejectedValueOnce(new Error("access denied"));
    await expect(sweepUploads(sweep)).resolves.toBeUndefined();
    expect(logged).toHaveBeenCalledOnce();
    sweep.mockResolvedValueOnce(undefined);
    await sweepUploads(sweep);
    expect(sweep).toHaveBeenCalledTimes(3);
    logged.mockRestore();
  });
});
