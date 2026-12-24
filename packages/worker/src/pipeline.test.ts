import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { UnsplitTrack } from "@rainbot/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getAudioSegmentRefs: vi.fn(),
  startSpeakerDetectionAgain: vi.fn(),
  listUnsplitTracks: vi.fn(async (): Promise<UnsplitTrack[]> => []),
  startFailedTranscriptionRetry: vi.fn(),
  startTranscriptRebuild: vi.fn(),
  startTranscriptRegeneration: vi.fn(),
  getMissedAudio: vi.fn(),
  countFailedTranscriptions: vi.fn(async () => 0),
  hasUnpublishedText: vi.fn(async () => false),
  getRecordingStoppedAt: vi.fn(),
  EMPTY_CLIP_MESSAGE: "empty",
  markSegmentReady: vi.fn(),
  markSegmentAudioFailed: vi.fn(),
  markSegmentDiscarded: vi.fn(),
  removeRecordedSegments: vi.fn(),
  listOrphanedAudioObject: vi.fn(),
  retryWorldUpdate: vi.fn(),
}));
const storage = vi.hoisted(() => ({
  uploadBytes: vi.fn(),
  deleteObjects: vi.fn(),
  findMissing: vi.fn(),
}));
const artifactStorage = vi.hoisted(() => ({
  isMissing: vi.fn(async (error: Error, _bucket?: string) => error.name === "NoSuchKey"),
}));
const artifacts = vi.hoisted(() => ({
  loadTranscriptArtifact: vi.fn(),
  ArtifactIntegrityError: class extends Error {},
}));

const audio = vi.hoisted(() => ({
  truncateClip: vi.fn(),
}));

// At once, as the clock stands still in these tests.
vi.mock("node:fs/promises", async (importOriginal) => {
  const { accessSync, readFileSync } = await import("node:fs");
  return {
    ...(await importOriginal<typeof import("node:fs/promises")>()),
    access: async (file: string) => accessSync(file),
    readFile: async (file: string) => readFileSync(file),
  };
});

vi.mock("@rainbot/db", async () => ({
  ...(await import("../../db/src/stored-error.ts")),
  ...db,
}));
vi.mock("./clip-cut.ts", () => audio);
vi.mock("@rainbot/storage", () => ({
  audioObjectKey: (sessionId: string, segmentId: string, file: string) =>
    `audio/${sessionId}/${segmentId}${path.extname(file).toLowerCase() || ".ogg"}`,
  audioObjectPrefix: (sessionId: string) => `audio/${sessionId}/`,
  getAudioStorage: () => storage,
  getArtifactStorage: () => artifactStorage,
  ...artifacts,
}));

const {
  CLIP_RETRY_DELAYS_MS,
  completeAudioSegment,
  findMissedAudio,
  removeAudioSegments,
  requestWorldUpdateRetry,
  requestTranscriptRegeneration,
} = await import("./pipeline.ts");

function failTimes(fn: ReturnType<typeof vi.fn>, times: number) {
  for (let i = 0; i < times; i++) fn.mockRejectedValueOnce(new Error(`blip ${i + 1}`));
  fn.mockResolvedValue(undefined);
}

const ref = {
  segmentId: "seg-1",
  audioFile: "clips/seg-1.ogg",
  timestamp: "2026-01-01T00:00:00.000Z",
  endedAt: "2026-01-01T00:00:12.000Z",
  userId: "user-1",
};

let dir: string;
let clipPath: string;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  db.getRecordingStoppedAt.mockResolvedValue(null);
  audio.truncateClip.mockResolvedValue("cut");
  db.markSegmentReady.mockResolvedValue("queued");
  storage.deleteObjects.mockResolvedValue([]);
  db.markSegmentAudioFailed.mockResolvedValue(undefined);
  db.listOrphanedAudioObject.mockResolvedValue(undefined);
  storage.uploadBytes.mockResolvedValue(undefined);
  dir = await mkdtemp(path.join(tmpdir(), "pipeline-test-"));
  clipPath = path.join(dir, "seg-1.ogg");
  await writeFile(clipPath, "audio");
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

