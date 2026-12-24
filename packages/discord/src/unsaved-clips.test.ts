import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clipFiles = vi.hoisted(() => ({
  busyClips: new Set<string>(),
  finishRemovingClips: vi.fn(),
  saveUnsavedClips: vi.fn(),
  removeSavedClips: vi.fn(),
}));
vi.mock("@rainbot/worker", () => ({}));
const db = vi.hoisted(() => ({
  getClosedSessionDirs: vi.fn(),
  getDeletedSessionIds: vi.fn(),
  getProcessingRun: vi.fn(),
  getSessionsMissingOnlyLateClips: vi.fn(),
  saveUnusedClips: vi.fn(),
  startLateClipTranscription: vi.fn(),
}));
vi.mock("@rainbot/db", () => db);
vi.mock("./clip-files.ts", async (importOriginal) => {
  const { checkClipAudio, RetryPass, shuffled } =
    await importOriginal<typeof import("./clip-files.ts")>();
  return { ...clipFiles, checkClipAudio, RetryPass, shuffled };
});

const { retryUnsavedClips, startUnsavedClipRetries } = await import("./unsaved-clips.ts");
const { forgetRemovedClips, noteRemovedClips } = await import("./removed-clips.ts");
const { setActiveSession } = await import("./recording.ts");

let root: string;

beforeEach(async () => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  db.getSessionsMissingOnlyLateClips.mockResolvedValue([]);
  db.getDeletedSessionIds.mockResolvedValue([]);
  root = await mkdtemp(path.join(tmpdir(), "unsaved-clips-"));
  for (const guild of ["guild-1", "guild-2"]) {
    await mkdir(path.join(root, guild, `session-${guild}`), { recursive: true });
  }
  db.getClosedSessionDirs.mockImplementation(async (guildId: string, ids: string[]) =>
    ids.map((id) => ({ id, sessionDir: path.join(root, guildId, id) })),
  );
});

afterEach(async () => {
  setActiveSession("guild-1", null);
  await rm(root, { recursive: true, force: true });
});

const saved = () => clipFiles.saveUnsavedClips.mock.calls.map(([id]) => id).toSorted();

function recordHere(sessionId: string) {
  setActiveSession("guild-1", {
    sessionId,
    campaignId: "campaign-1",
    segmentCount: 0,
    startedAt: new Date(),
    control: { record: () => null, check: vi.fn(), ask: () => true, stop: () => {} },
    lastedMs: () => 0,
    stopTold: () => false,
    end: async () => "recap",
    leftVoice: Promise.resolve(),
    closed: Promise.resolve("recap" as const),
    settled: Promise.resolve(null),
    suspend: async () => {},
    postTo: () => {},
  });
}

describe("retryUnsavedClips", () => {
  it("deletes the files of a session deleted while the bot runs, once it stopped recording", async () => {
    const dir = (guild: string) => path.join(root, guild, `session-${guild}`);
    db.getDeletedSessionIds.mockImplementation(async (ids: string[]) => ids);
    recordHere("session-guild-1");

    await retryUnsavedClips(root);
    expect(existsSync(dir("guild-1"))).toBe(true);
    expect(existsSync(dir("guild-2"))).toBe(false);

    setActiveSession("guild-1", null);
    await retryUnsavedClips(root);
    expect(existsSync(dir("guild-1"))).toBe(false);
  });

  it("tries each closed session's clips once, then clears what was saved", async () => {
    const mark = path.join(root, "guild-1", "session-guild-1", "stopped.json");
    await writeFile(mark, "{}");
    await retryUnsavedClips(root);

    expect(existsSync(mark)).toBe(false);

    expect(clipFiles.saveUnsavedClips).toHaveBeenCalledWith(
      "session-guild-1",
      null,
      path.join(root, "guild-1", "session-guild-1"),
      { skip: clipFiles.busyClips, pass: expect.anything() },
    );
    expect(saved()).toEqual(["session-guild-1", "session-guild-2"]);
    expect(clipFiles.removeSavedClips).toHaveBeenCalledTimes(2);
  });

  it("notes the clips that can't be used, before it removes any directory", async () => {
    const sessionDir = path.join(root, "guild-1", "session-guild-1");
    await mkdir(path.join(sessionDir, "unusable"));
    await writeFile(path.join(sessionDir, "unusable", "a.ogg"), Buffer.alloc(1024));
    await retryUnsavedClips(root);
    expect(db.saveUnusedClips).toHaveBeenCalledWith([
      { sessionId: "session-guild-1", segmentIds: ["a"] },
    ]);
    expect(db.saveUnusedClips).toHaveBeenCalledWith([
      { sessionId: "session-guild-2", segmentIds: [] },
    ]);
    expect(db.saveUnusedClips.mock.invocationCallOrder[1]).toBeLessThan(
      clipFiles.removeSavedClips.mock.invocationCallOrder[0]!,
    );
  });

  it("finishes removing strangers' clips before it saves any", async () => {
    clipFiles.finishRemovingClips.mockRejectedValueOnce(new Error("database down"));
    await retryUnsavedClips(root);
    expect(clipFiles.finishRemovingClips).toHaveBeenCalledTimes(2);
    expect(saved()).toHaveLength(1);
  });

  it("transcribes no session that still has strangers' clips to remove", async () => {
    const sessionDir = path.join(root, "guild-1", "session-guild-1");
    db.getSessionsMissingOnlyLateClips.mockResolvedValue([{ id: "s", sessionDir }]);
    noteRemovedClips(sessionDir, ["stranger"], ["alice"]);
    await retryUnsavedClips(root);
    expect(db.startLateClipTranscription).not.toHaveBeenCalled();
    forgetRemovedClips(sessionDir);
    await retryUnsavedClips(root);
    expect(db.startLateClipTranscription).toHaveBeenCalledExactlyOnceWith("s");
  });

  it("leaves a session this process still records alone, though its row says closed", async () => {
    recordHere("session-guild-1");

    await retryUnsavedClips(root);

    expect(saved()).toEqual(["session-guild-2"]);
  });

  it("clears what a failed /start left when its session was never saved", async () => {
    const sessionDir = path.join(root, "guild-1", "session-guild-1");
    const note = path.join(sessionDir, "failed-start.json");
    await writeFile(note, JSON.stringify({ runId: "run-1" }));
    const anHourAgo = new Date(Date.now() - 60 * 60_000);
    await utimes(note, anHourAgo, anHourAgo);
    db.getClosedSessionDirs.mockResolvedValue([]);
    db.getProcessingRun.mockResolvedValue(null);

    await retryUnsavedClips(root);

    expect(db.getProcessingRun).toHaveBeenCalledExactlyOnceWith("run-1");
    expect(existsSync(sessionDir)).toBe(false);
  });

  it("never touches a session that is still recording or closing", async () => {
    db.getClosedSessionDirs.mockResolvedValue([]);

    await retryUnsavedClips(root);

    expect(db.getClosedSessionDirs).toHaveBeenCalledWith("guild-1", ["session-guild-1"]);
    expect(clipFiles.saveUnsavedClips).not.toHaveBeenCalled();
    expect(clipFiles.removeSavedClips).not.toHaveBeenCalled();
  });

  it("carries on with other sessions when one fails", async () => {
    clipFiles.saveUnsavedClips.mockRejectedValueOnce(new Error("database down"));

    await retryUnsavedClips(root);

    expect(saved()).toEqual(["session-guild-1", "session-guild-2"]);
  });

  it("ends once several sessions in a row fail", async () => {
    for (let i = 0; i < 20; i++) await mkdir(path.join(root, "guild-1", `extra-${i}`));
    db.getClosedSessionDirs.mockRejectedValue(new Error("database down"));

    await retryUnsavedClips(root);

    // For five sessions, after asking for each server's (noteAllUnusedClips).
    expect(db.getClosedSessionDirs).toHaveBeenCalledTimes(2 + 5);
  });

  it("starts no other session once the bot shuts down", async () => {
    const stopping = new AbortController();
    clipFiles.saveUnsavedClips.mockImplementation(async () => stopping.abort());
    db.getSessionsMissingOnlyLateClips.mockResolvedValue([
      { id: "settled", sessionDir: path.join(root, "guild-2", "gone") },
    ]);

    await retryUnsavedClips(root, stopping.signal);

    expect(clipFiles.saveUnsavedClips).toHaveBeenCalledOnce();
    expect(db.startLateClipTranscription).not.toHaveBeenCalled();
  });

  it("does nothing before anything was ever recorded", async () => {
    await retryUnsavedClips(path.join(root, "missing"));

    expect(clipFiles.saveUnsavedClips).not.toHaveBeenCalled();
  });
});

