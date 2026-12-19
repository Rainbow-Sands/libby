import { describe, expect, it } from "vitest";
import {
  evaluateTranscriptionBarrier,
  failureNoticeJobId,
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

  it("ignores deliberately discarded clips and surfaces permanent failures", () => {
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
    expect(
      evaluateTranscriptionBarrier("run-1", [{ ...completed, transcriptionStatus: "failed" }]),
    ).toBe("failed");
    expect(
      evaluateTranscriptionBarrier("run-1", [
        { ...completed, audioStatus: "failed", transcriptionStatus: "failed" },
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
