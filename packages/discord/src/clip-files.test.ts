import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getAudioSegmentsForRecovery: vi.fn(),
  getSegmentAudioStatuses: vi.fn(),
  markSegmentAudioFailed: vi.fn(),
  LOST_CLIP_MESSAGE: "Libby lost this clip's audio before it was saved",
}));
const worker = vi.hoisted(() => ({
  completeAudioSegment: vi.fn(),
  discardAudioSegment: vi.fn(),
}));

vi.mock("@rainbot/db", () => db);
vi.mock("@rainbot/worker", () => worker);

const { busyClips, removeSavedClips, saveUnsavedClips } = await import("./clip-files.ts");
const { createSaveLimit } = await import("./save-limit.ts");

let sessionDir: string;

async function writeClip(segmentId: string, bytes = 2048): Promise<string> {
  const file = path.join(sessionDir, "clips", `${segmentId}.ogg`);
  await writeFile(file, Buffer.alloc(bytes));
  return file;
}

function segment(segmentId: string, audioStatus: string, runId = "run-1") {
  return {
    segmentId,
    audioObjectKey: `audio/session-1/${segmentId}.ogg`,
    timestamp: "2026-01-01T00:00:00.000Z",
    userId: "user-1",
    audioStatus,
    runId,
  };
}

beforeEach(async () => {
  vi.resetAllMocks();
  busyClips.clear();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  sessionDir = await mkdtemp(path.join(tmpdir(), "clip-files-test-"));
  await mkdir(path.join(sessionDir, "clips"));
});

afterEach(async () => {
  await rm(sessionDir, { recursive: true, force: true });
});

