import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AiConfigurationError,
  AiServiceUnavailableError,
  TranscriptionServerError,
  UnrecoverableTaskError,
} from "./errors.ts";

const db = vi.hoisted(() => ({
  JOB_QUEUES: {},
  // Not a mock, so resetting the mocks leaves billing active.
  claimInference: async () => true,
  getProcessingRun: vi.fn(),
  failProcessingRun: vi.fn(),
  failRunWithoutSpeech: vi.fn(),
  getPublishedLinesToKeep: vi.fn(async () => null),
  getTranscriptSegments: vi.fn(),
  getTranscriptGaps: vi.fn(),
  hasTranscribedLines: vi.fn(async () => false),
  storeAggregatedTranscript: vi.fn(),
  completeProcessingRun: vi.fn(),
  recordProcessingRunError: vi.fn(),
  waitProcessingRun: vi.fn(),
  storeRunLedger: vi.fn(),
  clearProcessingRunWait: vi.fn(),
  interruptProcessingRunWait: vi.fn(),
  claimSegmentForTranscription: vi.fn(),
  completeSegmentTranscription: vi.fn(),
  failSegmentTranscription: vi.fn(),
  waitSegmentTranscription: vi.fn(),
  nextWorldStep: vi.fn(),
  recordWorldUpdate: vi.fn(),
  recordWorldUpdateFailure: vi.fn(),
  waitWorldUpdate: vi.fn(),
  enqueueWorldUpdate: vi.fn(),
  markNotificationComplete: vi.fn(),
  markNotificationFailed: vi.fn(),
  enqueueRecapLinkNotice: vi.fn(),
  nextRecapLinkStep: vi.fn(),
  recordRecapLinks: vi.fn(),
  recordRecapLinkFailure: vi.fn(),
  enqueueRecapLinks: vi.fn(),
  getAiOutage: vi.fn(),
  getAiBusy: vi.fn(async () => null),
  isAiBusyWait: (reason: string) => reason.endsWith("_busy"),
  aiHeldJob: (reason: string) => reason.slice(0, reason.indexOf("_")),
  beginAiOutage: vi.fn(),
  claimAiOutageProbe: vi.fn(),
  endAiOutage: vi.fn(),
  listTranscriptsWithoutGaps: vi.fn(),
  noteTranscriptGaps: vi.fn(),
}));
const files = vi.hoisted(() => ({
  loadTranscriptArtifact: vi.fn(
    async (..._args: unknown[]): Promise<unknown> => ({
      version: 1,
      segments: [{ segmentId: "clip-1" }],
    }),
  ),
}));
const notify = vi.hoisted(() => ({
  postSessionLink: vi.fn(),
  sessionLinkPosted: vi.fn(),
}));
const tasks = vi.hoisted(() => ({
  summarize: vi.fn(),
  transcriptionModel: vi.fn(),
  transcribeSegment: vi.fn(),
  updateWorld: vi.fn(),
  linkRecap: vi.fn(),
}));

vi.mock("@rainbot/db", async () => ({
  ...(await import("./testing/storage-mocks.ts")).storageDbMock,
  ...db,
}));
vi.mock("@rainbot/storage", async () => ({
  ...(await import("./testing/storage-mocks.ts")).storageMock,
  ArtifactIntegrityError: class ArtifactIntegrityError extends Error {},
  artifactContentHash: () => "hash",
  artifactObjectKey: () => "key",
  getArtifactStorage: () => ({ uploadArtifact: async () => ({}) }),
  getAudioStorage: () => ({ downloadFile: async () => {} }),
  ...files,
  loadSessionLedgerArtifact: async () => ({}),
}));
vi.mock("./tasks.ts", () => tasks);
vi.mock("./notify.ts", () => notify);

const {
  MODEL_WAIT_SECONDS,
  PROVIDER_WAIT_SECONDS,
  linkCampaignRecapsStep,
  noteOldTranscriptGaps,
  processRun,
  transcribeOne,
  WORLD_UPDATE_ATTEMPTS,
  sweepOrphans,
  updateCampaignWorldStep,
  worldUpdateRetrySeconds,
} = await import("./session-worker.ts");
const { StorageUnavailableError } = await import("./storage-outage.ts");
const { OUTAGE_MAX_HOLD_SECONDS, SLOW_HOLD_LIMIT, TRANSCRIPTION_SLOW_HOLD_LIMIT } =
  await import("./outage.ts");

const DAY = 24 * 60 * 60 * 1000;
const OUTAGE_TARGET = {
  providerId: "provider-1",
  baseUrl: "http://gpu.local/v1",
  provider: "Home GPU",
  model: "gemma3",
};
// A request that just found the provider unreachable.
function refused(
  reason: "transcription_unreachable" | "recaps_unreachable" = "recaps_unreachable",
) {
  return new AiServiceUnavailableError(reason, "connect ECONNREFUSED", OUTAGE_TARGET);
}
// Work held behind an outage that began at `outageSince`.
function heldBehind(outageSince: Date) {
  return new AiServiceUnavailableError(
    "recaps_unreachable",
    "connect ECONNREFUSED",
    OUTAGE_TARGET,
    {
      delaySeconds: 600,
      outageSince,
    },
  );
}

// A request the provider took longer than the timeout to answer.
function slow(reason: "transcription_busy" | "recaps_busy" = "recaps_busy") {
  return new AiServiceUnavailableError(
    reason,
    "Home GPU/gemma3 was slow to answer",
    OUTAGE_TARGET,
    {
      slow: true,
      delaySeconds: 60,
    },
  );
}

const NO_MODEL = "No model is set for Recaps and world. An admin can pick one.";
const NOT_IMPLEMENTED =
  "Transcription server returned 501 Not Implemented for model Home GPU/gemma3";

let warnings: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetAllMocks();
  warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  db.failProcessingRun.mockResolvedValue(undefined);
  db.recordProcessingRunError.mockResolvedValue(undefined);
  db.waitProcessingRun.mockResolvedValue(undefined);
  db.clearProcessingRunWait.mockResolvedValue(undefined);
  db.interruptProcessingRunWait.mockResolvedValue(undefined);
  db.waitSegmentTranscription.mockResolvedValue("began");
  db.waitWorldUpdate.mockResolvedValue({ began: true, since: new Date() });
  db.beginAiOutage.mockImplementation(async (input: { startedAt: Date; nextProbeAt: Date }) => ({
    began: true,
    outage: { ...input, probes: 0, probeStartedAt: null },
  }));
  db.getProcessingRun.mockResolvedValue({
    id: "run-1",
    sessionId: "session-1",
    campaignId: "campaign-1",
    kind: "recording",
    status: "summarizing",
    generatedTranscriptArtifact: { id: "transcript-1" },
    notificationStatus: null,
    waitingFor: null,
    waitingSince: null,
  });
});

