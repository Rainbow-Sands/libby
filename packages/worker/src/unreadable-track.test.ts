import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { SPLIT_TRACK_RETRIES, type SplitTrackJob, type TrackClip } from "@rainbot/db";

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
  requeueTrackOverTime: vi.fn(async () => false),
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

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => vi.unstubAllEnvs());

// ffmpeg 5.1.9, the worker's, plays the first, waits for more of the second
// forever, and crashes on the third. Newer versions refuse some by themselves.
const HLS = "#EXTM3U\n#\x01\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\n$FILE\n";
it.each([
  ["that plays another file", `${HLS}#EXT-X-ENDLIST\n`],
  ["that never ends", HLS],
  ["that names itself", "ffconcat version 1.0\n#\x01\nfile original.audio\n"],
])("makes a list %s and looks like no text a gap at once", async (_what, list) => {
  const other = path.join(folder, "other.mp3");
  await promisify(execFile)("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-i",
    path.join(folder, "track-02.audio"),
    other,
  ]);
  await writeFile(path.join(folder, "track-03.audio"), list.replace("$FILE", other));
  await splitTrackOne("job-3", job("track-03"));
  await splitTrackOne("job-2", job("track-02"));
  expect(db.failTrackSplit.mock.calls.map(([failed]) => failed)).toEqual([job("track-03")]);
  expect(db.completeTrackSplit.mock.calls.map(([split]) => split)).toEqual([job("track-02")]);
});

it("gives up only a file that crashes ffmpeg every time, and splits the others", async () => {
  // The real ffmpeg, except that it crashes on one file.
  await writeFile(path.join(folder, "track-04.audio"), "CRASH");
  const bin = path.join(folder, "bin");
  await mkdir(bin);
  const real = `PATH='${process.env.PATH}'`;
  const script = `#!/bin/sh
[ -e '${folder}/broken' ] && kill -SEGV $$
for arg; do case $arg in */original.audio) grep -q ^CRASH "$arg" && kill -SEGV $$;; esac; done
${real} exec ffmpeg "$@"
`;
  await writeFile(path.join(bin, "ffmpeg"), script, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);

  for (let retry = 0; retry < SPLIT_TRACK_RETRIES; retry++) {
    await expect(splitTrackOne("job-4", job("track-04"), undefined, retry)).rejects.toThrow(
      "crashed",
    );
  }
  expect(db.failTrackSplit).not.toHaveBeenCalled();
  await splitTrackOne("job-4", job("track-04"), undefined, SPLIT_TRACK_RETRIES);
  await splitTrackOne("job-2", job("track-02"));
  expect(db.failTrackSplit.mock.calls.map(([failed]) => failed)).toEqual([job("track-04")]);
  expect(db.completeTrackSplit.mock.calls.map(([split]) => split)).toEqual([job("track-02")]);

  // An ffmpeg that crashes on everything costs no track, whatever the file.
  vi.clearAllMocks();
  await writeFile(path.join(folder, "broken"), "");
  for (const track of ["track-02", "track-04"]) {
    const last = splitTrackOne("job-5", job(track), undefined, SPLIT_TRACK_RETRIES);
    await expect(last).rejects.toThrow("nor does it convert a good file");
  }
  expect(db.failTrackSplit).not.toHaveBeenCalled();
});

it.each([
  ["flac", 60],
  ["webm", 300],
  ["matroska", 300],
])("makes a %s cut off after %i bytes a gap at once", async (format, bytes) => {
  const whole = path.join(folder, "whole");
  const args = ["-v", "error", "-y", "-i", path.join(folder, "track-02.audio"), "-f", format];
  await promisify(execFile)("ffmpeg", [...args, whole]);
  await writeFile(path.join(folder, "track-05.audio"), (await readFile(whole)).subarray(0, bytes));
  await splitTrackOne("job-6", job("track-05"));
  expect(db.failTrackSplit).toHaveBeenCalledExactlyOnceWith(job("track-05"), expect.any(String));
});

it("makes a file only ffmpeg can tell is no recording a gap, and splits the others", async () => {
  await splitTrackOne("job-1", job("track-01"));
  await splitTrackOne("job-2", job("track-02"));

  expect(db.failTrackSplit.mock.calls.map(([failed]) => failed)).toEqual([job("track-01")]);
  expect(db.completeTrackSplit).toHaveBeenCalledTimes(1);
  const [split, clips] = db.completeTrackSplit.mock.calls[0]!;
  expect(split).toEqual(job("track-02"));
  expect(clips).toHaveLength(1);
});
