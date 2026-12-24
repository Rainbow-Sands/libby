import { writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProcessingRunData, StorageOutage } from "@rainbot/db";

// What the worker does while the object storage is away: the work waits,
// spending no attempts, and goes on by itself. The database and the storage
// are pretended here; the holds' own rows are tested in packages/db.

const DAY_MS = 24 * 60 * 60 * 1000;

const state = vi.hoisted(() => ({
  // Requests fail, and whether the storage answers otherwise.
  failing: false,
  answering: false,
  outages: new Map<string, StorageOutage>(),
  // Another worker can reach the storage, and says so.
  othersReachIt: false,
  // No other clip or session waits for the storage.
  alone: true,
  hold: null as { since: Date; recording: boolean } | null,
  kept: null as unknown,
  run: null as unknown as ProcessingRunData,
}));

const refused = () =>
  Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:9000"), { code: "ECONNREFUSED" });

const db = vi.hoisted(() => ({
  claimSegmentForTranscription: vi.fn(),
  completeSegmentTranscription: vi.fn(),
  failSegmentTranscription: vi.fn(),
  waitSegmentTranscription: vi.fn(async () => "began"),
  failProcessingRun: vi.fn(),
  waitProcessingRun: vi.fn(async () => "began"),
  recordProcessingRunError: vi.fn(),
  clearProcessingRunWait: vi.fn(),
  interruptProcessingRunWait: vi.fn(async () => undefined),
  endStorageHold: vi.fn(async () => undefined),
  storeRunLedger: vi.fn(),
  keepAnswer: vi.fn(async (_runId: string, answer: unknown) => {
    state.kept = answer;
  }),
  nextWorldStep: vi.fn(),
  waitWorldUpdate: vi.fn(),
  recordWorldUpdateFailure: vi.fn(),
  enqueueWorldUpdate: vi.fn(),
  waitSpeakerDetection: vi.fn(async () => "began"),
  failSpeakerDetection: vi.fn(),
  waitTrackSplit: vi.fn(async () => "began"),
  exhaustTrackSplit: vi.fn(async () => true),
  failTrackSplit: vi.fn(),
  requeueTrackOverTime: vi.fn(),
  recordStorageAnswer: vi.fn(async (bucket: string, operation: string) => {
    const key = `${bucket} ${operation}`;
    const known = state.outages.get(key);
    state.outages.delete(key);
    return known?.startedAt ?? null;
  }),
}));
const tasks = vi.hoisted(() => ({
  summarize: vi.fn(),
  recap: vi.fn(),
  transcriptionModel: vi.fn(async () => ({ provider: { name: "Whisper" }, model: "whisper-1" })),
  transcribeSegment: vi.fn(async () => ({ text: "Hello, Libby." })),
  updateWorld: vi.fn(),
}));
const speakers = vi.hoisted(() => ({ detectSpeakers: vi.fn() }));
const tracks = vi.hoisted(() => ({ splitTrack: vi.fn() }));

