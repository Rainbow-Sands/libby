import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { SplitTrackJob, TrackClip } from "@rainbot/db";

// The upload page turns down only files that surely hold no sound, so a file
// of an unknown kind reaches the worker, and the real ffmpeg decides. One it
// can't read becomes a gap, and the other players' tracks go on.

const db = vi.hoisted(() => ({
  getTrackSplitTarget: vi.fn(async (job: SplitTrackJob) => ({
    ...job,
    audioObjectKey: `${job.segmentId}.audio`,
    recordedAt: "2026-11-28T23:30:00.000Z",
    userId: "lyra",
    username: "Lyra",
  })),
  completeTrackSplit: vi.fn(async (_job: SplitTrackJob, _clips: TrackClip[]) => true),
  failTrackSplit: vi.fn(async (_job: SplitTrackJob, _message: string) => undefined),
}));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rainbot/db")>()),
  ...(await import("./testing/storage-mocks.ts")).storageDbMock,
  ...db,
}));

let folder: string;
const storage = {
  bucket: "audio",
  downloadFile: (key: string, file: string) => copyFile(path.join(folder, key), file),
  uploadFile: async () => undefined,
  deleteObjects: async () => [],
};
vi.mock("@rainbot/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rainbot/storage")>()),
  getAudioStorage: () => storage,
}));

vi.mock("./notify.ts", () => ({}));

const { splitTrackOne } = await import("./session-worker.ts");

const job = (segmentId: string) => ({ sessionId: "manual-1", runId: "run-1", segmentId });

beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "unreadable-track-"));
  // No format ffmpeg knows, and not text either.
  await writeFile(
    path.join(folder, "track-01.audio"),
    Buffer.from(Array.from({ length: 20_000 }, (_, index) => (index * 7) % 32)),
  );
  // A second of sound between two silences, under a name that says nothing.
  const tone = path.join(folder, "track-02.audio");
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=300:duration=3",
    "-af",
    "volume=0:enable='not(between(t,1,2))'",
    "-c:a",
    "flac",
    "-f",
    "flac",
    tone,
  ]);
});
afterAll(() => rm(folder, { recursive: true, force: true }));

it("makes a file only ffmpeg can tell is no recording a gap, and splits the others", async () => {
  await splitTrackOne("job-1", job("track-01"));
  await splitTrackOne("job-2", job("track-02"));

  expect(db.failTrackSplit.mock.calls.map(([failed]) => failed)).toEqual([job("track-01")]);
  expect(db.completeTrackSplit).toHaveBeenCalledTimes(1);
  const [split, clips] = db.completeTrackSplit.mock.calls[0]!;
  expect(split).toEqual(job("track-02"));
  expect(clips).toHaveLength(1);
});
