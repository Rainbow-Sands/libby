import { beforeEach, expect, it, vi } from "vitest";

// A room recording's ffmpeg steps: what a retry may fix is retried, so a disk
// error neither fails the run at once nor leaves it with half a recording.

const db = vi.hoisted(() => ({
  getSpeakerDetectionTarget: vi.fn(),
  completeSpeakerDetection: vi.fn(),
}));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rainbot/db")>()),
  ...db,
}));
const download = vi.hoisted(() => vi.fn());
vi.mock("@rainbot/storage", () => {
  const storage = {
    downloadFile: async (key: string, file: string) => {
      await download(key);
      const { writeFile } = await import("node:fs/promises");
      await writeFile(file, "flac");
    },
    uploadFile: async () => undefined,
    isMissing: async (error: Error) => error.name === "NoSuchKey",
  };
  return {
    getAudioStorage: () => storage,
    getArtifactStorage: () => storage,
    audioObjectKey: () => "key",
    speakerSampleObjectKey: () => "key",
  };
});
vi.mock("./diarization.ts", () => ({
  diarizationModel: async () => ({}),
  requestDiarization: async () => [{ speaker: "a", start: 0, end: 10 }],
}));
vi.mock("./speaker-embedding.ts", () => ({
  speakerEmbeddingModel: async () => ({}),
  voiceMemoryBudget: () => ({}),
  embedVoice: async () => [1],
}));
const audio = vi.hoisted(() => ({ toWav: vi.fn(), ffmpeg: vi.fn(), cutClip: vi.fn() }));
vi.mock("./clip-audio.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./clip-audio.ts")>()),
  ...audio,
}));

const { detectSpeakers } = await import("./detect-speakers.ts");
const { FfmpegError } = await import("./clip-audio.ts");
const { UnrecoverableTaskError } = await import("./errors.ts");
const { ROOM_RECORDING_GONE, ROOM_RECORDING_UNREADABLE } = await import("@rainbot/db");

const failure = () =>
  detectSpeakers({ sessionId: "room-1", runId: "run-1" }).then(
    () => null,
    (error: unknown) => error,
  );

beforeEach(() => {
  vi.resetAllMocks();
  db.getSpeakerDetectionTarget.mockResolvedValue({
    campaignId: "campaign-1",
    sessionId: "room-1",
    runId: "run-1",
    recordingObjectKey: "recordings/room-1.flac",
    startedAt: new Date("2026-11-28T23:30:00.000Z"),
  });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  audio.cutClip.mockImplementation(async (_wav: string, _clip: unknown, file: string) => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, "opus");
  });
  audio.ffmpeg.mockImplementation(async (args: string[]) => {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(args.at(-1)!, "wav");
  });
});

it.each([
  ["decode", audio.toWav],
  ["voice", audio.ffmpeg],
  ["cut", audio.cutClip],
])("retries when the disk fails (%s)", async (step, work) => {
  work.mockRejectedValue(new FfmpegError("Input/output error", false, "reading"));
  expect(await failure()).toMatchObject({ name: "FfmpegStepError", step });
  expect(db.completeSpeakerDetection).not.toHaveBeenCalled();
});

it("fails at once when the recording can't be read", async () => {
  audio.toWav.mockRejectedValue(new FfmpegError("bad header", true));
  const error = await failure();
  expect(error).toBeInstanceOf(UnrecoverableTaskError);
  // What the run stores; ffmpeg's own words go to the log.
  expect(error).toMatchObject({
    message: ROOM_RECORDING_UNREADABLE,
    cause: { message: "bad header" },
  });
});

const named = (name: string) => Object.assign(new Error("from storage"), { name });

it("fails at once when storage doesn't have the recording any more", async () => {
  download.mockRejectedValue(named("NoSuchKey"));
  const error = await failure();
  expect(error).toBeInstanceOf(UnrecoverableTaskError);
  expect(error).toMatchObject({ message: ROOM_RECORDING_GONE });
  expect(audio.toWav).not.toHaveBeenCalled();
});

it.each(["NoSuchBucket", "AccessDenied", "TimeoutError"])(
  "retries when storage itself is the problem (%s)",
  async (name) => {
    download.mockRejectedValue(named(name));
    const error = await failure();
    expect(error).toMatchObject({ name });
    expect(error).not.toBeInstanceOf(UnrecoverableTaskError);
  },
);
