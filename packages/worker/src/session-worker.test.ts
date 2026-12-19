import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AiConfigurationError,
  AiServiceUnavailableError,
  UnrecoverableTaskError,
} from "./errors.ts";

const db = vi.hoisted(() => ({
  JOB_QUEUES: {},
  getProcessingRun: vi.fn(),
  failProcessingRun: vi.fn(),
  recordProcessingRunError: vi.fn(),
  waitProcessingRun: vi.fn(),
  storeRunLedger: vi.fn(),
  clearProcessingRunWait: vi.fn(),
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

vi.mock("@rainbot/db", () => db);
vi.mock("@rainbot/storage", () => ({
  ArtifactIntegrityError: class ArtifactIntegrityError extends Error {},
  artifactContentHash: () => "hash",
  artifactObjectKey: () => "key",
  getArtifactStorage: () => ({ uploadArtifact: async () => ({}) }),
  getAudioStorage: () => ({ downloadFile: async () => {} }),
  loadTranscriptArtifact: async () => ({ version: 1, segments: [] }),
  loadSessionLedgerArtifact: async () => ({}),
}));
vi.mock("./tasks.ts", () => tasks);
vi.mock("./notify.ts", () => notify);

const {
  MODEL_WAIT_SECONDS,
  PROVIDER_WAIT_SECONDS,
  linkCampaignRecapsStep,
  processRun,
  transcribeOne,
  WORLD_UPDATE_ATTEMPTS,
  sweepOrphans,
  updateCampaignWorldStep,
  worldUpdateRetrySeconds,
} = await import("./session-worker.ts");
const { OUTAGE_MAX_HOLD_SECONDS } = await import("./outage.ts");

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

    await expect(processRun("job-1", { runId: "run-1" })).resolves.toBeUndefined();

    expect(db.waitProcessingRun).toHaveBeenCalledWith(
      "run-1",
      "job-1",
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

  it("holds the run while its provider is down, without spending retries", async () => {
    tasks.summarize.mockRejectedValue(refused());

    await expect(processRun("job-1", { runId: "run-1" })).resolves.toBeUndefined();

    expect(db.waitProcessingRun).toHaveBeenCalledWith(
      "run-1",
      "job-1",
      "recaps_unreachable",
      "connect ECONNREFUSED",
      30,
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
      "job-1",
      "recaps_unreachable",
      "connect ECONNREFUSED",
      600,
    );
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    expect(db.beginAiOutage).not.toHaveBeenCalled();
  });

  it("fails the run at once on an unrecoverable error", async () => {
    tasks.summarize.mockRejectedValue(new UnrecoverableTaskError("truncated"));

    await expect(processRun("job-1", { runId: "run-1" })).resolves.toBeUndefined();

    expect(db.failProcessingRun).toHaveBeenCalledWith(
      "run-1",
      expect.stringContaining("truncated"),
    );
    expect(db.waitProcessingRun).not.toHaveBeenCalled();
  });
});

describe("the recap link notification", () => {
  const doneRun = {
    id: "run-1",
    sessionId: "session-1",
    campaignId: "campaign-1",
    kind: "recording",
    status: "done",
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
    );
    expect(db.failSegmentTranscription).not.toHaveBeenCalled();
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
  });
});

describe("updateCampaignWorldStep", () => {
  it("starts again, spending no attempt, when the world was taken back under the update", async () => {
    db.nextWorldStep.mockResolvedValue({
      kind: "next",
      sessionId: "session-2",
      ledgerArtifact: {},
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

  it("stays quiet on later checks of a held update", async () => {
    db.nextWorldStep.mockResolvedValue({
      kind: "next",
      sessionId: "session-1",
      ledgerArtifact: {},
      recapSections: null,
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
