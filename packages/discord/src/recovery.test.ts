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
  return { id, channelId: `channel-${id}`, sessionDir: `/media/${id}`, runId: `run-${id}`, status };
}

function fakeBot(guildIds: string[]): Client {
  const guilds = new Map(
    guildIds.map((id) => [id, { id, channels: { cache: new Map() } }] as const),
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

    await expect(recoverSessions(fakeBot(["guild-1"]), { retryDelayMs: 0 })).resolves.toBe(
      undefined,
    );

    const finished = worker.finishSessionShutdown.mock.calls.map(([id]) => id);
    expect(finished.filter((id) => id === "good-1")).toHaveLength(1);
    expect(finished.filter((id) => id === "good-2")).toHaveLength(1);
    // Retried a bounded number of times, then marked failed so the next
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

    await recoverSessions(fakeBot(["guild-1"]), { retryDelayMs: 0 });

    expect(worker.finishSessionShutdown).toHaveBeenCalledTimes(2);
    expect(db.failProcessingRun).not.toHaveBeenCalled();
  });

  it("keeps going when saving a session's clips throws", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("bad"), recoverable("good")]);
    clipFiles.saveUnsavedClips.mockImplementation(async (sessionId: string) => {
      if (sessionId === "bad") throw new Error("database error");
      return 0;
    });

    await recoverSessions(fakeBot(["guild-1"]), { retryDelayMs: 0 });

    expect(worker.finishSessionShutdown).toHaveBeenCalledWith("good", "run-good");
    expect(db.failProcessingRun).toHaveBeenCalledWith("run-bad", expect.any(String));
  });

  it("does not throw when marking the session failed also fails", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("bad")]);
    worker.finishSessionShutdown.mockRejectedValue(new Error("corrupt session"));
    db.failProcessingRun.mockRejectedValue(new Error("database down"));

    await expect(recoverSessions(fakeBot(["guild-1"]), { retryDelayMs: 0 })).resolves.toBe(
      undefined,
    );
  });

  it("recovers other guilds when loading one guild's sessions throws", async () => {
    db.getRecoverableSessionsForGuild.mockImplementation(async (guildId: string) => {
      if (guildId === "guild-bad") throw new Error("database error");
      return [recoverable("good")];
    });

    await recoverSessions(fakeBot(["guild-bad", "guild-good"]), { retryDelayMs: 0 });

    expect(worker.finishSessionShutdown).toHaveBeenCalledWith("good", "run-good");
  });
});