describe("processRun", () => {
  it("waits for a model instead of spending the job's retries", async () => {
    tasks.summarize.mockRejectedValue(new AiConfigurationError("recaps_no_model", NO_MODEL));

    await expect(processRun("job-1", { runId: "run-1" }, 2)).resolves.toBeUndefined();

    expect(db.waitProcessingRun).toHaveBeenCalledWith(
      "run-1",
      { id: "job-1", retryCount: 2 },
      "recaps_no_model",
      NO_MODEL,
      MODEL_WAIT_SECONDS,
    );
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    expect(warnings).toHaveBeenCalledWith(expect.stringContaining("session session-1 run run-1"));
  });

  it("logs a wait once, not on every check", async () => {
    db.getProcessingRun.mockResolvedValue({
      ...(await db.getProcessingRun()),
      waitingFor: "recaps_no_model",
    });
    tasks.summarize.mockRejectedValue(new AiConfigurationError("recaps_no_model", NO_MODEL));

    await processRun("job-2", { runId: "run-1" });

    expect(db.waitProcessingRun).toHaveBeenCalled();
    expect(warnings).not.toHaveBeenCalled();
  });

  it("stops waiting once the stage goes through", async () => {
    const run = await db.getProcessingRun();
    db.getProcessingRun
      .mockResolvedValueOnce({ ...run, waitingFor: "recaps_no_model" })
      .mockResolvedValueOnce(null);
    tasks.summarize.mockResolvedValue({});

    await processRun("job-3", { runId: "run-1" });

    expect(db.storeRunLedger).toHaveBeenCalled();
    expect(db.clearProcessingRunWait).toHaveBeenCalledWith("run-1");
  });

  it("retries an outage through pg-boss", async () => {
    tasks.summarize.mockRejectedValue(new Error("503 Service Unavailable"));

    await expect(processRun("job-1", { runId: "run-1" })).rejects.toThrow("503");

    expect(db.recordProcessingRunError).toHaveBeenCalledWith(
      "run-1",
      expect.stringContaining("503"),
    );
    expect(db.waitProcessingRun).not.toHaveBeenCalled();
    expect(db.failProcessingRun).not.toHaveBeenCalled();
  });

  it("records what the database said, without the values it names", async () => {
    tasks.summarize.mockRejectedValue(
      Object.assign(new Error("permission denied for table sessions"), {
        code: "42501",
        severity: "ERROR",
        detail: "a secret",
      }),
    );

    await expect(processRun("job-1", { runId: "run-1" })).rejects.toThrow();

    expect(db.recordProcessingRunError).toHaveBeenCalledWith(
      "run-1",
      "Database error: permission denied for table sessions (42501)",
    );
  });

  it("holds the run while its provider is down, without spending retries", async () => {
    tasks.summarize.mockRejectedValue(refused());

    await expect(processRun("job-1", { runId: "run-1" }, 2)).resolves.toBeUndefined();

    expect(db.waitProcessingRun).toHaveBeenCalledWith(
      "run-1",
      { id: "job-1", retryCount: 2 },
      "recaps_unreachable",
      "connect ECONNREFUSED",
      30,
      undefined,
    );
    expect(db.recordProcessingRunError).not.toHaveBeenCalled();
    // The outage is logged once, by whoever records it, not per run.
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(String(warnings.mock.calls[0]![0])).toContain('can\'t reach recaps provider "Home GPU"');
  });

  it("fails a run held through a whole week-long outage", async () => {
    const weekAgo = new Date(Date.now() - OUTAGE_MAX_HOLD_SECONDS * 1000 - 1000);
    db.getProcessingRun.mockResolvedValue({
      ...(await db.getProcessingRun()),
      waitingFor: "recaps_unreachable",
      waitingSince: weekAgo,
    });
    tasks.summarize.mockRejectedValue(heldBehind(weekAgo));

    await processRun("job-1", { runId: "run-1" });

    expect(db.failProcessingRun).toHaveBeenCalledWith(
      "run-1",
      expect.stringContaining('Libby couldn\'t reach provider "Home GPU" for 7d'),
    );
    expect(db.waitProcessingRun).not.toHaveBeenCalled();
  });

  it("keeps holding a run that joined a long outage recently", async () => {
    db.getProcessingRun.mockResolvedValue({
      ...(await db.getProcessingRun()),
      waitingFor: "recaps_unreachable",
      waitingSince: new Date(Date.now() - DAY),
    });
    tasks.summarize.mockRejectedValue(heldBehind(new Date(Date.now() - 30 * DAY)));

    await processRun("job-1", { runId: "run-1" });

    expect(db.waitProcessingRun).toHaveBeenCalledWith(
      "run-1",
      { id: "job-1", retryCount: 0 },
      "recaps_unreachable",
      "connect ECONNREFUSED",
      600,
      undefined,
    );
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    expect(db.beginAiOutage).not.toHaveBeenCalled();
  });

  it("holds the run for a slow provider, spending no retry and recording no outage", async () => {
    tasks.summarize.mockRejectedValue(slow());

    await expect(processRun("job-1", { runId: "run-1" })).resolves.toBeUndefined();

    expect(db.waitProcessingRun).toHaveBeenCalledWith(
      "run-1",
      { id: "job-1", retryCount: 0 },
      "recaps_busy",
      "Home GPU/gemma3 was slow to answer",
      60,
      1,
    );
    expect(db.recordProcessingRunError).not.toHaveBeenCalled();
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    expect(db.beginAiOutage).not.toHaveBeenCalled();
  });

  it("counts the slow holds in a row in the run's next job", async () => {
    tasks.summarize.mockRejectedValue(slow());

    await processRun("job-1", { runId: "run-1", slowHolds: 2 });

    expect(db.waitProcessingRun).toHaveBeenCalledWith(
      "run-1",
      { id: "job-1", retryCount: 0 },
      "recaps_busy",
      "Home GPU/gemma3 was slow to answer",
      60,
      3,
    );
  });

  it("spends an attempt once the run has been held for a slow provider too often", async () => {
    tasks.summarize.mockRejectedValue(slow());

    await expect(
      processRun("job-1", { runId: "run-1", slowHolds: SLOW_HOLD_LIMIT }),
    ).rejects.toThrow(`slow to answer (${SLOW_HOLD_LIMIT + 1} times in a row)`);

    expect(db.waitProcessingRun).not.toHaveBeenCalled();
    expect(db.recordProcessingRunError).toHaveBeenCalledWith(
      "run-1",
      expect.stringContaining("slow to answer"),
    );
    expect(db.failProcessingRun).not.toHaveBeenCalled();
  });

  it("drops the slow count after an ordinary failure: pg-boss's retry starts again from zero", async () => {
    // The job carried two slow holds, then its first delivery failed with a
    // 500; this is pg-boss's retry of the same payload.
    tasks.summarize.mockRejectedValue(slow());

    await processRun("job-1", { runId: "run-1", slowHolds: 2 }, 1);

    expect(db.waitProcessingRun).toHaveBeenCalledWith(
      "run-1",
      { id: "job-1", retryCount: 1 },
      "recaps_busy",
      "Home GPU/gemma3 was slow to answer",
      60,
      1,
    );
  });

  it("keeps spending attempts on retries once the slow holds are used up", async () => {
    tasks.summarize.mockRejectedValue(slow());

    await expect(
      processRun("job-1", { runId: "run-1", slowHolds: SLOW_HOLD_LIMIT }, 3),
    ).rejects.toThrow("times in a row");

    expect(db.waitProcessingRun).not.toHaveBeenCalled();
  });

  it("a run waiting a week for its settings is not failed by its first slow answer", async () => {
    db.getProcessingRun.mockResolvedValue({
      ...(await db.getProcessingRun()),
      waitingFor: "recaps_no_model",
      waitingSince: new Date(Date.now() - 8 * DAY),
    });
    tasks.summarize.mockRejectedValue(slow());

    await processRun("job-1", { runId: "run-1" });

    expect(db.failProcessingRun).not.toHaveBeenCalled();
    expect(db.waitProcessingRun).toHaveBeenCalled();
  });

  it("fails the run at once on an unrecoverable error", async () => {
    tasks.summarize.mockRejectedValue(new UnrecoverableTaskError("truncated"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(processRun("job-1", { runId: "run-1" })).resolves.toBeUndefined();

    expect(errors).toHaveBeenCalledWith(
      expect.stringMatching(/^\[worker\] session .* run run-1 failed at a step:$/),
      expect.stringContaining("truncated"),
    );

    expect(db.failProcessingRun).toHaveBeenCalledWith(
      "run-1",
      expect.stringContaining("truncated"),
    );
    expect(db.waitProcessingRun).not.toHaveBeenCalled();
  });
});

describe("a transcript without speech", () => {
  beforeEach(async () => {
    const run = await db.getProcessingRun();
    const after = (status: string) => async () => {
      db.getProcessingRun.mockResolvedValue({
        ...run,
        status,
        notificationStatus: "pending",
        notificationChannelId: "notify-1",
      });
      return true;
    };
    db.getProcessingRun.mockResolvedValue({ ...run, status: "aggregating" });
    db.completeProcessingRun.mockImplementation(after("done"));
    db.failRunWithoutSpeech.mockImplementation(after("failed"));
    db.getTranscriptSegments.mockResolvedValue([]);
    db.storeAggregatedTranscript.mockResolvedValue(true);
  });

  it("finishes the session when it is whole", async () => {
    db.getTranscriptGaps.mockResolvedValue([]);
    await processRun("job-1", { runId: "run-1" });
    expect(db.completeProcessingRun).toHaveBeenCalledWith("run-1");
    expect(db.failRunWithoutSpeech).not.toHaveBeenCalled();
  });

  it("finishes the session when everyone who spoke was left out, clips missing or not", async () => {
    db.getTranscriptGaps.mockResolvedValue([{ segmentId: "gone", reason: "transcription_failed" }]);
    db.hasTranscribedLines.mockResolvedValueOnce(true);
    await processRun("job-1", { runId: "run-1" });
    expect(db.completeProcessingRun).toHaveBeenCalledWith("run-1");
    expect(db.failRunWithoutSpeech).not.toHaveBeenCalled();
  });

  it("is no proof that nobody spoke while clips are missing", async () => {
    db.getTranscriptGaps.mockResolvedValue([{ segmentId: "late", reason: "audio_missing" }]);
    await processRun("job-1", { runId: "run-1" });
    expect(db.failRunWithoutSpeech).toHaveBeenCalledWith("run-1");
    expect(db.completeProcessingRun).not.toHaveBeenCalled();
    // Left to the job queued for it, which waits for the bot to say it first.
    expect(notify.postSessionLink).not.toHaveBeenCalled();
  });
});

describe("the recap link notification", () => {
  const doneRun = {
    id: "run-1",
    sessionId: "session-1",
    campaignId: "campaign-1",
    kind: "recording",
    status: "done",
    recap: "They found the vault.",
    notificationChannelId: "channel-1",
    notificationStatus: "pending",
    waitingFor: null,
  };
  const notice = { runId: "run-1", notice: "ready" as const };
  const notification = { channelId: "channel-1", campaignId: "campaign-1", sessionId: "session-1" };

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.getProcessingRun.mockResolvedValue(doneRun);
    notify.sessionLinkPosted.mockResolvedValue(false);
    notify.postSessionLink.mockResolvedValue(undefined);
  });

  it("hands the link to its own job, with retries of its own", async () => {
    await processRun("job-1", { runId: "run-1" });

    expect(db.enqueueRecapLinkNotice).toHaveBeenCalledWith("run-1");
    expect(notify.postSessionLink).not.toHaveBeenCalled();
  });

  it("posts the link once and marks it sent", async () => {
    await processRun("job-1", notice);

    expect(notify.postSessionLink).toHaveBeenCalledWith(notification, "ready");
    expect(db.markNotificationComplete).toHaveBeenCalledWith("run-1");
    expect(db.markNotificationFailed).not.toHaveBeenCalled();
  });

  it("leaves a link Discord could not take for pg-boss to retry", async () => {
    notify.postSessionLink.mockRejectedValue(new Error("Discord rejected (503)"));

    await expect(processRun("job-1", notice)).rejects.toThrow("503");

    expect(db.markNotificationFailed).not.toHaveBeenCalled();
    expect(db.markNotificationComplete).not.toHaveBeenCalled();
  });

  it("does not post again when an earlier attempt's link is already in the channel", async () => {
    notify.sessionLinkPosted.mockResolvedValue(true);

    await processRun("job-2", notice);

    expect(notify.sessionLinkPosted).toHaveBeenCalledWith(notification, "ready");
    expect(notify.postSessionLink).not.toHaveBeenCalled();
    expect(db.markNotificationComplete).toHaveBeenCalledWith("run-1");
  });

  it("retries when it cannot tell whether the link was posted", async () => {
    notify.sessionLinkPosted.mockRejectedValue(new Error("Discord refused (429)"));

    await expect(processRun("job-1", notice)).rejects.toThrow("429");

    expect(notify.postSessionLink).not.toHaveBeenCalled();
    expect(db.markNotificationFailed).not.toHaveBeenCalled();
  });

  it("gives up at once when Discord refuses the message itself", async () => {
    notify.postSessionLink.mockRejectedValue(new UnrecoverableTaskError("Missing Access (403)"));

    await expect(processRun("job-1", notice)).resolves.toBeUndefined();

    expect(db.markNotificationFailed).toHaveBeenCalledWith(
      "run-1",
      expect.stringContaining("Missing Access"),
    );
  });

  it("does nothing once the link was sent", async () => {
    db.getProcessingRun.mockResolvedValue({ ...doneRun, notificationStatus: "completed" });

    await processRun("job-1", notice);

    expect(notify.sessionLinkPosted).not.toHaveBeenCalled();
    expect(notify.postSessionLink).not.toHaveBeenCalled();
  });
});