async function complete(): Promise<unknown> {
  const result = completeAudioSegment("session-1", "run-1", clipPath, ref).then(
    () => undefined,
    (error: unknown) => error,
  );
  await vi.runAllTimersAsync();
  return result;
}

describe("a clip still being recorded when an admin stopped its session", () => {
  const unusable = () => path.join(dir, "..", "unusable");
  const stop = (time: string) => db.getRecordingStoppedAt.mockResolvedValue(new Date(time));

  it("is cut at the stop before anything is uploaded", async () => {
    stop("2026-01-01T00:00:05.000Z");
    audio.truncateClip.mockImplementation(async () => {
      expect(storage.uploadBytes).not.toHaveBeenCalled();
      return "cut";
    });
    expect(await complete()).toBeUndefined();
    expect(audio.truncateClip).toHaveBeenCalledExactlyOnceWith(clipPath, 5, unusable());
    expect(storage.uploadBytes).toHaveBeenCalledOnce();
    const endedAt = "2026-01-01T00:00:05.000Z";
    expect(db.markSegmentReady).toHaveBeenCalledWith("session-1", "run-1", "seg-1", endedAt);
  });

  it("is cut when a crash left its end unknown", async () => {
    stop("2026-01-01T00:00:05.000Z");
    await completeAudioSegment("session-1", "run-1", clipPath, { ...ref, endedAt: undefined });
    expect(audio.truncateClip).toHaveBeenCalledOnce();
    expect(db.markSegmentReady).toHaveBeenCalledWith("session-1", "run-1", "seg-1", undefined);
  });

  it("is left whole when it ended before the stop", async () => {
    stop("2026-01-01T00:00:12.001Z");
    expect(await complete()).toBeUndefined();
    expect(audio.truncateClip).not.toHaveBeenCalled();
    expect(storage.uploadBytes).toHaveBeenCalledOnce();
  });

  it("is cut when its row says it ended at the stop, which is no sign that it was cut", async () => {
    stop(ref.endedAt);
    expect(await complete()).toBeUndefined();
    expect(audio.truncateClip).toHaveBeenCalledExactlyOnceWith(clipPath, 12, unusable());
  });

  it("is deleted when nothing before the stop can be read, so nothing said after the stop is kept", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    stop("2026-01-01T00:00:05.000Z");
    audio.truncateClip.mockResolvedValue("unreadable");
    expect(await complete()).toBeUndefined();
    expect(audio.truncateClip).toHaveBeenCalledOnce();
    expect(storage.uploadBytes).not.toHaveBeenCalled();
    expect(db.markSegmentAudioFailed).toHaveBeenCalledWith("session-1", "run-1", "seg-1", "empty");
    expect(existsSync(clipPath)).toBe(false);
    expect(console.error).toHaveBeenCalledOnce();
  });

  it.each([
    ["it can't be cut", () => audio.truncateClip.mockRejectedValue(new Error("ENOSPC"))],
    [
      "nobody can say when that was",
      () => db.getRecordingStoppedAt.mockRejectedValue(new Error("database down")),
    ],
  ])("is kept for later and not uploaded when %s", async (_why, fail) => {
    stop("2026-01-01T00:00:05.000Z");
    fail();
    expect(await complete()).toBeInstanceOf(Error);
    expect(storage.uploadBytes).not.toHaveBeenCalled();
    expect(db.markSegmentReady).not.toHaveBeenCalled();
    expect(existsSync(clipPath)).toBe(true);
  });

  it("is cut and saved by a later pass, once the disk has room again", async () => {
    stop("2026-01-01T00:00:05.000Z");
    const again = { retryDelaysMs: [], alreadyFailed: true };
    const pass = () => completeAudioSegment("session-1", "run-1", clipPath, ref, again);
    audio.truncateClip.mockRejectedValueOnce(new Error("ENOSPC"));
    await expect(pass()).rejects.toThrow("ENOSPC");
    expect(existsSync(clipPath)).toBe(true);
    expect(storage.uploadBytes).not.toHaveBeenCalled();

    audio.truncateClip.mockResolvedValue("cut");
    await pass();
    expect(audio.truncateClip).toHaveBeenLastCalledWith(clipPath, 5, unusable());
    const endedAt = "2026-01-01T00:00:05.000Z";
    expect(db.markSegmentReady).toHaveBeenCalledWith("session-1", "run-1", "seg-1", endedAt);
    expect(existsSync(clipPath)).toBe(false);
  });

  it("is discarded when nothing came before the stop", async () => {
    stop("2026-01-01T00:00:00.100Z");
    audio.truncateClip.mockResolvedValue("nothing");
    expect(await complete()).toBeUndefined();
    expect(storage.uploadBytes).not.toHaveBeenCalled();
    expect(db.markSegmentAudioFailed).not.toHaveBeenCalled();
    expect(db.markSegmentDiscarded).toHaveBeenCalledWith(
      "session-1",
      "run-1",
      "seg-1",
      "Nothing in this clip was said before its session was stopped",
    );
    expect(existsSync(clipPath)).toBe(false);
  });
});

