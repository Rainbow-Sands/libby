import { describe, expect, it } from "vitest";
import {
  evaluateTranscriptionBarrier,
  failureNoticeJobId,
  stuckRunRetryJobId,
  summarizeTranscriptGaps,
  waitingRunJobId,
  type SegmentProcessingState,
} from "./processing-state.ts";

const completed: SegmentProcessingState = {
  audioStatus: "ready",
  transcriptionRunId: "run-1",
  transcriptionStatus: "completed",
};

describe("transcription completion barrier", () => {
  it("does not need an expected count when every registered segment is complete", () => {
    expect(evaluateTranscriptionBarrier("run-1", [completed, completed])).toBe("ready");
    expect(evaluateTranscriptionBarrier("run-1", [])).toBe("ready");
  });

  it("waits for recording, pending, and stale-run segments", () => {
    expect(
      evaluateTranscriptionBarrier("run-1", [
        { ...completed, audioStatus: "recording", transcriptionStatus: null },
      ]),
    ).toBe("waiting");
    expect(
      evaluateTranscriptionBarrier("run-1", [{ ...completed, transcriptionStatus: "pending" }]),
    ).toBe("waiting");
    expect(
      evaluateTranscriptionBarrier("run-1", [{ ...completed, transcriptionRunId: "old-run" }]),
    ).toBe("waiting");
  });

  it("ignores deliberately discarded clips", () => {
    expect(
      evaluateTranscriptionBarrier("run-1", [
        completed,
        {
          audioStatus: "discarded",
          transcriptionRunId: "run-1",
          transcriptionStatus: null,
        },
      ]),
    ).toBe("ready");
  });

  it("treats a failed clip as a gap and still reaches the recap", () => {
    const lostAudio: SegmentProcessingState = {
      audioStatus: "failed",
      transcriptionRunId: "run-1",
      transcriptionStatus: "failed",
    };
    const segments = [...Array.from({ length: 999 }, () => completed), lostAudio];
    expect(evaluateTranscriptionBarrier("run-1", segments)).toBe("ready");
    expect(
      evaluateTranscriptionBarrier("run-1", [
        completed,
        { ...completed, transcriptionStatus: "failed" },
      ]),
    ).toBe("ready");
    // Lost audio from an earlier run stays a gap after a retranscription.
    expect(
      evaluateTranscriptionBarrier("run-2", [
        { ...completed, transcriptionRunId: "run-2" },
        { ...lostAudio, transcriptionRunId: "run-1" },
      ]),
    ).toBe("ready");
  });

  it("still waits for unfinished clips alongside a failed one", () => {
    expect(
      evaluateTranscriptionBarrier("run-1", [
        { ...completed, transcriptionStatus: "failed" },
        { ...completed, transcriptionStatus: "processing" },
      ]),
    ).toBe("waiting");
  });

  it("fails only when clips failed and none were transcribed", () => {
    expect(
      evaluateTranscriptionBarrier("run-1", [{ ...completed, transcriptionStatus: "failed" }]),
    ).toBe("failed");
    expect(
      evaluateTranscriptionBarrier("run-1", [
        { ...completed, audioStatus: "failed", transcriptionStatus: "failed" },
        { audioStatus: "discarded", transcriptionRunId: "run-1", transcriptionStatus: null },
      ]),
    ).toBe("failed");
  });
});

describe("failure notice job id", () => {
  it("is one fixed uuid per run, distinct from the run's own job id", () => {
    const runId = "6f1c2a7e-3b0d-4c8e-9a51-2d7f0b8e4c13";
    const id = failureNoticeJobId(runId);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(failureNoticeJobId(runId)).toBe(id);
    expect(id).not.toBe(runId);
    expect(failureNoticeJobId("6f1c2a7e-3b0d-4c8e-9a51-2d7f0b8e4c14")).not.toBe(id);
  });
});

describe("stuck run retry job id", () => {
  it("is the same for the same progress seen, so a double submit queues one job", () => {
    const runId = "6f1c2a7e-3b0d-4c8e-9a51-2d7f0b8e4c13";
    const id = stuckRunRetryJobId(runId, 1797600000000.25);
    expect(stuckRunRetryJobId(runId, 1797600000000)).toBe(id);
    expect(id).not.toBe(runId);
    expect(id).not.toBe(failureNoticeJobId(runId));
    expect(stuckRunRetryJobId(runId, 1797600060000)).not.toBe(id);
  });
});

describe("transcript gap summary", () => {
  it("sums the length of clips whose end is known", () => {
    expect(
      summarizeTranscriptGaps([
        { recordedAt: "2026-01-01T20:00:00.000Z", endedAt: "2026-01-01T20:01:30.000Z" },
        { recordedAt: "2026-01-01T20:05:00.000Z", endedAt: "2026-01-01T20:05:30.000Z" },
      ]),
    ).toEqual({ clips: 2, seconds: 120, unknownLength: 0, unread: 0 });
  });

  it("counts uploaded recordings Libby couldn't read apart from clips", () => {
    expect(
      summarizeTranscriptGaps([
        { recordedAt: "2026-01-01T20:00:00.000Z", endedAt: null, unread: true },
        { recordedAt: "2026-01-01T20:05:00.000Z", endedAt: "2026-01-01T20:05:10.000Z" },
      ]),
    ).toEqual({ clips: 1, seconds: 10, unknownLength: 0, unread: 1 });
  });

  it("counts clips without an end separately", () => {
    expect(
      summarizeTranscriptGaps([
        { recordedAt: "2026-01-01T20:00:00.000Z", endedAt: null },
        { recordedAt: "2026-01-01T20:05:00.000Z", endedAt: "2026-01-01T20:05:10.000Z" },
      ]),
    ).toEqual({ clips: 2, seconds: 10, unknownLength: 1, unread: 0 });
    expect(summarizeTranscriptGaps([])).toEqual({
      clips: 0,
      seconds: 0,
      unknownLength: 0,
      unread: 0,
    });
  });
});

describe("waiting run job id", () => {
  it("is one fixed uuid per job, distinct from the job and its failure notice", () => {
    const jobId = "6f1c2a7e-3b0d-4c8e-9a51-2d7f0b8e4c13";
    const id = waitingRunJobId(jobId);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(waitingRunJobId(jobId)).toBe(id);
    expect(id).not.toBe(jobId);
    expect(id).not.toBe(failureNoticeJobId(jobId));
    // Each check queues the next under a new id, so the chain keeps going.
    expect(waitingRunJobId(id)).not.toBe(id);
  });
});
