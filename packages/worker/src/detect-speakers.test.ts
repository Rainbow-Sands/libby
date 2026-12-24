import { beforeEach, expect, it, vi } from "vitest";

// A room recording's ffmpeg steps: what a retry may fix is retried, so a disk
// error neither fails the run at once nor leaves it with half a recording.

const db = vi.hoisted(() => ({
  getSpeakerDetectionTarget: vi.fn(),
  completeSpeakerDetection: vi.fn(),
  getKeptAnswer: vi.fn(),
  keepAnswer: vi.fn(),
}));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rainbot/db")>()),
  ...(await import("./testing/storage-mocks.ts")).storageDbMock,
  ...db,
}));
const upload = vi.hoisted(() => vi.fn());
const download = vi.hoisted(() => vi.fn());
const isAnswering = vi.hoisted(() => vi.fn());
vi.mock("@rainbot/storage", async () => {
  const storage = {
    isAnswering,
    downloadFile: async (key: string, file: string) => {
      await download(key);
      const { writeFile } = await import("node:fs/promises");
      await writeFile(file, "flac");
    },
    uploadFile: upload,
    isMissing: async (error: Error) => error.name === "NoSuchKey",
  };
  return {
    ...(await import("./testing/storage-mocks.ts")).storageMock,
    getAudioStorage: () => storage,
    getArtifactStorage: () => storage,
    audioObjectKey: (_session: string, segmentId: string) => `audio/${segmentId}`,
    speakerSampleObjectKey: (...ids: string[]) => `samples/${ids.at(-1)}`,
  };
});
const diarization = vi.hoisted(() => ({ diarizationModel: vi.fn(), requestDiarization: vi.fn() }));
vi.mock("./diarization.ts", () => diarization);
const embedVoice = vi.hoisted(() => vi.fn());
vi.mock("./speaker-embedding.ts", () => ({
  speakerEmbeddingModel: async () => ({}),
  voiceMemoryBudget: () => ({}),
  embedVoice,
}));
const audio = vi.hoisted(() => ({ toWav: vi.fn(), ffmpeg: vi.fn(), cutClip: vi.fn() }));
vi.mock("./clip-audio.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./clip-audio.ts")>()),
  ...audio,
}));

const { detectSpeakers } = await import("./detect-speakers.ts");
const { FfmpegError } = await import("./clip-audio.ts");
const { checkStorageOutages } = await import("./storage-outage.ts");
const { UnrecoverableTaskError } = await import("./errors.ts");
const { ROOM_RECORDING_GONE, ROOM_RECORDING_UNREADABLE } = await import("@rainbot/db");

const TURNS = [{ speaker: "a", start: 0, end: 10 }];

const failure = () =>
  detectSpeakers({ sessionId: "room-1", runId: "run-1" }).then(
    () => null,
    (error: unknown) => error,
  );

beforeEach(async () => {
  // Forgets what the test before couldn't reach.
  isAnswering.mockResolvedValue(true);
  await checkStorageOutages();
  vi.resetAllMocks();
  isAnswering.mockResolvedValue(false);
  db.getKeptAnswer.mockResolvedValue(null);
  db.keepAnswer.mockResolvedValue(undefined);
  diarization.diarizationModel.mockResolvedValue({});
  diarization.requestDiarization.mockResolvedValue(TURNS);
  embedVoice.mockResolvedValue([1]);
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

it("never writes over the clips of a detection that found other turns", async () => {
  // Another worker took the job over and has its own answer.
  const uploads = async (turns: typeof TURNS) => {
    upload.mockClear();
    diarization.requestDiarization.mockResolvedValue(turns);
    expect(await failure()).toBeNull();
    return upload.mock.calls.map(([key]) => String(key));
  };
  const first = await uploads([
    { speaker: "a", start: 0, end: 10 },
    { speaker: "b", start: 12, end: 20 },
  ]);
  expect(first.toSorted()).toEqual([
    "audio/turn-00001-0-10000",
    "audio/turn-00002-12000-20000",
    "samples/turn-00001-0-10000",
    "samples/turn-00002-12000-20000",
  ]);
  const other = await uploads([
    { speaker: "a", start: 0, end: 9.5 },
    { speaker: "b", start: 11, end: 20 },
  ]);
  expect(other).toHaveLength(4);
  expect(other.filter((key) => first.includes(key))).toEqual([]);
  // What is stored names the clips it was made of.
  const [, , speakers, clips] = db.completeSpeakerDetection.mock.calls[1]!;
  expect(clips.map((clip: { audioObjectKey: string }) => clip.audioObjectKey)).toEqual([
    "audio/turn-00001-0-9500",
    "audio/turn-00002-11000-20000",
  ]);
  expect(speakers[0].samples).toEqual(["turn-00001-0-9500"]);
});

it("hands the job's signal to every ffmpeg", async () => {
  const { signal } = new AbortController();
  await detectSpeakers({ sessionId: "room-1", runId: "run-1" }, signal);
  expect(audio.toWav.mock.calls[0]![2]).toEqual({ signal });
  expect(audio.ffmpeg.mock.calls[0]![1]).toEqual({ signal });
  expect(audio.cutClip.mock.calls[0]![3]).toBe(signal);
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

it("keeps what the models answered when storing the clips fails, and asks only once", async () => {
  upload.mockRejectedValue(Object.assign(new Error("connect"), { code: "ECONNREFUSED" }));
  expect(await failure()).toMatchObject({ name: "StorageUnavailableError" });
  expect(db.keepAnswer).toHaveBeenCalledOnce();
  const [runId, kept] = db.keepAnswer.mock.calls[0]!;
  expect(runId).toBe("run-1");
  expect(kept).toEqual({ step: "detecting", turns: TURNS, embeddings: [["a", [1]]] });

  upload.mockResolvedValue(undefined);
  isAnswering.mockResolvedValue(true);
  await checkStorageOutages();
  db.getKeptAnswer.mockResolvedValue(kept);
  expect(await failure()).toBeNull();
  expect(diarization.requestDiarization).toHaveBeenCalledOnce();
  expect(embedVoice).toHaveBeenCalledOnce();
  const [, , speakers, clips] = db.completeSpeakerDetection.mock.calls[0]!;
  expect(speakers).toHaveLength(1);
  expect(clips).toHaveLength(1);
});

it("keeps nothing when the model itself fails", async () => {
  diarization.requestDiarization.mockRejectedValue(new Error("500"));
  expect(await failure()).toMatchObject({ message: "500" });
  expect(db.keepAnswer).not.toHaveBeenCalled();
});

const named = (name: string) => Object.assign(new Error("from storage"), { name });

it("fails at once when storage doesn't have the recording any more", async () => {
  download.mockRejectedValue(named("NoSuchKey"));
  const error = await failure();
  expect(error).toBeInstanceOf(UnrecoverableTaskError);
  expect(error).toMatchObject({ message: ROOM_RECORDING_GONE });
  expect(audio.toWav).not.toHaveBeenCalled();
});

it.each([
  ["NoSuchBucket", "NoSuchBucket"],
  ["AccessDenied", "AccessDenied"],
  // Held for the storage (storage-outage.ts).
  ["TimeoutError", "StorageUnavailableError"],
])("tries again when storage itself is the problem (%s)", async (name, thrown) => {
  download.mockRejectedValue(named(name));
  const error = await failure();
  expect(error).toMatchObject({ name: thrown });
  expect(error).not.toBeInstanceOf(UnrecoverableTaskError);
});