describe("saveUnsavedClips", () => {
  it("retries a clip whose upload failed while its file is still on disk", async () => {
    const file = await writeClip("failed-with-file");
    db.getAudioSegmentsForRecovery.mockResolvedValue([
      segment("failed-with-file", "failed"),
      segment("failed-without-file", "failed"),
      segment("ready", "ready"),
      segment("other-run", "failed", "run-0"),
    ]);

    await saveUnsavedClips("session-1", "run-1", sessionDir);

    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
    expect(worker.completeAudioSegment).toHaveBeenCalledWith(
      "session-1",
      "run-1",
      file,
      expect.objectContaining({
        segmentId: "failed-with-file",
        audioFile: "clips/failed-with-file.ogg",
      }),
      {},
    );
    // A failed clip with no file stays failed rather than being discarded.
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
  });

  it("saves a clip left recording and discards one with no usable file", async () => {
    await writeClip("stuck-recording");
    await writeClip("empty", 10);
    db.getAudioSegmentsForRecovery.mockResolvedValue([
      segment("stuck-recording", "recording"),
      segment("empty", "recording"),
    ]);

    await saveUnsavedClips("session-1", "run-1", sessionDir);

    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
    expect(worker.discardAudioSegment).toHaveBeenCalledWith(
      "session-1",
      "run-1",
      "empty",
      expect.any(String),
    );
  });

  it("saves every run's clips of a closed session, discarding none", async () => {
    const lost = await writeClip("lost");
    await writeClip("retried");
    db.getAudioSegmentsForRecovery.mockResolvedValue([
      segment("lost", "failed", "run-1"),
      segment("retried", "failed", "run-0"),
      segment("no-file", "recording", "run-1"),
      segment("ready", "ready", "run-1"),
    ]);

    await saveUnsavedClips("session-1", null, sessionDir);

    expect(worker.completeAudioSegment.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      ["run-1", lost],
      ["run-0", path.join(sessionDir, "clips", "retried.ogg")],
    ]);
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    // With no usable audio here, the clip left recording becomes a gap.
    expect(db.markSegmentAudioFailed).toHaveBeenCalledExactlyOnceWith(
      "session-1",
      "run-1",
      "no-file",
      expect.any(String),
    );
  });

  it("deletes a closed session's files too short to hold audio, so its directory can go", async () => {
    const empty = await writeClip("empty", 10);
    db.getAudioSegmentsForRecovery.mockResolvedValue([segment("empty", "recording")]);
    db.getSegmentAudioStatuses.mockResolvedValue([
      { segmentId: "empty", audioStatus: "recording" },
    ]);

    await saveUnsavedClips("session-1", null, sessionDir);
    await removeSavedClips("session-1", sessionDir);

    expect(existsSync(empty)).toBe(false);
    expect(existsSync(sessionDir)).toBe(false);
    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    // Left recording by a failed run, it becomes a gap so a later run's
    // barrier doesn't wait on it forever.
    expect(db.markSegmentAudioFailed).toHaveBeenCalledExactlyOnceWith(
      "session-1",
      "run-1",
      "empty",
      "Libby lost this clip's audio before it was saved",
    );
  });

  it("leaves nothing behind for a clip refused for good", async () => {
    await writeClip("refused");
    db.getAudioSegmentsForRecovery.mockResolvedValue([segment("refused", "failed")]);
    db.getSegmentAudioStatuses.mockResolvedValue([{ segmentId: "refused", audioStatus: "failed" }]);
    // As the worker does: the refused clip's upload and file are deleted.
    worker.completeAudioSegment.mockImplementation(async (_s, _r, file: string) => {
      await rm(file, { force: true });
      return "refused";
    });

    await saveUnsavedClips("session-1", null, sessionDir);
    await removeSavedClips("session-1", sessionDir);
    // Clearing it again changes nothing.
    await removeSavedClips("session-1", sessionDir);

    expect(existsSync(sessionDir)).toBe(false);
  });

  it("leaves clips that are still being finalized alone", async () => {
    await writeClip("in-flight");
    busyClips.add("in-flight");
    db.getAudioSegmentsForRecovery.mockResolvedValue([segment("in-flight", "recording")]);

    await saveUnsavedClips("session-1", "run-1", sessionDir, { skip: busyClips });

    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
  });

  it("tries every clip only once when the caller comes back later", async () => {
    await writeClip("a");
    await writeClip("b");
    db.getAudioSegmentsForRecovery.mockResolvedValue([
      segment("a", "failed"),
      segment("b", "failed"),
    ]);

    await saveUnsavedClips("session-1", null, sessionDir, { singleAttempt: true });

    const options = worker.completeAudioSegment.mock.calls.map((call) => call[4]);
    expect(options).toEqual([{ retryDelaysMs: [] }, { retryDelaysMs: [] }]);
  });

  it("keeps going after a clip still fails, trying the ones after it once each", async () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    for (const id of ids) await writeClip(id);
    db.getAudioSegmentsForRecovery.mockResolvedValue(ids.map((id) => segment(id, "failed")));
    worker.completeAudioSegment.mockRejectedValueOnce(new Error("storage down"));

    await expect(saveUnsavedClips("session-1", "run-1", sessionDir)).resolves.toBe(6);

    // The first four start together, before any has failed.
    const options = worker.completeAudioSegment.mock.calls.map((call) => call[4]);
    expect(options).toEqual([{}, {}, {}, {}, { retryDelaysMs: [] }, { retryDelaysMs: [] }]);
  });
});