vi.mock("@rainbot/db", async () => ({
  ...(await import("./testing/storage-mocks.ts")).storageDbMock,
  JOB_QUEUES: {},
  SPLIT_TRACK_RETRIES: 3,
  TRACK_BREAKS_FFMPEG: "Libby couldn't prepare a track",
  TRACK_SPLIT_EXHAUSTED: "Libby couldn't split a track",
  claimInference: async () => true,
  aiHeldJob: (reason: string) => reason.slice(0, reason.indexOf("_")),
  isAiBusyWait: () => false,
  hasTranscribedLines: async () => false,
  getProcessingRun: async () => ({ ...state.run }),
  getStorageHold: async () => state.hold,
  getKeptAnswer: async () => state.kept,
  getStorageOutage: async (bucket: string, operation: string) =>
    state.outages.get(`${bucket} ${operation}`) ?? null,
  listStorageOutagesToCheck: async () => [...state.outages.values()],
  onlyClipHeldForStorage: async () => state.alone,
  recordStorageOutage: async (bucket: string, operation: "read" | "write", error: string) => {
    if (state.othersReachIt) return "others-reach-it";
    const key = `${bucket} ${operation}`;
    const known = state.outages.get(key);
    const now = new Date();
    state.outages.set(key, {
      ...(known ?? { bucket, operation, startedAt: now }),
      error,
      checkedAt: now,
    });
    return known ? "goes-on" : "began";
  },
  ...db,
}));
const storage = vi.hoisted(() => ({
  request: vi.fn(),
  isAnswering: vi.fn(),
  isMissing: async (error: Error) => error.name === "NoSuchKey",
}));
vi.mock("@rainbot/storage", async () => ({
  ...(await import("./testing/storage-mocks.ts")).storageMock,
  ArtifactIntegrityError: class ArtifactIntegrityError extends Error {},
  artifactContentHash: () => "hash",
  artifactObjectKey: (...parts: string[]) => parts.join("/"),
  getAudioStorage: () => ({
    isMissing: storage.isMissing,
    bucket: "audio",
    isAnswering: storage.isAnswering,
    downloadFile: async (_key: string, file: string) => {
      storage.request("audio");
      await writeFile(file, "audio");
    },
  }),
  getArtifactStorage: () => ({
    bucket: "artifacts",
    isAnswering: storage.isAnswering,
    uploadArtifact: async () => {
      storage.request("artifacts");
      return { objectKey: "ledger.json" };
    },
  }),
  loadTranscriptArtifact: async () => ({ version: 1, segments: [{ text: "Hello, Libby." }] }),
  loadSessionLedgerArtifact: async () => {
    storage.request("artifacts");
    return { events: [] };
  },
}));
vi.mock("./tasks.ts", () => tasks);
vi.mock("./notify.ts", () => ({ postSessionLink: vi.fn(), sessionLinkPosted: vi.fn() }));
vi.mock("./detect-speakers.ts", () => speakers);
vi.mock("./split-track.ts", () => tracks);

const { detectSpeakersOne, processRun, splitTrackOne, transcribeOne, updateCampaignWorldStep } =
  await import("./session-worker.ts");
const {
  checkStorageOutages,
  isCutOff,
  storageHoldSeconds,
  STORAGE_CHECK_MS,
  StorageUnavailableError,
  watchStorage,
} = await import("./storage-outage.ts");

const clip = { jobId: "job-1", sessionId: "session-1", runId: "run-1", segmentId: "segment-1" };
const GAVE_UP =
  "Libby couldn't get to her stored recordings and transcripts for 7 days, so she stopped trying.";
const longAgo = () => new Date(Date.now() - 8 * DAY_MS);
const within = (from: number, to: number) =>
  expect.toSatisfy((seconds: number) => seconds >= from && seconds <= to);
const aHold = within(8, 300);

let errors: ReturnType<typeof vi.spyOn>;
let warnings: ReturnType<typeof vi.spyOn>;
let logs: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  // What this worker couldn't reach in the test before.
  storage.isAnswering.mockResolvedValue(true);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await checkStorageOutages();
  vi.clearAllMocks();
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  logs = vi.spyOn(console, "log").mockImplementation(() => {});
  state.failing = true;
  state.answering = false;
  state.outages.clear();
  state.othersReachIt = false;
  state.alone = true;
  state.hold = null;
  state.kept = null;
  storage.request.mockImplementation(() => {
    if (state.failing) throw refused();
  });
  storage.isAnswering.mockImplementation(async () => state.answering);
  db.claimSegmentForTranscription.mockResolvedValue({
    ...clip,
    campaignId: "campaign-1",
    audioObjectKey: "audio/session-1/segment-1.ogg",
    timestamp: "2026-12-18T00:00:00.000Z",
    userId: "user-1",
    runWaiting: false,
  });
  state.run = {
    id: "run-1",
    sessionId: "session-1",
    campaignId: "campaign-1",
    kind: "inference",
    status: "summarizing",
    sourceTranscriptArtifact: { bucket: "artifacts", objectKey: "t.json", sha256: "sha-1" },
    notificationStatus: null,
    waitingFor: null,
    waitingSince: null,
    naming: null,
    namesChanged: false,
  } as ProcessingRunData;
});