// The retry lines transcribeOne logged, leaving out holds' own warnings.
function retryLines(): string[] {
  return warnings.mock.calls
    .map((call: unknown[]) => String(call[0]))
    .filter((line: string) => line.includes("transcription attempt"));
}

describe("transcribeOne", () => {
  const job = { jobId: "job-1", sessionId: "session-1", runId: "run-1", segmentId: "segment-1" };
  const claimed = {
    ...job,
    campaignId: "campaign-1",
    audioObjectKey: "audio/segment-1.ogg",
    timestamp: "2026-12-18T00:00:00.000Z",
    userId: "user-1",
    runWaiting: false,
  };
  const target = { provider: { name: "Home GPU" }, model: "gemma3" };

  beforeEach(() => {
    db.claimSegmentForTranscription.mockResolvedValue(claimed);
    tasks.transcriptionModel.mockResolvedValue(target);
  });

  it("holds the clip when the model cannot transcribe audio, and says so", async () => {
    tasks.transcribeSegment.mockRejectedValue(
      new AiConfigurationError("transcription_unsupported", NOT_IMPLEMENTED, {
        provider: "Home GPU",
        model: "gemma3",
      }),
    );

    await expect(transcribeOne("job-1", job)).resolves.toBeUndefined();

    expect(db.waitSegmentTranscription).toHaveBeenCalledWith(
      "job-1",
      "run-1",
      "session-1",
      "segment-1",
      "transcription_unsupported",
      NOT_IMPLEMENTED,
      PROVIDER_WAIT_SECONDS,
    );
    expect(db.failSegmentTranscription).not.toHaveBeenCalled();
    expect(warnings).toHaveBeenCalledTimes(1);
    const line = String(warnings.mock.calls[0]![0]);
    for (const part of ["session-1", "segment-1", "Home GPU", "gemma3", "501"]) {
      expect(line).toContain(part);
    }
  });

  it("holds the clip without downloading it when no model is set", async () => {
    tasks.transcriptionModel.mockRejectedValue(
      new AiConfigurationError("transcription_no_model", "No model is set for Transcription."),
    );

    await transcribeOne("job-1", job);

    expect(tasks.transcribeSegment).not.toHaveBeenCalled();
    expect(db.waitSegmentTranscription).toHaveBeenCalledWith(
      "job-1",
      "run-1",
      "session-1",
      "segment-1",
      "transcription_no_model",
      "No model is set for Transcription.",
      MODEL_WAIT_SECONDS,
    );
    expect(String(warnings.mock.calls[0]![0])).toContain("no provider or model set");
  });

  it("stays quiet on later checks of a run that is already waiting", async () => {
    db.waitSegmentTranscription.mockResolvedValue("continued");
    tasks.transcriptionModel.mockRejectedValue(
      new AiConfigurationError("transcription_no_model", "No model is set for Transcription."),
    );

    await transcribeOne("job-1", job);

    expect(db.waitSegmentTranscription).toHaveBeenCalled();
    expect(warnings).not.toHaveBeenCalled();
  });

  it("clears the run's wait once a clip transcribes", async () => {
    db.claimSegmentForTranscription.mockResolvedValue({ ...claimed, runWaiting: true });
    tasks.transcribeSegment.mockResolvedValue(null);

    await transcribeOne("job-1", job);

    expect(db.completeSegmentTranscription).toHaveBeenCalled();
    expect(db.clearProcessingRunWait).toHaveBeenCalledWith("run-1");
    expect(db.waitSegmentTranscription).not.toHaveBeenCalled();
  });

  it("holds the clip while the transcription service is down", async () => {
    tasks.transcribeSegment.mockRejectedValue(refused("transcription_unreachable"));

    await transcribeOne("job-1", job);

    expect(db.waitSegmentTranscription).toHaveBeenCalledWith(
      "job-1",
      "run-1",
      "session-1",
      "segment-1",
      "transcription_unreachable",
      "connect ECONNREFUSED",
      30,
      undefined,
    );
    expect(db.failSegmentTranscription).not.toHaveBeenCalled();
  });

  it("holds the clip for a slow transcription server, spending no attempt", async () => {
    tasks.transcribeSegment.mockRejectedValue(slow("transcription_busy"));

    await transcribeOne("job-1", job);

    expect(db.waitSegmentTranscription).toHaveBeenCalledWith(
      "job-1",
      "run-1",
      "session-1",
      "segment-1",
      "transcription_busy",
      "Home GPU/gemma3 was slow to answer",
      60,
      1,
    );
    expect(db.failSegmentTranscription).not.toHaveBeenCalled();
    expect(db.beginAiOutage).not.toHaveBeenCalled();
  });

  it("holds a clip for a slow server only three times in a row", async () => {
    tasks.transcribeSegment.mockRejectedValue(slow("transcription_busy"));

    await expect(
      transcribeOne("job-1", { ...job, slowHolds: TRANSCRIPTION_SLOW_HOLD_LIMIT }),
    ).rejects.toThrow(`(${TRANSCRIPTION_SLOW_HOLD_LIMIT + 1} times in a row)`);

    expect(TRANSCRIPTION_SLOW_HOLD_LIMIT).toBe(3);
    expect(db.waitSegmentTranscription).not.toHaveBeenCalled();
  });

  it("drops a clip's slow count after an ordinary failure", async () => {
    tasks.transcribeSegment.mockRejectedValue(slow("transcription_busy"));

    await transcribeOne("job-1", { ...job, slowHolds: 2 }, undefined, 1);

    expect(db.waitSegmentTranscription).toHaveBeenCalledWith(
      "job-1",
      "run-1",
      "session-1",
      "segment-1",
      "transcription_busy",
      "Home GPU/gemma3 was slow to answer",
      60,
      1,
    );
  });

  it("gives up on a clip held through a week-long outage", async () => {
    const weekAgo = new Date(Date.now() - OUTAGE_MAX_HOLD_SECONDS * 1000 - 1000);
    db.claimSegmentForTranscription.mockResolvedValue({
      ...claimed,
      runWaiting: true,
      runWaitingSince: weekAgo,
    });
    tasks.transcriptionModel.mockRejectedValue(heldBehind(weekAgo));

    await transcribeOne("job-1", job);

    expect(db.failSegmentTranscription).toHaveBeenCalledWith(
      "job-1",
      "run-1",
      "session-1",
      "segment-1",
      expect.stringContaining("stopped waiting"),
    );
    expect(db.waitSegmentTranscription).not.toHaveBeenCalled();
  });

  it("still drops a clip the provider rejects for its own sake", async () => {
    tasks.transcribeSegment.mockRejectedValue(new UnrecoverableTaskError("413 Content Too Large"));

    await transcribeOne("job-1", job);

    expect(db.failSegmentTranscription).toHaveBeenCalled();
    expect(db.waitSegmentTranscription).not.toHaveBeenCalled();
    // The run was not held, so there is no wait to end.
    expect(db.interruptProcessingRunWait).not.toHaveBeenCalled();
  });

  // A clip of a held run (a busy provider, say) meets an ordinary failure:
  // it is spending attempts now, so the run stops saying it is held.
  it("ends a held run's wait when a clip fails in an ordinary way", async () => {
    db.claimSegmentForTranscription.mockResolvedValue({ ...claimed, runWaiting: true });
    tasks.transcribeSegment.mockRejectedValue(new Error("500 Internal Server Error"));

    await expect(transcribeOne("job-1", job)).rejects.toThrow("500");

    expect(db.interruptProcessingRunWait).toHaveBeenCalledWith(
      "run-1",
      expect.stringContaining("500 Internal Server Error"),
      "segment-1",
    );
    expect(db.clearProcessingRunWait).not.toHaveBeenCalled();
    expect(db.waitSegmentTranscription).not.toHaveBeenCalled();
  });

  it("ends a held run's wait when a clip is rejected for its own sake", async () => {
    db.claimSegmentForTranscription.mockResolvedValue({ ...claimed, runWaiting: true });
    tasks.transcribeSegment.mockRejectedValue(new UnrecoverableTaskError("413 Content Too Large"));

    await transcribeOne("job-1", job);

    expect(db.interruptProcessingRunWait).toHaveBeenCalledWith(
      "run-1",
      expect.stringContaining("413 Content Too Large"),
      "segment-1",
    );
    expect(db.failSegmentTranscription).toHaveBeenCalled();
  });

  it("keeps a held run's wait when the clip is held again", async () => {
    db.claimSegmentForTranscription.mockResolvedValue({ ...claimed, runWaiting: true });
    tasks.transcribeSegment.mockRejectedValue(refused("transcription_unreachable"));

    await transcribeOne("job-1", job);

    expect(db.waitSegmentTranscription).toHaveBeenCalled();
    expect(db.interruptProcessingRunWait).not.toHaveBeenCalled();
  });

  it("leaves the wait alone when the clip's job was stopped", async () => {
    db.claimSegmentForTranscription.mockResolvedValue({ ...claimed, runWaiting: true });
    const stop = new AbortController();
    stop.abort();
    tasks.transcribeSegment.mockRejectedValue(new Error("This operation was aborted"));

    await expect(transcribeOne("job-1", job, stop.signal)).rejects.toThrow("aborted");

    expect(db.interruptProcessingRunWait).not.toHaveBeenCalled();
  });

  it("logs a retryable failure with the session, segment, attempt and status", async () => {
    tasks.transcribeSegment.mockRejectedValue(
      new TranscriptionServerError(500, "Transcription server returned 500 Internal Server Error"),
    );

    await expect(transcribeOne("job-1", job, undefined, 2, { retryLimit: 11 })).rejects.toThrow(
      "500",
    );

    expect(warnings).toHaveBeenCalledTimes(1);
    expect(String(warnings.mock.calls[0]![0])).toBe(
      "[worker] session session-1 segment segment-1 transcription attempt 3 of 12 failed " +
        "(status 500); pg-boss will retry it: " +
        "Transcription server returned 500 Internal Server Error",
    );
  });

  it("says so when a clip's last attempt fails, on one line", async () => {
    tasks.transcribeSegment.mockRejectedValue(
      new TranscriptionServerError(
        500,
        "Transcription server returned 500:\n<html>\n  oops\n</html>",
      ),
    );

    await expect(transcribeOne("job-1", job, undefined, 4, { retryLimit: 4 })).rejects.toThrow(
      "500",
    );

    expect(String(warnings.mock.calls[0]![0])).toBe(
      "[worker] session session-1 segment segment-1 transcription attempt 5 of 5 failed " +
        "(status 500); no retries left, so it becomes a gap: " +
        "Transcription server returned 500: <html> oops </html>",
    );
  });

  it("logs no retry for a job handed back by a shutdown", async () => {
    const stop = new AbortController();
    stop.abort();
    tasks.transcribeSegment.mockRejectedValue(new Error("This operation was aborted"));

    await expect(
      transcribeOne("job-1", job, stop.signal, 0, { retryLimit: 11, shutdown: stop.signal }),
    ).rejects.toThrow("aborted");

    expect(warnings).not.toHaveBeenCalled();
  });

  it("logs no words of a transcript that the database refused", async () => {
    const full = Object.assign(new Error("disk full"), { code: "53100", severity: "ERROR" });
    tasks.transcribeSegment.mockRejectedValue(
      new Error("Failed query: … params: a secret", { cause: full }),
    );
    await expect(transcribeOne("job-1", job, undefined, 2, { retryLimit: 11 })).rejects.toThrow();
    expect(retryLines()).toEqual([
      expect.stringContaining("pg-boss will retry it: Database error: disk full (53100)"),
    ]);
  });

  it("logs a job whose claim was lost, which spends an attempt", async () => {
    const lost = new AbortController();
    lost.abort();
    tasks.transcribeSegment.mockRejectedValue(new Error("This operation was aborted"));

    await expect(
      transcribeOne("job-1", job, lost.signal, 0, {
        retryLimit: 11,
        shutdown: new AbortController().signal,
      }),
    ).rejects.toThrow("aborted");

    expect(String(warnings.mock.calls[0]![0])).toContain("transcription attempt 1 of 12 failed");
  });

  it("logs when a clip transcribes after a retry, and stays quiet on a first try", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    tasks.transcribeSegment.mockResolvedValue(null);

    await transcribeOne("job-1", job);
    expect(logs).not.toHaveBeenCalled();

    await transcribeOne("job-1", job, undefined, 2, { retryLimit: 11 });
    expect(logs).toHaveBeenCalledWith(
      "[worker] session session-1 segment segment-1 transcribed on attempt 3 after 2 failed attempts",
    );
  });

  it("logs a retry spent after the transcript was saved, when ending the wait fails", async () => {
    db.claimSegmentForTranscription.mockResolvedValue({ ...claimed, runWaiting: true });
    db.clearProcessingRunWait.mockRejectedValue(new Error("db down"));
    tasks.transcribeSegment.mockResolvedValue(null);

    await expect(transcribeOne("job-1", job, undefined, 0, { retryLimit: 11 })).rejects.toThrow(
      "db down",
    );

    expect(retryLines()).toEqual([
      "[worker] session session-1 segment segment-1 transcription attempt 1 of 12 failed; " +
        "pg-boss will retry it: db down",
    ]);
  });

  it("logs a retry spent by the database before the clip is claimed", async () => {
    db.claimSegmentForTranscription.mockRejectedValue(new Error("connection terminated"));

    await expect(transcribeOne("job-1", job, undefined, 1, { retryLimit: 11 })).rejects.toThrow(
      "connection terminated",
    );

    expect(retryLines()).toEqual([
      "[worker] session session-1 segment segment-1 transcription attempt 2 of 12 failed; " +
        "pg-boss will retry it: connection terminated",
    ]);
  });

  it("logs a retry spent when holding the clip fails", async () => {
    db.waitSegmentTranscription.mockRejectedValue(new Error("deadlock detected"));
    tasks.transcribeSegment.mockRejectedValue(slow("transcription_busy"));

    await expect(transcribeOne("job-1", job, undefined, 0, { retryLimit: 11 })).rejects.toThrow(
      "deadlock detected",
    );

    expect(retryLines()).toHaveLength(1);
    expect(retryLines()[0]).toContain("deadlock detected");
  });

  it("logs no retry for a job a shutdown released", async () => {
    tasks.transcribeSegment.mockRejectedValue(new Error("500 Internal Server Error"));

    await expect(
      transcribeOne("job-1", job, undefined, 0, { retryLimit: 11, released: () => true }),
    ).rejects.toThrow("500");

    expect(retryLines()).toEqual([]);
  });

  it.each([
    ["an outage", () => refused("transcription_unreachable")],
    ["a slow answer", () => slow("transcription_busy")],
    [
      "the AI settings",
      () =>
        new AiConfigurationError("transcription_no_model", "No model is set for Transcription."),
    ],
    ["a rejection of the clip itself", () => new UnrecoverableTaskError("413 Content Too Large")],
  ])("logs no retry for a clip held or dropped for %s", async (_, failure) => {
    tasks.transcribeSegment.mockRejectedValue(failure());

    await transcribeOne("job-1", job, undefined, 0, { retryLimit: 11 });

    expect(retryLines()).toEqual([]);
  });

  it("logs a retry for a slow answer past its limit, which spends an attempt", async () => {
    tasks.transcribeSegment.mockRejectedValue(slow("transcription_busy"));

    await expect(
      transcribeOne("job-1", { ...job, slowHolds: TRANSCRIPTION_SLOW_HOLD_LIMIT }, undefined, 0, {
        retryLimit: 11,
      }),
    ).rejects.toThrow("times in a row");

    expect(retryLines()).toHaveLength(1);
    expect(retryLines()[0]).toContain(
      "transcription attempt 1 of 12 failed; pg-boss will retry it",
    );
  });

  it("still throws the clip's own failure when ending the wait fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.claimSegmentForTranscription.mockResolvedValue({ ...claimed, runWaiting: true });
    db.interruptProcessingRunWait.mockRejectedValue(new Error("db down"));
    tasks.transcribeSegment.mockRejectedValue(new Error("500 Internal Server Error"));

    await expect(transcribeOne("job-1", job)).rejects.toThrow("500");
  });
});