describe("a clip deleted while its cut is being retried", () => {
  it("is not tried again", async () => {
    db.getRecordingStoppedAt.mockResolvedValue(new Date("2026-01-01T00:00:05.000Z"));
    audio.truncateClip.mockRejectedValue(new Error("ENOSPC"));
    const saving = completeAudioSegment("session-1", "run-1", clipPath, ref).catch(
      () => "given up",
    );
    await vi.advanceTimersByTimeAsync(16_000);
    const tries = audio.truncateClip.mock.calls.length;
    await rm(clipPath);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await Promise.race([saving, Promise.resolve("still trying")])).toBe("given up");
    expect(audio.truncateClip).toHaveBeenCalledTimes(tries);
  });
});

describe("a clip deleted while its upload is being retried", () => {
  it("is not tried again, and is given up within about a second", async () => {
    storage.uploadBytes.mockRejectedValue(new Error("storage down"));
    const upload = completeAudioSegment("session-1", "run-1", clipPath, ref).catch(
      () => "given up",
    );
    // Into the wait of 15 seconds.
    await vi.advanceTimersByTimeAsync(16_000);
    const tries = storage.uploadBytes.mock.calls.length;
    await rm(clipPath);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await Promise.race([upload, Promise.resolve("still trying")])).toBe("given up");
    expect(storage.uploadBytes).toHaveBeenCalledTimes(tries);
  });
});

describe("a clip on a disk that doesn't answer", () => {
  it("is touched only through what the caller runs its work with, and tried again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.getRecordingStoppedAt.mockResolvedValue(new Date("2026-01-01T00:00:05.000Z"));
    let silent = true;
    const asked: string[] = [];
    const onDisk = async <T>(file: string, work: () => Promise<T>): Promise<T> => {
      asked.push(file);
      if (silent) throw new Error("no answer");
      return work();
    };
    const saving = completeAudioSegment("session-1", "run-1", clipPath, ref, { onDisk });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(audio.truncateClip).not.toHaveBeenCalled();
    silent = false;
    await vi.advanceTimersByTimeAsync(5_000);
    await saving;
    expect(storage.uploadBytes).toHaveBeenCalledOnce();
    expect(new Set(asked)).toEqual(new Set([clipPath]));
    expect(existsSync(clipPath)).toBe(false);
  });
});

