import { beforeEach, describe, expect, it, vi } from "vitest";

// When speaker detection stops being held. A detection held once keeps its
// wait until it is cleared, and a held run is never listed as stuck, so a
// detection that got past its hold and was then lost mid-attempt could never
// be restarted from the failures page.

const db = vi.hoisted(() => ({
  getSpeakerDetectionTarget: vi.fn(),
  clearProcessingRunWait: vi.fn(),
  completeSpeakerDetection: vi.fn(),
}));
const diarization = vi.hoisted(() => ({
  diarizationModel: vi.fn(),
  requestDiarization: vi.fn(),
}));
const download = vi.hoisted(() => vi.fn());

vi.mock("@rainbot/db", () => ({
  ...db,
  pickSamples: vi.fn(),
  planClips: vi.fn(),
  speakerLabel: vi.fn(),
  speakerTimeline: vi.fn(),
}));
vi.mock("@rainbot/storage", () => ({
  audioObjectKey: vi.fn(),
  speakerSampleObjectKey: vi.fn(),
  getAudioStorage: () => ({ downloadFile: download }),
  getArtifactStorage: () => ({}),
}));
vi.mock("./diarization.ts", () => diarization);
vi.mock("./speaker-embedding.ts", () => ({
  embedVoice: vi.fn(),
  speakerEmbeddingModel: vi.fn(),
  voiceMemoryBudget: vi.fn(),
}));

const { detectSpeakers } = await import("./detect-speakers.ts");

const job = { sessionId: "s1", runId: "run-1" };

function target(waitingFor: string | null) {
  return {
    ...job,
    campaignId: "c1",
    startedAt: new Date("2026-12-18T20:00:00Z"),
    recordingObjectKey: "uploads/s1.ogg",
    expectedSpeakers: null,
    waitingFor,
    waitingSince: waitingFor ? new Date("2026-12-18T19:00:00Z") : null,
  };
}

describe("speaker detection holds", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Stop right after the checks: the recording's download fails.
    download.mockRejectedValue(new Error("stop here"));
  });

  it("clears a hold once the settings, outage and busy checks pass", async () => {
    db.getSpeakerDetectionTarget.mockResolvedValue(target("diarization_busy"));
    diarization.diarizationModel.mockResolvedValue({ recovering: false });
    await expect(detectSpeakers(job)).rejects.toThrow("stop here");
    expect(db.clearProcessingRunWait).toHaveBeenCalledWith("run-1");
    expect(db.clearProcessingRunWait.mock.invocationCallOrder[0]).toBeLessThan(
      download.mock.invocationCallOrder[0]!,
    );
  });

  it("keeps the hold while the provider is only coming back from an outage", async () => {
    db.getSpeakerDetectionTarget.mockResolvedValue(target("diarization_unreachable"));
    diarization.diarizationModel.mockResolvedValue({ recovering: true });
    await expect(detectSpeakers(job)).rejects.toThrow("stop here");
    expect(db.clearProcessingRunWait).not.toHaveBeenCalled();
  });

  it("clears nothing for a detection that wasn't held", async () => {
    db.getSpeakerDetectionTarget.mockResolvedValue(target(null));
    diarization.diarizationModel.mockResolvedValue({ recovering: false });
    await expect(detectSpeakers(job)).rejects.toThrow("stop here");
    expect(db.clearProcessingRunWait).not.toHaveBeenCalled();
  });

  it("keeps the hold when a check holds it again", async () => {
    db.getSpeakerDetectionTarget.mockResolvedValue(target("diarization_no_model"));
    diarization.diarizationModel.mockRejectedValue(new Error("no model"));
    await expect(detectSpeakers(job)).rejects.toThrow("no model");
    expect(db.clearProcessingRunWait).not.toHaveBeenCalled();
  });
});