describe("a clip", () => {
  it("waits, spending no attempt, and the outage is logged once", async () => {
    await transcribeOne("job-1", clip);
    await transcribeOne("job-1", clip);

    expect(db.waitSegmentTranscription).toHaveBeenCalledTimes(2);
    expect(db.waitSegmentTranscription).toHaveBeenCalledWith(
      "job-1",
      "run-1",
      "session-1",
      "segment-1",
      "storage_unreachable",
      expect.stringContaining("ECONNREFUSED"),
      aHold,
    );
    expect(db.failSegmentTranscription).not.toHaveBeenCalled();
    expect(tasks.transcribeSegment).not.toHaveBeenCalled();
    expect([...state.outages.keys()]).toEqual(["audio read"]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(warnings).not.toHaveBeenCalled();
    // The second didn't ask a storage it knew to be away. Both name the file.
    expect(storage.request).toHaveBeenCalledTimes(1);
    for (const call of db.waitSegmentTranscription.mock.calls) {
      expect(call).toContainEqual(expect.stringMatching(/^audio\/session-1\/segment-1\.ogg: /));
    }
  });

  it("holds only itself when just its own object never comes", async () => {
    state.answering = true;
    await transcribeOne("job-1", clip);

    expect(db.waitSegmentTranscription).toHaveBeenCalledOnce();
    expect(state.outages.size).toBe(0);
    // Names the object, for the admin.
    expect(db.waitSegmentTranscription.mock.calls[0]).toContainEqual(
      expect.stringMatching(/^audio\/session-1\/segment-1\.ogg: /),
    );
    expect(errors).not.toHaveBeenCalled();
    expect(warnings).toHaveBeenCalledOnce();

    state.failing = false;
    await transcribeOne("job-1", clip);
    expect(db.completeSegmentTranscription).toHaveBeenCalledOnce();
  });

  it("becomes a gap after 7 days of only its own object missing", async () => {
    state.answering = true;
    state.hold = { since: longAgo(), recording: false };
    await transcribeOne("job-1", clip);

    expect(db.failSegmentTranscription).toHaveBeenCalledOnce();
    expect(db.failSegmentTranscription.mock.calls[0]).toContainEqual(
      expect.stringContaining(GAVE_UP),
    );
    expect(db.failProcessingRun).not.toHaveBeenCalled();
  });

  it("fails its run after 7 days when other files fail too, though the storage answers", async () => {
    state.answering = true;
    state.alone = false;
    state.hold = { since: longAgo(), recording: false };
    await transcribeOne("job-1", clip);

    expect(db.failProcessingRun).toHaveBeenCalledExactlyOnceWith(
      "run-1",
      expect.stringContaining(GAVE_UP),
    );
    expect(db.failSegmentTranscription).not.toHaveBeenCalled();
  });

  it("fails its run after 7 days without the storage", async () => {
    state.hold = { since: longAgo(), recording: false };
    await transcribeOne("job-1", clip);

    expect(db.failProcessingRun).toHaveBeenCalledExactlyOnceWith(
      "run-1",
      expect.stringContaining(GAVE_UP),
    );
    expect(db.failSegmentTranscription).not.toHaveBeenCalled();
  });

  it("never ends a recording under way, however long it takes", async () => {
    state.hold = { since: longAgo(), recording: true };
    await transcribeOne("job-1", clip);
    state.answering = true;
    await checkStorageOutages();
    await transcribeOne("job-1", clip);

    expect(db.waitSegmentTranscription).toHaveBeenCalledTimes(2);
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    expect(db.failSegmentTranscription).not.toHaveBeenCalled();
  });

  it("retries as before when storage answers that it won't", async () => {
    storage.request.mockImplementation(() => {
      throw Object.assign(new Error("Access Denied"), {
        name: "AccessDenied",
        $metadata: { httpStatusCode: 403 },
      });
    });
    await expect(transcribeOne("job-1", clip)).rejects.toThrow("Access Denied");
    expect(db.waitSegmentTranscription).not.toHaveBeenCalled();
    expect(state.outages.size).toBe(0);
  });

  it("is given up at once when its audio isn't in the bucket, saying so", async () => {
    storage.request.mockImplementation(() => {
      throw Object.assign(new Error("The specified key does not exist."), { name: "NoSuchKey" });
    });
    await transcribeOne("job-1", clip);
    expect(db.failSegmentTranscription).toHaveBeenCalledExactlyOnceWith(
      "job-1",
      clip.runId,
      clip.sessionId,
      clip.segmentId,
      "not in audio",
    );
    expect(tasks.transcribeSegment).not.toHaveBeenCalled();
    expect(db.waitSegmentTranscription).not.toHaveBeenCalled();
    expect(state.outages.size).toBe(0);
  });
});

describe("a run", () => {
  const ledger = { events: ["The gate opens"] };

  it("keeps the ledger it can't store, and asks the model only once", async () => {
    tasks.summarize.mockResolvedValue(ledger);
    await processRun("job-1", { runId: "run-1" }, 2);

    expect(db.waitProcessingRun).toHaveBeenCalledWith(
      "run-1",
      { id: "job-1", retryCount: 2 },
      "storage_unreachable",
      expect.stringContaining("ECONNREFUSED"),
      aHold,
    );
    expect(db.recordProcessingRunError).not.toHaveBeenCalled();
    expect(state.kept).toEqual({ step: "summarizing", transcriptSha256: "sha-1", ledger });

    state.failing = false;
    state.answering = true;
    await checkStorageOutages();
    db.storeRunLedger.mockImplementation(async () => {
      state.run = { ...state.run, status: "done" };
      return true;
    });
    // Its limit starts again only while the model works, not for another try
    // with the same answer.
    expect(db.endStorageHold).toHaveBeenCalledOnce();
    await processRun("job-2", { runId: "run-1" });
    expect(db.storeRunLedger).toHaveBeenCalledOnce();
    expect(tasks.summarize).toHaveBeenCalledOnce();
    expect(db.endStorageHold).toHaveBeenCalledOnce();
  });

  it("doesn't use a ledger written from another transcript", async () => {
    state.kept = { step: "summarizing", transcriptSha256: "older", ledger: { events: [] } };
    tasks.summarize.mockResolvedValue(ledger);
    await processRun("job-1", { runId: "run-1" });
    expect(tasks.summarize).toHaveBeenCalledOnce();
    expect(state.kept).toMatchObject({ transcriptSha256: "sha-1", ledger });
  });

  it("fails after 7 days, saying why", async () => {
    tasks.summarize.mockResolvedValue(ledger);
    state.hold = { since: longAgo(), recording: false };
    await processRun("job-1", { runId: "run-1" });
    expect(db.failProcessingRun).toHaveBeenCalledExactlyOnceWith(
      "run-1",
      expect.stringContaining(GAVE_UP),
    );
    expect(db.waitProcessingRun).not.toHaveBeenCalled();
  });
});

describe("a world update", () => {
  const job = { campaignId: "campaign-1" };
  beforeEach(() => {
    db.nextWorldStep.mockResolvedValue({
      kind: "next",
      sessionId: "session-1",
      ledgerArtifact: { bucket: "artifacts", objectKey: "ledger.json" },
    });
  });

  it("waits at its session, so the world keeps its order", async () => {
    const now = new Date();
    db.waitWorldUpdate.mockResolvedValue({ began: true, since: now, reasonSince: now });
    await updateCampaignWorldStep(job);
    expect(db.waitWorldUpdate).toHaveBeenCalledWith(
      "campaign-1",
      "session-1",
      "storage_unreachable",
      expect.stringContaining("ECONNREFUSED"),
    );
    expect(db.enqueueWorldUpdate).toHaveBeenCalledExactlyOnceWith(job, aHold);
    expect(db.recordWorldUpdateFailure).not.toHaveBeenCalled();
  });

  it("gives up after 7 days, counting only the wait for the storage", async () => {
    db.waitWorldUpdate.mockResolvedValue({
      began: false,
      since: longAgo(),
      reasonSince: new Date(),
    });
    await updateCampaignWorldStep(job);
    expect(db.recordWorldUpdateFailure).not.toHaveBeenCalled();

    db.waitWorldUpdate.mockResolvedValue({
      began: false,
      since: longAgo(),
      reasonSince: longAgo(),
    });
    await updateCampaignWorldStep(job);
    expect(db.recordWorldUpdateFailure).toHaveBeenCalledExactlyOnceWith(
      "campaign-1",
      "session-1",
      expect.stringContaining(GAVE_UP),
      1,
    );
    expect(db.enqueueWorldUpdate).toHaveBeenLastCalledWith(job);
  });
});

describe("an upload", () => {
  const away = () => new StorageUnavailableError("audio/room.flac: no answer", true);
  const room = { sessionId: "room-1", runId: "run-1" };
  const track = { ...room, segmentId: "track-02" };

  it("waits to have its speakers found, and gives up after 7 days", async () => {
    speakers.detectSpeakers.mockRejectedValue(away());
    await detectSpeakersOne("job-1", room, undefined, 2);
    expect(db.waitSpeakerDetection).toHaveBeenCalledWith(
      room,
      { id: "job-1", retryCount: 2 },
      "storage_unreachable",
      "audio/room.flac: no answer",
      aHold,
    );
    expect(db.failSpeakerDetection).not.toHaveBeenCalled();

    state.hold = { since: longAgo(), recording: false };
    await detectSpeakersOne("job-2", room);
    expect(db.failSpeakerDetection).toHaveBeenCalledWith(
      "room-1",
      "run-1",
      expect.stringContaining(GAVE_UP),
    );
  });

  it("waits to have its tracks cut, and gives up after 7 days", async () => {
    tracks.splitTrack.mockRejectedValue(away());
    await splitTrackOne("job-1", track);
    expect(db.waitTrackSplit).toHaveBeenCalledWith(
      track,
      { id: "job-1", retryCount: 0 },
      "audio/room.flac: no answer",
      aHold,
    );
    expect(db.exhaustTrackSplit).not.toHaveBeenCalled();

    state.hold = { since: longAgo(), recording: false };
    await splitTrackOne("job-2", track);
    expect(db.exhaustTrackSplit).toHaveBeenCalledWith(track, expect.stringContaining(GAVE_UP));
    expect(db.failTrackSplit).not.toHaveBeenCalled();
  });

  it("holds a track in the name of the attempt it is at, for longer as time goes on", async () => {
    tracks.splitTrack.mockRejectedValue(away());
    // An attempt failed in another way before. With another number the database
    // finds that the job isn't this worker's, and queues nothing.
    await splitTrackOne("job-1", track, undefined, 2);
    state.hold = { since: new Date(Date.now() - 60 * 60_000), recording: false };
    await splitTrackOne("job-2", track, undefined, 1);
    const message = "audio/room.flac: no answer";
    expect(db.waitTrackSplit.mock.calls).toEqual([
      [track, { id: "job-1", retryCount: 2 }, message, within(8, 20)],
      [track, { id: "job-2", retryCount: 1 }, message, within(120, 300)],
    ]);
  });

  it("stops saying it is held once a track fails in another way", async () => {
    tracks.splitTrack.mockRejectedValue(new Error("disk full"));
    await expect(splitTrackOne("job-1", track)).rejects.toThrow("disk full");
    // Only that hold: another track's clips may wait for something else.
    expect(db.endStorageHold).toHaveBeenCalledWith("run-1");
    expect(db.interruptProcessingRunWait).not.toHaveBeenCalled();
  });
});

it("spreads held work, over seconds at first and minutes later", () => {
  const spread = (since?: Date) => {
    const seconds = Array.from({ length: 200 }, () => storageHoldSeconds(since));
    return { least: Math.min(...seconds), most: Math.max(...seconds), all: new Set(seconds) };
  };
  const first = spread();
  expect(first.least).toBeGreaterThanOrEqual(8);
  expect(first.most).toBeLessThanOrEqual(20);
  const later = spread(new Date(Date.now() - 3_600_000));
  expect(later.least).toBeGreaterThanOrEqual(120);
  expect(later.most).toBeLessThanOrEqual(300);
  expect(later.all.size).toBeGreaterThan(50);
});

describe("an outage another worker found", () => {
  const theirs = () =>
    state.outages.set("audio read", {
      bucket: "audio",
      operation: "read",
      error: "theirs",
      startedAt: new Date(),
      checkedAt: new Date(),
    });

  it("holds nothing while this worker gets an answer", async () => {
    theirs();
    state.failing = false;
    state.answering = true;
    await transcribeOne("job-1", clip);
    expect(db.completeSegmentTranscription).toHaveBeenCalledOnce();
    expect(db.waitSegmentTranscription).not.toHaveBeenCalled();
    expect(state.outages.size).toBe(0);
  });

  it("holds the work once this worker gets none either, asking only once", async () => {
    theirs();
    await transcribeOne("job-1", clip);
    await transcribeOne("job-1", clip);
    expect(db.waitSegmentTranscription).toHaveBeenCalledTimes(2);
    expect(storage.isAnswering).toHaveBeenCalledOnce();
    expect(storage.request).not.toHaveBeenCalled();
    // It had begun, and was logged, where it was found.
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("a worker that can't reach the storage while another can", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("is told so after each check, until it can, or until nobody can", async () => {
    const told = vi.fn();
    const next = async () => {
      await vi.advanceTimersByTimeAsync(STORAGE_CHECK_MS);
      return told.mock.lastCall?.[0];
    };
    const end = watchStorage(told);
    await transcribeOne("job-1", clip);
    // Nobody can reach it, as far as it knows.
    expect(await next()).toBe(false);

    state.outages.clear();
    state.othersReachIt = true;
    expect(await next()).toBe(true);
    expect(await next()).toBe(true);
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining("though another can"));

    // The others are gone: this worker holds the work again, for all to see.
    state.othersReachIt = false;
    expect(await next()).toBe(false);
    expect(state.outages.size).toBe(1);

    state.othersReachIt = true;
    expect(await next()).toBe(true);
    state.answering = true;
    expect(await next()).toBe(false);
    expect(isCutOff()).toBe(false);
    end();
    const calls = told.mock.calls.length;
    await next();
    expect(told).toHaveBeenCalledTimes(calls);
  });

  it("leaves its queues as soon as a job finds it cut off, and tells nobody after the watch", async () => {
    const told = vi.fn();
    const end = watchStorage(told);
    await vi.waitFor(() => expect(told).toHaveBeenCalledExactlyOnceWith(false));
    state.othersReachIt = true;
    await transcribeOne("job-1", clip);
    expect(told.mock.calls).toEqual([[false], [true]]);
    end();

    state.answering = true;
    await checkStorageOutages();
    state.answering = false;
    await transcribeOne("job-1", clip);
    expect(isCutOff()).toBe(true);
    expect(told).toHaveBeenCalledTimes(2);
  });

  it("doesn't speak for the storage to the others meanwhile", async () => {
    state.othersReachIt = true;
    await transcribeOne("job-1", clip);
    state.outages.set("artifacts write", {
      bucket: "artifacts",
      operation: "write",
      error: "theirs",
      startedAt: new Date(),
      checkedAt: new Date(),
    });
    storage.isAnswering.mockImplementation(async (operation: string) => operation === "write");
    await checkStorageOutages();
    expect(isCutOff()).toBe(true);
    expect(db.recordStorageAnswer).not.toHaveBeenCalled();
  });
});

describe("checking whether storage is back", () => {
  it("keeps the outage while it is away, and ends and logs it once it answers", async () => {
    await transcribeOne("job-1", clip);
    const began = state.outages.get("audio read")!.startedAt;
    await checkStorageOutages();
    expect(state.outages.get("audio read")!.startedAt).toBe(began);
    expect(logs).not.toHaveBeenCalled();

    state.answering = true;
    await Promise.all([checkStorageOutages(), checkStorageOutages()]);
    expect(storage.isAnswering).toHaveBeenLastCalledWith("read", "audio");
    expect(state.outages.size).toBe(0);
    expect(logs).toHaveBeenCalledOnce();
  });

  it("never throws", async () => {
    await transcribeOne("job-1", clip);
    storage.isAnswering.mockRejectedValue(new Error("database gone"));
    await expect(checkStorageOutages()).resolves.toBeUndefined();
    storage.isAnswering.mockResolvedValue(true);
    await checkStorageOutages();
    expect(state.outages.size).toBe(0);
  });
});
