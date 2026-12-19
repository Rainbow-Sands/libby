import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Client } from "discord.js";

const db = vi.hoisted(() => ({
  failProcessingRun: vi.fn(),
  getRecoverableSessionsForGuild: vi.fn(),
}));
const worker = vi.hoisted(() => ({
  beginSessionShutdown: vi.fn(),
  finishSessionShutdown: vi.fn(),
}));
const session = vi.hoisted(() => ({ attachRecordingSession: vi.fn() }));
const clipFiles = vi.hoisted(() => ({
  removeSavedClips: vi.fn(),
  saveUnsavedClips: vi.fn(),
}));

vi.mock("@rainbot/db", () => db);
vi.mock("@rainbot/worker", () => worker);
vi.mock("./session.ts", () => session);
vi.mock("./clip-files.ts", () => clipFiles);

const { recoverSessions } = await import("./recovery.ts");

function recoverable(id: string, status: "recording" | "closing" = "closing") {
  return {
    id,
    channelId: `channel-${id}`,
    sessionDir: `/media/${id}`,
    runId: `run-${id}`,
    status,
    startedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
}

function voiceChannel(id: string) {
  return {
    id,
    isVoiceBased: () => true,
    members: new Map([["user-1", { user: { bot: false } }]]),
  };
}

function fakeBot(guildIds: string[], channels: ReturnType<typeof voiceChannel>[] = []): Client {
  const guilds = new Map(
    guildIds.map(
      (id) => [id, { id, channels: { cache: new Map(channels.map((c) => [c.id, c])) } }] as const,
    ),
  );
  return { guilds: { cache: guilds } } as unknown as Client;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  clipFiles.saveUnsavedClips.mockResolvedValue(0);
  clipFiles.removeSavedClips.mockResolvedValue(undefined);
  worker.beginSessionShutdown.mockResolvedValue(undefined);
  worker.finishSessionShutdown.mockResolvedValue(undefined);
  db.failProcessingRun.mockResolvedValue(undefined);
});

describe("recoverSessions", () => {
  it("recovers the good sessions when one session's recovery throws, and marks it failed", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      recoverable("good-1"),
      recoverable("bad"),
      recoverable("good-2", "recording"),
    ]);
    worker.finishSessionShutdown.mockImplementation(async (sessionId: string) => {
      if (sessionId === "bad") throw new Error("corrupt session");
    });

    const { retries } = await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [0, 0] });
    await expect(retries).resolves.toBe(undefined);

    const finished = worker.finishSessionShutdown.mock.calls.map(([id]) => id);
    expect(finished.filter((id) => id === "good-1")).toHaveLength(1);
    expect(finished.filter((id) => id === "good-2")).toHaveLength(1);
    // Tried once plus 2 retries, then marked failed of times, then marked failed so the next
    // startup does not hit it again.
    expect(finished.filter((id) => id === "bad")).toHaveLength(3);
    expect(db.failProcessingRun).toHaveBeenCalledTimes(1);
    expect(db.failProcessingRun).toHaveBeenCalledWith(
      "run-bad",
      expect.stringContaining("corrupt session"),
    );
  });

  it("does not mark a session failed when a retry succeeds", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("flaky")]);
    worker.finishSessionShutdown.mockRejectedValueOnce(new Error("connection reset"));

    await (
      await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [0, 0] })
    ).retries;

    expect(worker.finishSessionShutdown).toHaveBeenCalledTimes(2);
    expect(db.failProcessingRun).not.toHaveBeenCalled();
  });

  it("keeps going when saving a session's clips throws", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("bad"), recoverable("good")]);
    clipFiles.saveUnsavedClips.mockImplementation(async (sessionId: string) => {
      if (sessionId === "bad") throw new Error("database error");
      return 0;
    });

    await (
      await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [0, 0] })
    ).retries;

    expect(worker.finishSessionShutdown).toHaveBeenCalledWith("good", "run-good");
    expect(db.failProcessingRun).toHaveBeenCalledWith("run-bad", expect.any(String));
  });

  it("does not throw when marking the session failed also fails", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("bad")]);
    worker.finishSessionShutdown.mockRejectedValue(new Error("corrupt session"));
    db.failProcessingRun.mockRejectedValue(new Error("database down"));

    const { retries } = await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [0, 0] });
    await expect(retries).resolves.toBe(undefined);
  });

  it("recovers other guilds when loading one guild's sessions throws", async () => {
    db.getRecoverableSessionsForGuild.mockImplementation(async (guildId: string) => {
      if (guildId === "guild-bad") throw new Error("database error");
      return [recoverable("good")];
    });

    await recoverSessions(fakeBot(["guild-bad", "guild-good"]), { retryDelaysMs: [0, 0] });

    expect(worker.finishSessionShutdown).toHaveBeenCalledWith("good", "run-good");
  });

  it("returns before retries finish so other sessions are not held up", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("bad"), recoverable("good")]);
    worker.finishSessionShutdown.mockImplementation(async (sessionId: string) => {
      if (sessionId === "bad") throw new Error("database restarting");
    });

    const { retries } = await recoverSessions(fakeBot(["guild-1"]), {
      retryDelaysMs: [60_000],
    });

    expect(worker.finishSessionShutdown).toHaveBeenCalledWith("good", "run-good");
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    void retries;
  });

  it("ends a session it could not reattach instead of joining voice again", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    session.attachRecordingSession.mockImplementation(() => {
      throw new Error("voice adapter error");
    });

    const { retries } = await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]), {
      retryDelaysMs: [0, 0],
    });
    await retries;

    expect(session.attachRecordingSession).toHaveBeenCalledTimes(1);
    expect(worker.beginSessionShutdown).toHaveBeenCalledWith("s1", "run-s1");
    expect(worker.finishSessionShutdown).toHaveBeenCalledWith("s1", "run-s1");
    expect(db.failProcessingRun).not.toHaveBeenCalled();
  });
});