describe("removeAudioSegments", () => {
  it("deletes the stored audio, or leaves it to the sweep", async () => {
    db.removeRecordedSegments.mockResolvedValue(["audio/a.ogg"]);
    await removeAudioSegments("session-1", ["a"], "a stranger");
    const [removed] = db.removeRecordedSegments.mock.calls.map((call) => call[1]);
    expect(removed).toEqual([{ segmentId: "a", audioObjectKey: expect.stringMatching(/a\.ogg$/) }]);
    expect(storage.deleteObjects).toHaveBeenCalledExactlyOnceWith(["audio/a.ogg"]);

    vi.spyOn(console, "error").mockImplementation(() => undefined);
    storage.deleteObjects.mockRejectedValue(new Error("storage down"));
    await expect(removeAudioSegments("session-1", ["a"], "a stranger")).resolves.toBeUndefined();
  });
});

describe("completeAudioSegment", () => {
  it("rides out a storage outage of several attempts", async () => {
    failTimes(storage.uploadBytes, 5);

    expect(await complete()).toBeUndefined();
    expect(storage.uploadBytes).toHaveBeenCalledTimes(6);
    expect(db.markSegmentReady).toHaveBeenCalledWith(
      "session-1",
      "run-1",
      "seg-1",
      "2026-01-01T00:00:12.000Z",
    );
    expect(db.markSegmentAudioFailed).not.toHaveBeenCalled();
    expect(existsSync(clipPath)).toBe(false);
  });

  it("keeps the upload of a clip that was saved, late or not", async () => {
    for (const saved of ["queued", "saved"]) {
      await writeFile(clipPath, "audio");
      db.markSegmentReady.mockResolvedValueOnce(saved);

      await expect(completeAudioSegment("session-1", "run-1", clipPath, ref)).resolves.toBe(saved);
      expect(existsSync(clipPath)).toBe(false);
    }
    expect(storage.deleteObjects).not.toHaveBeenCalled();
  });

  it("deletes the upload and the local file of a clip refused for good", async () => {
    db.markSegmentReady.mockResolvedValue("refused");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(completeAudioSegment("session-1", "run-1", clipPath, ref)).resolves.toBe(
      "refused",
    );

    expect(storage.deleteObjects).toHaveBeenCalledExactlyOnceWith(["audio/session-1/seg-1.ogg"]);
    expect(db.listOrphanedAudioObject).not.toHaveBeenCalled();
    expect(existsSync(clipPath)).toBe(false);
    expect(db.markSegmentAudioFailed).not.toHaveBeenCalled();
  });

  it("still deletes the local file of a refused clip when storage won't delete its upload", async () => {
    db.markSegmentReady.mockResolvedValue("refused");
    storage.deleteObjects.mockRejectedValue(new Error("storage down"));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    // orphaned_objects lists the upload, so the worker's sweep removes it later.
    await expect(completeAudioSegment("session-1", "run-1", clipPath, ref)).resolves.toBe(
      "refused",
    );
    expect(existsSync(clipPath)).toBe(false);
    expect(db.listOrphanedAudioObject).toHaveBeenCalledExactlyOnceWith("audio/session-1/seg-1.ogg");
  });

  it("lists a refused upload storage kept, for the orphan sweep", async () => {
    db.markSegmentReady.mockResolvedValue("refused");
    storage.deleteObjects.mockResolvedValue(["audio/session-1/seg-1.ogg"]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await completeAudioSegment("session-1", "run-1", clipPath, ref);

    expect(db.listOrphanedAudioObject).toHaveBeenCalledExactlyOnceWith("audio/session-1/seg-1.ogg");
  });

  it("keeps the local file when storage stays down", async () => {
    storage.uploadBytes.mockRejectedValue(new Error("storage down"));

    expect(await complete()).toEqual(new Error("storage down"));
    expect(db.markSegmentAudioFailed).toHaveBeenCalledOnce();
    // The lost clip's length is kept so the session page can report the gap.
    expect(db.markSegmentAudioFailed.mock.calls[0]![4]).toBe("2026-01-01T00:00:12.000Z");
    expect(db.markSegmentReady).not.toHaveBeenCalled();
    expect(existsSync(clipPath)).toBe(true);
  });

  it("stores what the database said about a clip it couldn't mark ready", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.markSegmentReady.mockRejectedValue(
      new Error("Failed query: … params: a secret", {
        cause: Object.assign(new Error("permission denied for table job"), {
          code: "42501",
          severity: "ERROR",
        }),
      }),
    );

    await complete();
    expect(db.markSegmentAudioFailed.mock.calls[0]![3]).toBe(
      "Database error: permission denied for table job (42501)",
    );
  });

  it("writes nothing when a clip already on record as failed fails again", async () => {
    storage.uploadBytes.mockRejectedValue(new Error("storage down"));

    await expect(
      completeAudioSegment("session-1", "run-1", clipPath, ref, {
        retryDelaysMs: [],
        alreadyFailed: true,
      }),
    ).rejects.toThrow("storage down");
    expect(db.markSegmentAudioFailed).not.toHaveBeenCalled();
    expect(existsSync(clipPath)).toBe(true);
  });

  it("retries marking the clip ready after a database blip", async () => {
    failTimes(db.markSegmentReady, 2);

    expect(await complete()).toBeUndefined();
    expect(db.markSegmentReady).toHaveBeenCalledTimes(3);
    expect(db.markSegmentAudioFailed).not.toHaveBeenCalled();
    expect(existsSync(clipPath)).toBe(false);
  });

  it("keeps the file when the database is down, even if marking it failed also fails", async () => {
    db.markSegmentReady.mockRejectedValue(new Error("db down"));
    db.markSegmentAudioFailed.mockRejectedValue(new Error("db still down"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(await complete()).toEqual(new Error("db down"));
    expect(existsSync(clipPath)).toBe(true);
  });

  it("makes one attempt when given no retry delays", async () => {
    storage.uploadBytes.mockRejectedValue(new Error("storage down"));

    await expect(
      completeAudioSegment("session-1", "run-1", clipPath, ref, { retryDelaysMs: [] }),
    ).rejects.toThrow("storage down");
    expect(storage.uploadBytes).toHaveBeenCalledOnce();
  });

  it.each([
    ["clip.mp3", "audio/mpeg", ".mp3"],
    ["clip.WAV", "audio/wav", ".wav"],
    ["clip.m4a", "audio/mp4", ".m4a"],
    ["clip.mp4", "audio/mp4", ".mp4"],
    ["clip.webm", "audio/webm", ".webm"],
    ["clip.flac", "audio/flac", ".flac"],
    ["clip.ogg", "audio/ogg", ".ogg"],
    ["clip", "audio/ogg", ".ogg"],
  ])("uploads %s as %s under the clip's object key", async (audioFile, contentType, extension) => {
    await completeAudioSegment("session-1", "run-1", clipPath, { ...ref, audioFile });

    expect(storage.uploadBytes).toHaveBeenCalledWith(
      `audio/session-1/seg-1${extension}`,
      Buffer.from("audio"),
      contentType,
    );
  });

  it("waits out each backoff delay before trying again", async () => {
    storage.uploadBytes.mockRejectedValue(new Error("storage down"));
    const result = completeAudioSegment("session-1", "run-1", clipPath, ref).catch(
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(storage.uploadBytes).toHaveBeenCalledTimes(1);
    let attempts = 1;
    for (const delay of CLIP_RETRY_DELAYS_MS) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(storage.uploadBytes).toHaveBeenCalledTimes(attempts);
      await vi.advanceTimersByTimeAsync(1);
      expect(storage.uploadBytes).toHaveBeenCalledTimes(++attempts);
    }

    expect(await result).toEqual(new Error("storage down"));
    expect(attempts).toBe(CLIP_RETRY_DELAYS_MS.length + 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up after about a minute of retries by default", () => {
    const total = CLIP_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0);
    expect(total).toBeGreaterThanOrEqual(55_000);
    expect(total).toBeLessThanOrEqual(65_000);
  });

  it("doesn't start over on storage that takes minutes to fail", async () => {
    storage.uploadBytes.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 6 * 60_000));
      throw new Error("timed out");
    });

    expect(await complete()).toEqual(new Error("timed out"));

    expect(storage.uploadBytes).toHaveBeenCalledOnce();
    expect(existsSync(clipPath)).toBe(true);
  });

  it("gives the database its own retries after a slow upload", async () => {
    failTimes(storage.uploadBytes, 6);
    failTimes(db.markSegmentReady, 6);

    expect(await complete()).toBeUndefined();
    expect(storage.uploadBytes).toHaveBeenCalledTimes(7);
    expect(db.markSegmentReady).toHaveBeenCalledTimes(7);
    expect(existsSync(clipPath)).toBe(false);
  });

  it("never marks a clip ready whose upload failed", async () => {
    storage.uploadBytes.mockRejectedValue(new Error("storage down"));

    await complete();

    expect(db.markSegmentReady).not.toHaveBeenCalled();
    expect(db.markSegmentAudioFailed).toHaveBeenCalledWith(
      "session-1",
      "run-1",
      "seg-1",
      expect.stringContaining("storage down"),
      "2026-01-01T00:00:12.000Z",
    );
  });

  it("records the last error when the upload throws something other than an Error", async () => {
    storage.uploadBytes.mockRejectedValue("bucket missing");

    expect(await complete()).toBe("bucket missing");
    expect(db.markSegmentAudioFailed.mock.calls[0]![3]).toBe("bucket missing");
  });

  it("still succeeds when the local file goes meanwhile", async () => {
    storage.uploadBytes.mockImplementation(() => rm(clipPath));

    expect(await complete()).toBeUndefined();
    expect(db.markSegmentReady).toHaveBeenCalledOnce();
  });
});

