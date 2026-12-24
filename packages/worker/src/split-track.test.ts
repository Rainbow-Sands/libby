import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SplitTrackJob, TrackClip, TrackSplitTarget } from "@rainbot/db";

// Splitting a per-player track: the clips are dated from where their speech
// starts in the track, so players' lines interleave in the order said.

const db = vi.hoisted(() => ({
  target: null as TrackSplitTarget | null,
  getTrackSplitTarget: vi.fn(async () => db.target),
  completeTrackSplit: vi.fn(async (_job: SplitTrackJob, _clips: TrackClip[]) => true),
}));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rainbot/db")>()),
  ...(await import("./testing/storage-mocks.ts")).storageDbMock,
  ...db,
}));

const storage = vi.hoisted(() => ({
  downloadFile: vi.fn(async (_key: string, file: string) => {
    const { writeFile: write } = await import("node:fs/promises");
    await write(file, "flac");
  }),
  uploadFile: vi.fn(async () => undefined),
  deleteObjects: vi.fn(async () => []),
  isMissing: vi.fn(async (error: Error) => error.name === "NoSuchKey"),
}));
vi.mock("@rainbot/storage", async () => ({
  ...(await import("./testing/storage-mocks.ts")).storageMock,
  getAudioStorage: () => storage,
  audioObjectKey: (sessionId: string, segmentId: string) => `audio/${sessionId}/${segmentId}.ogg`,
}));

// Three minutes of 16 kHz WAV, with speech at 31-32 s and 55.6-58.5 s.
const audio = vi.hoisted(() => ({
  silenceLog: "",
  measurable: true,
  sound: Buffer.alloc(2),
  toWav: vi.fn(async (_input: string, wav: string) => {
    const { writeFile: write } = await import("node:fs/promises");
    const header = Buffer.alloc(44);
    if (audio.measurable) {
      header.writeUInt32LE(16, 16);
      header.write("data", 36, "latin1");
    }
    await write(wav, Buffer.concat([header, Buffer.alloc(180 * 32_000, audio.sound)]));
  }),
  ffmpeg: vi.fn(async () => audio.silenceLog),
  cutClip: vi.fn(async (_wav: string, _clip: unknown, file: string) => {
    const { writeFile: write } = await import("node:fs/promises");
    await write(file, "opus");
  }),
}));
vi.mock("./clip-audio.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./clip-audio.ts")>()),
  toWav: audio.toWav,
  ffmpeg: audio.ffmpeg,
  cutClip: audio.cutClip,
}));

const measuring = vi.hoisted(() => ({ measureBlocks: vi.fn() }));
vi.mock("./silence.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./silence.ts")>();
  measuring.measureBlocks.mockImplementation(actual.measureBlocks);
  return { ...actual, measureBlocks: measuring.measureBlocks };
});

const { findTrackClips, splitTrack } = await import("./split-track.ts");
const { FfmpegStepError, TrackGoneError, UnrecoverableTaskError } = await import("./errors.ts");
const { FfmpegError } = await import("./clip-audio.ts");

const JOB: SplitTrackJob = { sessionId: "manual-1", runId: "run-1", segmentId: "track-02" };

beforeEach(() => {
  vi.clearAllMocks();
  audio.measurable = true;
  audio.sound = Buffer.alloc(2);
  db.target = {
    ...JOB,
    audioObjectKey: "audio/manual-1/track-02.flac",
    recordedAt: "2026-11-28T23:30:00.000Z",
    userId: "lyra",
    username: "Lyra",
  };
  audio.silenceLog = [
    "silence_start: 0",
    "silence_end: 31.066 | silence_duration: 31.066",
    "silence_start: 32.054",
    "silence_end: 55.604 | silence_duration: 23.55",
    "silence_start: 58.5",
    "silence_end: 180 | silence_duration: 121.5",
  ].join("\n");
});

// What silencedetect logs for one line, and for lines of 20 seconds each, padding included.
const between = (start: number, end: number) =>
  `silence_start: 0\nsilence_end: ${start}\nsilence_start: ${end}`;
const lines = (count: number) =>
  Array.from(
    { length: count },
    (_, i) => `silence_start: ${i ? i * 25 - 5 : 0}\nsilence_end: ${i * 25 + 0.5}`,
  ).join("\n") + `\nsilence_start: ${count * 25 - 5}`;