describe("updateCampaignWorldStep", () => {
  it("starts again, spending no attempt, when the world was taken back under the update", async () => {
    db.nextWorldStep.mockResolvedValue({
      kind: "next",
      sessionId: "session-2",
      ledgerArtifact: { id: "ledger-2" },
      recapSections: null,
      worldVersion: "2026-12-01 10:00:00.123456",
    });
    tasks.updateWorld.mockResolvedValue({ update: { pages: [] }, cast: [] });
    db.recordWorldUpdate.mockResolvedValue("stale");
    vi.spyOn(console, "log").mockImplementation(() => {});

    await updateCampaignWorldStep({ campaignId: "campaign-1" });

    expect(db.recordWorldUpdate).toHaveBeenCalledWith(
      "campaign-1",
      "session-2",
      { pages: [] },
      { epicMoments: [], openThreads: [], newFaces: [] },
      [],
      "2026-12-01 10:00:00.123456",
      "ledger-2",
    );
    expect(db.recordWorldUpdateFailure).not.toHaveBeenCalled();
    expect(db.enqueueWorldUpdate).toHaveBeenCalledWith({ campaignId: "campaign-1" });
  });

  it("holds the world update while no model is set, without spending attempts", async () => {
    db.nextWorldStep.mockResolvedValue({
      kind: "next",
      sessionId: "session-1",
      ledgerArtifact: {},
      recapSections: null,
      speakers: [],
    });
    tasks.updateWorld.mockRejectedValue(new AiConfigurationError("recaps_no_model", NO_MODEL));

    await updateCampaignWorldStep({ campaignId: "campaign-1" });

    expect(db.waitWorldUpdate).toHaveBeenCalledWith(
      "campaign-1",
      "session-1",
      "recaps_no_model",
      NO_MODEL,
    );
    expect(db.recordWorldUpdateFailure).not.toHaveBeenCalled();
    expect(db.enqueueWorldUpdate).toHaveBeenCalledWith(
      { campaignId: "campaign-1" },
      MODEL_WAIT_SECONDS,
    );
    expect(String(warnings.mock.calls[0]![0])).toContain("session-1");
  });

  it("gives the world update the session's speakers, so it can tell guests from members", async () => {
    const speakers = [{ userId: "u-guest", name: "lurker" }];
    db.nextWorldStep.mockResolvedValue({
      kind: "next",
      sessionId: "session-1",
      ledgerArtifact: {},
      recapSections: null,
      speakers,
    });
    tasks.updateWorld.mockResolvedValue({ update: { pages: [] }, cast: [] });

    await updateCampaignWorldStep({ campaignId: "campaign-1" });

    expect(tasks.updateWorld).toHaveBeenCalledWith("campaign-1", {}, null, speakers);
  });

  it("stays quiet on later checks of a held update", async () => {
    db.nextWorldStep.mockResolvedValue({
      kind: "next",
      sessionId: "session-1",
      ledgerArtifact: {},
      recapSections: null,
      speakers: [],
    });
    db.waitWorldUpdate.mockResolvedValue({ began: false, since: new Date(0) });
    tasks.updateWorld.mockRejectedValue(new AiConfigurationError("recaps_no_model", NO_MODEL));

    await updateCampaignWorldStep({ campaignId: "campaign-1" });

    expect(warnings).not.toHaveBeenCalled();
  });
});