describe("requestWorldUpdateRetry", () => {
  it("passes on what the retry did", async () => {
    db.retryWorldUpdate.mockResolvedValue({ kind: "later-sessions" });

    await expect(requestWorldUpdateRetry("session-1")).resolves.toEqual({
      kind: "later-sessions",
    });
    expect(db.retryWorldUpdate).toHaveBeenCalledWith("session-1");
  });
});

describe("findMissedAudio", () => {
  const audioObjectKeys = ["audio/s1/1.ogg", "audio/s1/2.ogg"];

  it("refuses only when storage still has none of it", async () => {
    db.getMissedAudio.mockResolvedValue({ what: "clips", audioObjectKeys });
    storage.findMissing.mockResolvedValue(audioObjectKeys);
    expect(await findMissedAudio("s1")).toBe("clips");
    expect(storage.findMissing).toHaveBeenCalledWith("audio/s1/", audioObjectKeys, 10_000);
    storage.findMissing.mockResolvedValue(audioObjectKeys.slice(1));
    expect(await findMissedAudio("s1")).toBeNull();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    storage.findMissing.mockRejectedValue(new Error("ECONNREFUSED"));
    expect(await findMissedAudio("s1")).toBeNull();
  });

  it("asks nothing when a run can help anyway", async () => {
    db.getMissedAudio.mockResolvedValue(null);
    expect(await findMissedAudio("s1")).toBeNull();
    expect(storage.findMissing).not.toHaveBeenCalled();
  });
});