describe("splitTrack", () => {
  it("cuts a clip per line, dated by where its audio starts in the track", async () => {
    await splitTrack(JOB);

    expect(audio.cutClip).toHaveBeenCalledTimes(2);
    const [job, clips] = db.completeTrackSplit.mock.calls[0]!;
    expect(job).toEqual(JOB);
    expect(clips).toEqual([
      {
        segmentId: "track-02-00001",
        audioObjectKey: "audio/manual-1/track-02-00001.ogg",
        timestamp: "2026-11-28T23:30:30.820Z",
        endedAt: "2026-11-28T23:30:32.300Z",
      },
      {
        segmentId: "track-02-00002",
        audioObjectKey: "audio/manual-1/track-02-00002.ogg",
        timestamp: "2026-11-28T23:30:55.350Z",
        endedAt: "2026-11-28T23:30:58.750Z",
      },
    ]);
    expect(storage.uploadFile).toHaveBeenCalledTimes(2);
    // The track stays in storage beside its clips.
    expect(storage.deleteObjects).not.toHaveBeenCalled();
  });

  describe("of a quiet track", () => {
    // What silencedetect finds at the usual level, and at the lower one.
    const heard = (usual: string, lower: string) =>
      audio.ffmpeg.mockImplementation((async (args: string[]) =>
        args[3]!.includes("=-40dB") ? usual : lower) as never);
    const seconds = () =>
      db.completeTrackSplit.mock.calls.map(([, clips]) =>
        clips.reduce(
          (sum, c) => sum + (Date.parse(c.endedAt!) - Date.parse(c.timestamp)) / 1000,
          0,
        ),
      );

    beforeEach(() => {
      // A buzz at 160 Hz of about -45 dB, with gaps that keep it from being hiss.
      audio.sound = Buffer.alloc(16_000);
      for (let at = 0; at < 9_600; at += 2) {
        audio.sound.writeInt16LE(at % 200 < 100 ? 180 : -180, at);
      }
    });
    afterEach(() => audio.ffmpeg.mockImplementation(async () => audio.silenceLog));

    it("cuts at a lower level, with the same clips at every try", async () => {
      heard(between(10, 12), between(10, 22));
      await splitTrack(JOB);
      await splitTrack(JOB);
      const filters = audio.ffmpeg.mock.calls.map((call) => (call as unknown[][])[0]![3]);
      expect(filters[0]).toBe("silencedetect=noise=-40dB:d=0.5");
      expect(filters[1]).toMatch(/^silencedetect=noise=-70.*dB:/);
      expect(filters.slice(2)).toEqual(filters.slice(0, 2));
      expect(seconds()[0]).toBeCloseTo(12.5, 0);
      expect(db.completeTrackSplit.mock.calls[1]![1]).toEqual(
        db.completeTrackSplit.mock.calls[0]![1],
      );
    });

    it("measures it once more when the first read fails", async () => {
      heard(between(10, 12), between(10, 22));
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      measuring.measureBlocks.mockRejectedValueOnce(new Error("EIO: i/o error, read"));
      await splitTrack(JOB);
      expect(measuring.measureBlocks).toHaveBeenCalledTimes(2);
      expect(seconds()[0]).toBeCloseTo(12.5, 0);
      expect(log).not.toHaveBeenCalled();
      log.mockRestore();
    });

    it.each([
      // Over 10 minutes: up to 7 times as much, and no more.
      { usual: 5, lower: 35, cutAt: -60 },
      { usual: 5, lower: 36, cutAt: -40 },
      // Over 7 times as much: up to 10 minutes, and no more.
      { usual: 1, lower: 30, cutAt: -60 },
      { usual: 1, lower: 31, cutAt: -40 },
      // Nothing at -40 dB.
      { usual: 0, lower: 100, cutAt: -60 },
    ])("cuts $lower lines at $cutAt dB where -40 dB finds $usual", async (row) => {
      heard(row.usual ? lines(row.usual) : "silence_start: 0", lines(row.lower));
      const { level, clips, tooMuch } = await findTrackClips("a.wav", 3_000, -60);
      expect(level).toBe(row.cutAt);
      expect(clips).toHaveLength(row.cutAt === -40 ? row.usual : row.lower);
      expect(tooMuch).toEqual(
        row.cutAt === -40 ? { usual: row.usual * 20, lower: row.lower * 20 } : undefined,
      );
    });

    it("logs the seconds of both cuts when it goes back to -40 dB, and no names", async () => {
      heard(lines(1), lines(31));
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      await splitTrack(JOB);
      const text = log.mock.calls.flat().join("\n");
      log.mockRestore();
      expect(text).toMatch(
        /session manual-1 track track-02: -70\S* dB gives \d+s to transcribe and -40 dB 20s/,
      );
      expect(text).not.toMatch(/lyra|flac/i);
      expect(db.completeTrackSplit.mock.calls[0]![1]).toHaveLength(1);
    });
  });

  it("cuts a track it can't measure at -40 dB", async () => {
    audio.measurable = false;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await splitTrack(JOB);
    expect((audio.ffmpeg.mock.calls[0] as unknown[][])[0]![3]).toBe(
      "silencedetect=noise=-40dB:d=0.5",
    );
    expect(db.completeTrackSplit.mock.calls[0]![1]).toHaveLength(2);
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  it("hands the job's signal to every ffmpeg", async () => {
    const { signal } = new AbortController();
    await splitTrack(JOB, signal);
    expect((audio.toWav.mock.calls[0] as unknown[])[2]).toEqual({ signal });
    expect((audio.ffmpeg.mock.calls[0] as unknown[])[1]).toMatchObject({ signal });
    expect((audio.cutClip.mock.calls[0] as unknown[])[3]).toBe(signal);
  });

  it("says that a track is gone only when storage answers so", async () => {
    storage.downloadFile.mockRejectedValueOnce(
      Object.assign(new Error("not there"), { name: "NoSuchKey" }),
    );
    await expect(splitTrack(JOB)).rejects.toThrow(TrackGoneError);

    const refused = Object.assign(new Error("Access Denied"), { name: "AccessDenied" });
    storage.downloadFile.mockRejectedValueOnce(refused);
    await expect(splitTrack(JOB)).rejects.toBe(refused);
    expect(db.completeTrackSplit).not.toHaveBeenCalled();
  });

  it("keeps a word as short as a dice roll", async () => {
    audio.silenceLog = [
      "silence_start: 0",
      "silence_end: 129.6 | silence_duration: 129.6",
      "silence_start: 129.79",
      "silence_end: 140 | silence_duration: 10.21",
      "silence_start: 140.05",
    ].join("\n");
    await splitTrack(JOB);
    // "10." lasts a fifth of a second; the 50 ms click after it is dropped.
    expect(db.completeTrackSplit.mock.calls[0]![1]).toEqual([
      expect.objectContaining({
        segmentId: "track-02-00001",
        timestamp: "2026-11-28T23:32:09.350Z",
      }),
    ]);
  });

  it("keeps the track when another attempt already split it", async () => {
    db.completeTrackSplit.mockResolvedValueOnce(false);
    await splitTrack(JOB);
    expect(storage.deleteObjects).not.toHaveBeenCalled();
  });

  it("does nothing for a track that no longer waits to be split", async () => {
    db.target = null;
    await splitTrack(JOB);
    expect(storage.downloadFile).not.toHaveBeenCalled();
    expect(db.completeTrackSplit).not.toHaveBeenCalled();
  });

  it("records a silent track as split into nothing", async () => {
    audio.silenceLog = "silence_start: 0\nsilence_end: 180 | silence_duration: 180";
    await splitTrack(JOB);
    expect(db.completeTrackSplit).toHaveBeenCalledWith(JOB, []);
  });

  // splitTrackOne makes an UnrecoverableTaskError a gap at once and leaves
  // anything else to pg-boss's retries (session-worker-stages.test.ts).
  describe("when ffmpeg fails", () => {
    it("is unrecoverable when ffmpeg read the track and refused it", async () => {
      audio.toWav.mockRejectedValueOnce(new FfmpegError("ffmpeg failed: bad header", true));
      const failure = await splitTrack(JOB).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(UnrecoverableTaskError);
      expect(failure).not.toBeInstanceOf(FfmpegStepError);
      expect(db.completeTrackSplit).not.toHaveBeenCalled();
    });

    it("is retryable when decoding was killed or ran out of disk", async () => {
      // isMediaFailure is false for a signal, a full disk or an I/O error
      // (clip-audio.test.ts).
      audio.toWav.mockRejectedValueOnce(
        new FfmpegError("ffmpeg failed: No space left on device", false),
      );
      const failure = await splitTrack(JOB).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(FfmpegStepError);
      expect(failure).not.toBeInstanceOf(UnrecoverableTaskError);
      expect((failure as Error).message).toBe("decode: ffmpeg failed: No space left on device");
    });

    it("is retryable when finding the silences fails", async () => {
      audio.ffmpeg.mockRejectedValueOnce(new UnrecoverableTaskError("ffmpeg failed: killed"));
      const failure = await splitTrack(JOB).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(FfmpegStepError);
      expect(failure).not.toBeInstanceOf(UnrecoverableTaskError);
      expect((failure as Error).message).toBe("silencedetect: ffmpeg failed: killed");
      expect(db.completeTrackSplit).not.toHaveBeenCalled();
    });

    it("is retryable when cutting a clip fails", async () => {
      audio.cutClip.mockRejectedValueOnce(new UnrecoverableTaskError("ffmpeg failed: no space"));
      // The other clip is still being cut when this one fails.
      let folder: string | undefined;
      audio.cutClip.mockImplementationOnce(async (_wav, _clip, file) => {
        await pause(30);
        await writeFile(file, "opus");
        folder = path.dirname(file);
      });
      const failure = await splitTrack(JOB).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(FfmpegStepError);
      // Its folder went only once that was done, and for good.
      expect(folder).toBeDefined();
      expect(existsSync(folder!)).toBe(false);
      expect(failure).not.toBeInstanceOf(UnrecoverableTaskError);
      expect((failure as Error).message).toBe("cut: ffmpeg failed: no space");
      // Nothing is registered until every clip is cut, so a retry starts clean.
      expect(db.completeTrackSplit).not.toHaveBeenCalled();
    });
  });
});