describe("updateCampaignWorldStep retries", () => {
  beforeEach(() => {
    db.nextWorldStep.mockResolvedValue({
      kind: "next",
      sessionId: "session-1",
      ledgerArtifact: {},
      recapSections: null,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("gives a failed update a run step's retries, backing off", async () => {
    tasks.updateWorld.mockRejectedValue(new Error("500 Internal Server Error"));
    db.recordWorldUpdateFailure.mockResolvedValue({ status: "pending", attempts: 4 });

    await updateCampaignWorldStep({ campaignId: "campaign-1" });

    expect(db.recordWorldUpdateFailure).toHaveBeenCalledWith(
      "campaign-1",
      "session-1",
      expect.stringContaining("500 Internal Server Error"),
      13,
    );
    expect(db.enqueueWorldUpdate).toHaveBeenCalledWith({ campaignId: "campaign-1" }, 80);
  });

  it("moves on at once when the last attempt fails", async () => {
    tasks.updateWorld.mockRejectedValue(new Error("500 Internal Server Error"));
    db.recordWorldUpdateFailure.mockResolvedValue({ status: "failed", attempts: 13 });

    await updateCampaignWorldStep({ campaignId: "campaign-1" });

    expect(db.enqueueWorldUpdate).toHaveBeenCalledWith({ campaignId: "campaign-1" }, 0);
  });

  it("re-reads the chain when an earlier session goes first", async () => {
    tasks.updateWorld.mockResolvedValue({ update: { pages: [] }, cast: [] });
    db.recordWorldUpdate.mockResolvedValue(false);
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});

    await updateCampaignWorldStep({ campaignId: "campaign-1" });

    expect(String(logs.mock.calls[0]![0])).toContain("did not apply session-1");
    expect(db.enqueueWorldUpdate).toHaveBeenCalledWith({ campaignId: "campaign-1" });
  });

  it("spans about forty minutes, like a run step", () => {
    const delays = Array.from({ length: WORLD_UPDATE_ATTEMPTS - 1 }, (_, index) =>
      worldUpdateRetrySeconds(index + 1),
    );
    expect(delays.slice(0, 6)).toEqual([10, 20, 40, 80, 160, 300]);
    const total = delays.reduce((sum, delay) => sum + delay, 0);
    expect(total).toBeGreaterThan(35 * 60);
    expect(total).toBeLessThan(45 * 60);
  });
});

describe("updateCampaignWorldStep outages", () => {
  beforeEach(() => {
    db.nextWorldStep.mockResolvedValue({
      kind: "next",
      sessionId: "session-1",
      ledgerArtifact: {},
      recapSections: null,
    });
  });

  it("holds the world update while its provider is down", async () => {
    tasks.updateWorld.mockRejectedValue(refused());

    await updateCampaignWorldStep({ campaignId: "campaign-1" });

    expect(db.waitWorldUpdate).toHaveBeenCalledWith(
      "campaign-1",
      "session-1",
      "recaps_unreachable",
      "connect ECONNREFUSED",
    );
    expect(db.recordWorldUpdateFailure).not.toHaveBeenCalled();
    expect(db.enqueueWorldUpdate).toHaveBeenCalledWith({ campaignId: "campaign-1" }, 30);
  });

  it("holds the world update for a slow provider, spending no attempt", async () => {
    tasks.updateWorld.mockRejectedValue(slow());

    await updateCampaignWorldStep({ campaignId: "campaign-1" });

    expect(db.waitWorldUpdate).toHaveBeenCalledWith(
      "campaign-1",
      "session-1",
      "recaps_busy",
      "Home GPU/gemma3 was slow to answer",
    );
    expect(db.recordWorldUpdateFailure).not.toHaveBeenCalled();
    expect(db.beginAiOutage).not.toHaveBeenCalled();
    expect(db.enqueueWorldUpdate).toHaveBeenCalledWith(
      { campaignId: "campaign-1", slowHolds: 1 },
      60,
    );
  });

  it("spends an attempt once the update has been held for a slow provider too often", async () => {
    tasks.updateWorld.mockRejectedValue(slow());
    db.recordWorldUpdateFailure.mockResolvedValue({ status: "pending", attempts: 1 });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await updateCampaignWorldStep({ campaignId: "campaign-1", slowHolds: SLOW_HOLD_LIMIT });

    expect(db.waitWorldUpdate).not.toHaveBeenCalled();
    expect(db.recordWorldUpdateFailure).toHaveBeenCalledWith(
      "campaign-1",
      "session-1",
      expect.stringContaining("times in a row"),
      13,
    );
    // Still counted, so the next slow answer spends an attempt too.
    expect(db.enqueueWorldUpdate).toHaveBeenCalledWith(
      { campaignId: "campaign-1", slowHolds: SLOW_HOLD_LIMIT },
      10,
    );
  });

  it("drops the slow count once an update goes through", async () => {
    tasks.updateWorld.mockResolvedValue({ update: { pages: [] }, cast: [] });
    db.recordWorldUpdate.mockResolvedValue("recorded");
    vi.spyOn(console, "log").mockImplementation(() => {});

    await updateCampaignWorldStep({ campaignId: "campaign-1", slowHolds: 3 });

    expect(db.enqueueWorldUpdate).toHaveBeenCalledWith({ campaignId: "campaign-1" });
  });

  it("fails the update once it has been held a week, and moves on", async () => {
    const weekAgo = new Date(Date.now() - OUTAGE_MAX_HOLD_SECONDS * 1000 - 1000);
    db.waitWorldUpdate.mockResolvedValue({ began: false, since: weekAgo });
    tasks.updateWorld.mockRejectedValue(heldBehind(weekAgo));
    vi.spyOn(console, "error").mockImplementation(() => {});

    await updateCampaignWorldStep({ campaignId: "campaign-1" });

    expect(db.recordWorldUpdateFailure).toHaveBeenCalledWith(
      "campaign-1",
      "session-1",
      expect.stringContaining("stopped waiting"),
      1,
    );
    expect(db.enqueueWorldUpdate).toHaveBeenCalledWith({ campaignId: "campaign-1" });
  });
});

describe("linkCampaignRecapsStep", () => {
  beforeEach(() => {
    db.nextRecapLinkStep.mockResolvedValue({
      kind: "next",
      sessionId: "session-1",
      recapHash: "hash",
      recapSections: {},
    });
  });

  it("waits for a recaps model instead of spending its retries", async () => {
    tasks.linkRecap.mockRejectedValue(new AiConfigurationError("recaps_no_model", NO_MODEL));

    await expect(linkCampaignRecapsStep({ campaignId: "campaign-2" })).resolves.toBeUndefined();
    await linkCampaignRecapsStep({ campaignId: "campaign-2" });

    expect(db.enqueueRecapLinks).toHaveBeenCalledTimes(2);
    expect(db.enqueueRecapLinks).toHaveBeenCalledWith(
      { campaignId: "campaign-2" },
      MODEL_WAIT_SECONDS,
    );
    expect(db.recordRecapLinkFailure).not.toHaveBeenCalled();
    // Logged when the wait begins, not on every check.
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(String(warnings.mock.calls[0]![0])).toContain("recap links for campaign campaign-2");
  });

  it("waits out an outage of its provider", async () => {
    tasks.linkRecap.mockRejectedValue(refused());

    await linkCampaignRecapsStep({ campaignId: "campaign-3" });

    expect(db.enqueueRecapLinks).toHaveBeenCalledWith({ campaignId: "campaign-3" }, 30);
    expect(db.recordRecapLinkFailure).not.toHaveBeenCalled();
  });

  it("holds for a slow provider, counting the holds in a row", async () => {
    tasks.linkRecap.mockRejectedValue(slow());

    await linkCampaignRecapsStep({ campaignId: "campaign-4" });
    await linkCampaignRecapsStep({ campaignId: "campaign-4", slowHolds: 1 });

    expect(db.enqueueRecapLinks).toHaveBeenNthCalledWith(
      1,
      { campaignId: "campaign-4", slowHolds: 1 },
      60,
    );
    expect(db.enqueueRecapLinks).toHaveBeenNthCalledWith(
      2,
      { campaignId: "campaign-4", slowHolds: 2 },
      60,
    );
    expect(db.recordRecapLinkFailure).not.toHaveBeenCalled();
    expect(db.beginAiOutage).not.toHaveBeenCalled();
  });

  it("leaves a recap held for a slow provider too often to pg-boss's retries", async () => {
    tasks.linkRecap.mockRejectedValue(slow());

    await expect(
      linkCampaignRecapsStep({ campaignId: "campaign-4", slowHolds: SLOW_HOLD_LIMIT }),
    ).rejects.toThrow("times in a row");

    expect(db.enqueueRecapLinks).not.toHaveBeenCalled();
  });

  it("drops the slow count after an ordinary failure", async () => {
    tasks.linkRecap.mockRejectedValue(slow());

    await linkCampaignRecapsStep({ campaignId: "campaign-4", slowHolds: 4 }, 1);

    expect(db.enqueueRecapLinks).toHaveBeenCalledWith(
      { campaignId: "campaign-4", slowHolds: 1 },
      60,
    );
  });

  it("drops the slow count once a recap is linked", async () => {
    tasks.linkRecap.mockResolvedValue({ links: [], pageIds: new Map() });
    vi.spyOn(console, "log").mockImplementation(() => {});

    await linkCampaignRecapsStep({ campaignId: "campaign-4", slowHolds: 3 });

    expect(db.enqueueRecapLinks).toHaveBeenCalledWith({ campaignId: "campaign-4" });
  });
});

describe("sweepOrphans", () => {
  it("never throws, so a storage outage only waits for the next sweep", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(sweepOrphans(async () => Promise.reject(new Error("down")))).resolves.toBe(
      undefined,
    );
    expect(errors).toHaveBeenCalled();
  });
});

const old = (id: string) => ({ id, objectKey: `${id}.json` });

describe("noteOldTranscriptGaps", () => {
  it("stores what each file says, and goes on after one it can't read", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const first = Array.from({ length: 50 }, (_, index) => old(`a-${index}`));
    db.listTranscriptsWithoutGaps.mockResolvedValueOnce(first).mockResolvedValueOnce([old("b")]);
    files.loadTranscriptArtifact
      .mockResolvedValueOnce({ version: 1, segments: [], gaps: [{ segmentId: "clip-2" }] })
      .mockRejectedValueOnce(new Error("damaged"));
    await noteOldTranscriptGaps(new AbortController().signal);

    // The next round starts after the last one read, so a bad file ends nothing.
    expect(db.listTranscriptsWithoutGaps.mock.calls.map(([, after]) => after)).toEqual([
      undefined,
      "a-49",
    ]);
    expect(db.noteTranscriptGaps).toHaveBeenCalledTimes(50);
    expect(db.noteTranscriptGaps).toHaveBeenCalledWith("a-0", ["clip-2"]);
    expect(db.noteTranscriptGaps).not.toHaveBeenCalledWith("a-1", expect.anything());
    expect(db.noteTranscriptGaps).toHaveBeenCalledWith("b", []);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it("stops at once while storage is away, and leaves the rest for the next start", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.listTranscriptsWithoutGaps.mockReset().mockResolvedValueOnce([old("a"), old("b")]);
    db.noteTranscriptGaps.mockClear();
    files.loadTranscriptArtifact
      .mockClear()
      .mockRejectedValueOnce(new StorageUnavailableError("down", true));
    await noteOldTranscriptGaps(new AbortController().signal);
    expect(files.loadTranscriptArtifact).toHaveBeenCalledTimes(1);
    expect(db.noteTranscriptGaps).not.toHaveBeenCalled();
  });

  it("never throws, and stops with the worker", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.listTranscriptsWithoutGaps.mockReset().mockRejectedValueOnce(new Error("down"));
    await expect(noteOldTranscriptGaps(new AbortController().signal)).resolves.toBeUndefined();
    db.listTranscriptsWithoutGaps.mockClear();
    await noteOldTranscriptGaps(AbortSignal.abort());
    expect(db.listTranscriptsWithoutGaps).not.toHaveBeenCalled();
  });
});