describe("requestTranscriptRegeneration", () => {
  beforeEach(() => {
    db.startSpeakerDetectionAgain.mockResolvedValue("detecting-run");
    db.startTranscriptRegeneration.mockResolvedValue("transcribing-run");
  });

  it("transcribes the clips there are", async () => {
    db.getAudioSegmentRefs.mockResolvedValue([ref]);
    await expect(requestTranscriptRegeneration("s1")).resolves.toBe("started");
    expect(db.startTranscriptRegeneration).toHaveBeenCalledWith("s1", [ref]);
    expect(db.startSpeakerDetectionAgain).not.toHaveBeenCalled();
  });

  it("cuts the tracks that were never cut, and keeps the clips there are", async () => {
    db.listUnsplitTracks.mockResolvedValueOnce([
      { audioObjectKey: "audio/s1/t.ogg", gone: false, breaks: false },
    ]);
    db.startFailedTranscriptionRetry.mockResolvedValue("splitting-run");
    db.startTranscriptRegeneration.mockClear();
    await expect(requestTranscriptRegeneration("s1")).resolves.toBe("started");
    expect(db.startFailedTranscriptionRetry).toHaveBeenCalledWith("s1");
    expect(db.startTranscriptRegeneration).not.toHaveBeenCalled();
  });

  it("finds the voices again when there are none", async () => {
    db.getAudioSegmentRefs.mockResolvedValue([]);
    await expect(requestTranscriptRegeneration("s1")).resolves.toBe("started");
    expect(db.startTranscriptRegeneration).not.toHaveBeenCalled();

    // Not a recording of the table: refused as before.
    db.startSpeakerDetectionAgain.mockResolvedValue(null);
    await requestTranscriptRegeneration("s1");
    expect(db.startTranscriptRegeneration).toHaveBeenCalledWith("s1", []);
  });

  describe("of a session with a transcript", () => {
    const refs = [1, 2].map((n) => ({ segmentId: `${n}`, audioObjectKey: `audio/s1/${n}.ogg` }));
    const transcript = { id: "t1", kind: "transcript", bucket: "older-artifacts" } as never;
    const missingFile = Object.assign(new Error("no such key"), { name: "NoSuchKey" });
    beforeEach(() => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      db.getAudioSegmentRefs.mockResolvedValue(refs);
      db.startTranscriptRebuild.mockResolvedValue({ kind: "started", runId: "rebuild" });
      storage.findMissing.mockResolvedValue(["audio/s1/2.ogg"]);
      artifacts.loadTranscriptArtifact.mockResolvedValue({ version: 1, segments: [] });
    });

    it("starts nothing while any audio is missing, and asks again each time", async () => {
      await expect(requestTranscriptRegeneration("s1", transcript)).resolves.toBe("audio-missing");
      expect(storage.findMissing).toHaveBeenCalledWith(
        "audio/s1/",
        ["audio/s1/1.ogg", "audio/s1/2.ogg"],
        10_000,
      );
      expect(db.startTranscriptRegeneration).not.toHaveBeenCalled();
      expect(db.startTranscriptRebuild).not.toHaveBeenCalled();

      storage.findMissing.mockResolvedValue([]);
      await expect(requestTranscriptRegeneration("s1", transcript)).resolves.toBe("started");
      expect(db.startTranscriptRegeneration).toHaveBeenCalledWith("s1", refs);
    });

    it("refuses nothing when the storage can't say", async () => {
      storage.findMissing.mockRejectedValue(new Error("ECONNREFUSED"));
      await expect(requestTranscriptRegeneration("s1", transcript)).resolves.toBe("started");
      expect(db.startTranscriptRegeneration).toHaveBeenCalledWith("s1", refs);
    });

    it.each([
      ["damaged", new artifacts.ArtifactIntegrityError("checksum")],
      ["missing", missingFile],
    ])("puts it together again from the clips' text when its file is %s", async (_, error) => {
      artifacts.loadTranscriptArtifact.mockRejectedValue(error);
      await expect(requestTranscriptRegeneration("s1", transcript)).resolves.toBe("started");
      expect(db.startTranscriptRebuild).toHaveBeenCalledWith("s1", ["audio/s1/2.ogg"]);
      expect(db.startTranscriptRegeneration).not.toHaveBeenCalled();

      // What some clips said was only in the lost file.
      db.startTranscriptRebuild.mockResolvedValue({ kind: "text-lost" });
      await expect(requestTranscriptRegeneration("s1", transcript)).resolves.toBe(
        "transcript-lost",
      );
      expect(db.startTranscriptRegeneration).not.toHaveBeenCalled();

      // The clips without text still have their audio.
      db.startTranscriptRebuild.mockResolvedValue({ kind: "needs-transcribing" });
      await expect(requestTranscriptRegeneration("s1", transcript)).resolves.toBe("started");
      expect(db.startTranscriptRegeneration).toHaveBeenCalledWith("s1", refs);
    });

    it("puts text that was never published into it, though audio is missing", async () => {
      db.hasUnpublishedText.mockResolvedValue(true);
      db.countFailedTranscriptions.mockResolvedValue(1);
      await expect(requestTranscriptRegeneration("s1", transcript)).resolves.toBe("started");
      expect(db.startFailedTranscriptionRetry).toHaveBeenCalledWith("s1");
      expect(db.startTranscriptRebuild).not.toHaveBeenCalled();

      // Every clip has its text, so there is nothing to transcribe.
      db.countFailedTranscriptions.mockResolvedValue(0);
      await expect(requestTranscriptRegeneration("s1", transcript)).resolves.toBe("started");
      expect(db.startTranscriptRebuild).toHaveBeenCalledWith("s1", ["audio/s1/2.ogg"]);
      for (const kind of ["text-lost", "needs-transcribing"]) {
        db.startTranscriptRebuild.mockResolvedValue({ kind });
        await expect(requestTranscriptRegeneration("s1", transcript)).resolves.toBe(
          "audio-missing",
        );
      }
      expect(db.startTranscriptRegeneration).not.toHaveBeenCalled();
    });

    it("cuts a player's track that was gone only once it is back", async () => {
      storage.findMissing.mockImplementation(async (_prefix: string, keys: string[]) =>
        keys.filter((key) => key === "audio/s1/track.ogg"),
      );
      const gone = [{ audioObjectKey: "audio/s1/track.ogg", gone: true, breaks: false }];
      db.listUnsplitTracks.mockResolvedValueOnce(gone);
      await requestTranscriptRegeneration("s1", transcript);
      expect(db.startTranscriptRegeneration).toHaveBeenCalledWith("s1", refs);
      expect(db.startFailedTranscriptionRetry).not.toHaveBeenCalled();

      storage.findMissing.mockResolvedValue([]);
      db.listUnsplitTracks.mockResolvedValueOnce(gone);
      await expect(requestTranscriptRegeneration("s1", transcript)).resolves.toBe("started");
      expect(db.startFailedTranscriptionRetry).toHaveBeenCalledWith("s1");
    });

    // The transcript may be in another bucket than new ones are saved in, and
    // that one being away doesn't make the transcript lost.
    it("asks for the bucket the transcript is in before it takes it for lost", async () => {
      artifacts.loadTranscriptArtifact.mockRejectedValue(missingFile);
      artifactStorage.isMissing.mockImplementation(async (_, bucket) => bucket === undefined);
      await expect(requestTranscriptRegeneration("s1", transcript)).resolves.toBe("audio-missing");
      expect(artifactStorage.isMissing).toHaveBeenCalledWith(
        missingFile,
        "older-artifacts",
        expect.any(AbortSignal),
      );
      expect(db.startTranscriptRebuild).not.toHaveBeenCalled();
    });

    it("transcribes a finished session again without a track that breaks ffmpeg", async () => {
      storage.findMissing.mockResolvedValue([]);
      const breaking = { audioObjectKey: "audio/s1/track.webm", gone: false, breaks: true };
      db.listUnsplitTracks.mockResolvedValue([breaking]);
      await requestTranscriptRegeneration("s1", transcript);
      expect(db.startTranscriptRegeneration).toHaveBeenCalledWith("s1", refs);
      expect(db.startFailedTranscriptionRetry).not.toHaveBeenCalled();

      // One that never finished has nothing to lose by another try.
      await requestTranscriptRegeneration("s1");
      expect(db.startFailedTranscriptionRetry).toHaveBeenCalledWith("s1");
      db.listUnsplitTracks.mockResolvedValue([]);
    });

    it("doesn't take a transcript it can't get to for a lost one", async () => {
      artifacts.loadTranscriptArtifact.mockRejectedValue(new Error("ECONNREFUSED"));
      await expect(requestTranscriptRegeneration("s1", transcript)).resolves.toBe("audio-missing");
    });
  });
});