describe("saveUnsavedClips when storage hangs", () => {
  it("stops waiting at the limit, and still saves every clip once storage answers", async () => {
    // More clips than are uploaded at once, all still `recording`.
    const ids = ["a", "b", "c", "d", "e", "f"];
    for (const id of ids) await writeClip(id);
    db.getAudioSegmentsForRecovery.mockResolvedValue([
      ...ids.map((id) => segment(id, "recording")),
      segment("no-file", "recording"),
    ]);
    const answers: (() => void)[] = [];
    worker.completeAudioSegment.mockImplementation(
      () => new Promise<void>((resolve) => answers.push(resolve)),
    );
    const limit = createSaveLimit({ idleMs: 20, maxMs: 1000 });

    await saveUnsavedClips("session-1", "run-1", sessionDir, { limit });

    expect(limit.signal.aborted).toBe(true);
    expect(worker.completeAudioSegment).toHaveBeenCalledTimes(4);
    // A clip without audio is settled before any upload can hold things up.
    expect(worker.discardAudioSegment).toHaveBeenCalledOnce();
    for (const id of ids) {
      expect(existsSync(path.join(sessionDir, "clips", `${id}.ogg`))).toBe(true);
    }

    // Another call leaves the clips being uploaded, or about to be, alone.
    await saveUnsavedClips("session-1", "run-1", sessionDir);
    expect(worker.completeAudioSegment).toHaveBeenCalledTimes(4);

    // Storage comes back: the clips not tried yet get their turn too, though
    // nobody waits for them any more.
    await vi.waitFor(() => {
      for (const answer of answers) answer();
      expect(worker.completeAudioSegment).toHaveBeenCalledTimes(6);
    });
    const tried = worker.completeAudioSegment.mock.calls.map((call) => call[3].segmentId);
    expect(tried.toSorted()).toEqual(ids);
  });

  it("waits for slow but healthy storage well past the idle limit", async () => {
    const ids = Array.from({ length: 24 }, (_, i) => `clip-${i}`);
    for (const id of ids) await writeClip(id);
    db.getAudioSegmentsForRecovery.mockResolvedValue(ids.map((id) => segment(id, "failed")));
    let saved = 0;
    worker.completeAudioSegment.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      saved++;
    });
    const limit = createSaveLimit({ idleMs: 200, maxMs: 10_000 });

    // Six rounds of four: 360ms or more in all.
    await saveUnsavedClips("session-1", "run-1", sessionDir, { limit });
    limit.stop();

    expect(limit.signal.aborted).toBe(false);
    expect(saved).toBe(24);
  });

  it("never discards a clip whose upload finishes while the database is read", async () => {
    // Its row was still `recording` when read; its file went with the upload.
    const skip = new Set(["finishing"]);
    db.getAudioSegmentsForRecovery.mockImplementation(async () => {
      skip.delete("finishing");
      return [segment("finishing", "recording")];
    });

    await saveUnsavedClips("session-1", "run-1", sessionDir, { skip });

    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
  });
});

describe("removeSavedClips", () => {
  it("keeps the clips that are the only copy of their audio", async () => {
    const failed = await writeClip("failed");
    const recording = await writeClip("recording");
    const ready = await writeClip("ready");
    const discarded = await writeClip("discarded");
    const orphan = await writeClip("orphan");
    db.getSegmentAudioStatuses.mockResolvedValue([
      { segmentId: "failed", audioStatus: "failed" },
      { segmentId: "recording", audioStatus: "recording" },
      { segmentId: "ready", audioStatus: "ready" },
      { segmentId: "discarded", audioStatus: "discarded" },
    ]);

    await removeSavedClips("session-1", sessionDir);

    expect(existsSync(failed)).toBe(true);
    expect(existsSync(recording)).toBe(true);
    expect(existsSync(ready)).toBe(false);
    expect(existsSync(discarded)).toBe(false);
    expect(existsSync(orphan)).toBe(false);
  });

  it("removes the session directory once every clip is saved", async () => {
    await writeClip("ready");
    db.getSegmentAudioStatuses.mockResolvedValue([{ segmentId: "ready", audioStatus: "ready" }]);

    await removeSavedClips("session-1", sessionDir);

    expect(existsSync(sessionDir)).toBe(false);
  });

  it("deletes nothing when the database can't say which clips are saved", async () => {
    const ready = await writeClip("ready");
    db.getSegmentAudioStatuses.mockRejectedValue(new Error("db down"));

    await removeSavedClips("session-1", sessionDir);

    expect(existsSync(ready)).toBe(true);
  });
});
