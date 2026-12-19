import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  markSegmentReady: vi.fn(),
  markSegmentAudioFailed: vi.fn(),
}));
const storage = vi.hoisted(() => ({ uploadFile: vi.fn() }));

vi.mock("@rainbot/db", () => db);
vi.mock("@rainbot/storage", () => ({
  audioObjectKey: (sessionId: string, segmentId: string, file: string) =>
    `audio/${sessionId}/${segmentId}${path.extname(file)}`,
  getAudioStorage: () => storage,
}));

const { completeAudioSegment } = await import("./pipeline.ts");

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
  db.markSegmentReady.mockResolvedValue(undefined);
  db.markSegmentAudioFailed.mockResolvedValue(undefined);
  storage.uploadFile.mockResolvedValue(undefined);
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

describe("completeAudioSegment", () => {
  it("rides out a storage outage of several attempts", async () => {
    failTimes(storage.uploadFile, 5);

    expect(await complete()).toBeUndefined();
    expect(storage.uploadFile).toHaveBeenCalledTimes(6);
    expect(db.markSegmentReady).toHaveBeenCalledWith(
      "session-1",
      "run-1",
      "seg-1",
      "2026-01-01T00:00:12.000Z",
    );
    expect(db.markSegmentAudioFailed).not.toHaveBeenCalled();
    expect(existsSync(clipPath)).toBe(false);
  });

  it("keeps the local file when storage stays down", async () => {
    storage.uploadFile.mockRejectedValue(new Error("storage down"));

    expect(await complete()).toEqual(new Error("storage down"));
    expect(db.markSegmentAudioFailed).toHaveBeenCalledOnce();
    // The lost clip's length is kept so the session page can report the gap.
    expect(db.markSegmentAudioFailed.mock.calls[0]![4]).toBe("2026-01-01T00:00:12.000Z");
    expect(db.markSegmentReady).not.toHaveBeenCalled();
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
    storage.uploadFile.mockRejectedValue(new Error("storage down"));

    await expect(
      completeAudioSegment("session-1", "run-1", clipPath, ref, { retryDelaysMs: [] }),
    ).rejects.toThrow("storage down");
    expect(storage.uploadFile).toHaveBeenCalledOnce();
  });
});
