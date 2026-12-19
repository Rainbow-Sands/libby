import { beforeEach, describe, expect, it, vi } from "vitest";
import { ModelNotConfiguredError, UnrecoverableTaskError } from "./errors.ts";

const db = vi.hoisted(() => ({
  JOB_QUEUES: {},
  getProcessingRun: vi.fn(),
  failProcessingRun: vi.fn(),
  recordProcessingRunError: vi.fn(),
  waitProcessingRun: vi.fn(),
}));
const tasks = vi.hoisted(() => ({ summarize: vi.fn() }));

vi.mock("@rainbot/db", () => db);
vi.mock("@rainbot/storage", () => ({
  ArtifactIntegrityError: class ArtifactIntegrityError extends Error {},
  loadTranscriptArtifact: async () => ({ version: 1, segments: [] }),
}));
vi.mock("./tasks.ts", () => tasks);
vi.mock("./notify.ts", () => ({ postSessionLink: vi.fn() }));

const { MODEL_WAIT_SECONDS, processRun } = await import("./session-worker.ts");

const NO_MODEL = "No model is set for Recaps and world. An admin can pick one.";

beforeEach(() => {
  vi.resetAllMocks();
  db.failProcessingRun.mockResolvedValue(undefined);
  db.recordProcessingRunError.mockResolvedValue(undefined);
  db.waitProcessingRun.mockResolvedValue(undefined);
  db.getProcessingRun.mockResolvedValue({
    id: "run-1",
    sessionId: "session-1",
    campaignId: "campaign-1",
    kind: "recording",
    status: "summarizing",
    generatedTranscriptArtifact: { id: "transcript-1" },
    notificationStatus: null,
  });
});

describe("processRun", () => {
  it("waits for a model instead of spending the job's retries", async () => {
    tasks.summarize.mockRejectedValue(new ModelNotConfiguredError(NO_MODEL));

    await expect(processRun("job-1", { runId: "run-1" })).resolves.toBeUndefined();

    expect(db.waitProcessingRun).toHaveBeenCalledWith(
      "run-1",
      "job-1",
      NO_MODEL,
      MODEL_WAIT_SECONDS,
    );
    expect(db.failProcessingRun).not.toHaveBeenCalled();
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