describe("transcribing late clips", () => {
  it("starts a session once none of its clips is left to save", async () => {
    const clips = path.join(root, "guild-1", "session", "clips");
    await mkdir(clips, { recursive: true });
    await writeFile(path.join(clips, "late.ogg"), "audio");
    db.getSessionsMissingOnlyLateClips.mockResolvedValue([
      { id: "waiting", sessionDir: path.dirname(clips) },
      { id: "settled", sessionDir: path.join(root, "guild-2", "gone") },
    ]);

    await retryUnsavedClips(root);
    expect(db.startLateClipTranscription.mock.calls).toEqual([["settled"]]);

    await rm(path.join(clips, "late.ogg"));
    await retryUnsavedClips(root);
    expect(db.startLateClipTranscription).toHaveBeenCalledWith("waiting");
  });

  it("waits for a clip still to be registered, but not for one set aside for good", async () => {
    const sessionDir = path.join(root, "guild-1", "session");
    await mkdir(path.join(sessionDir, "clips"), { recursive: true });
    await mkdir(path.join(sessionDir, "unusable"));
    await writeFile(path.join(sessionDir, "unusable", "nobodys.ogg"), "audio");
    const sidecar = path.join(sessionDir, "clips", "late.json");
    await writeFile(sidecar, "{}");
    db.getSessionsMissingOnlyLateClips.mockResolvedValue([{ id: "session", sessionDir }]);

    await retryUnsavedClips(root);
    expect(db.startLateClipTranscription).not.toHaveBeenCalled();

    await rm(sidecar);
    await retryUnsavedClips(root);
    expect(db.startLateClipTranscription).toHaveBeenCalledWith("session");
  });

  it("never fails the pass when the database can't be reached", async () => {
    db.getSessionsMissingOnlyLateClips.mockRejectedValue(new Error("database down"));

    await expect(retryUnsavedClips(root)).resolves.toBeUndefined();
  });
});

describe("startUnsavedClipRetries", () => {
  it("keeps retrying, one pass at a time, until stopped", async () => {
    let finish!: () => void;
    clipFiles.saveUnsavedClips.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const stopping = new AbortController();
    startUnsavedClipRetries({ root, intervalMs: 5, signal: stopping.signal });

    await vi.waitFor(() => expect(clipFiles.saveUnsavedClips).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(clipFiles.saveUnsavedClips).toHaveBeenCalledOnce();

    finish();
    await vi.waitFor(() =>
      expect(clipFiles.saveUnsavedClips.mock.calls.length).toBeGreaterThanOrEqual(4),
    );
    stopping.abort();
    const passes = clipFiles.saveUnsavedClips.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(clipFiles.saveUnsavedClips.mock.calls.length).toBeLessThanOrEqual(passes + 1);
  });
});
