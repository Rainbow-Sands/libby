import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Client } from "discord.js";
import type { StopMark } from "./stop-mark.ts";

const db = vi.hoisted(() => ({
  failProcessingRun: vi.fn(),
  getCampaignRoleHolders: vi.fn(),
  getCampaignMeta: vi.fn(),
  getClosedSessionDirs: vi.fn(),
  saveUnusedClips: vi.fn(),
  getDeletedSessionIds: vi.fn(),
  getRecoverableSessionsForGuild: vi.fn(),
  getSessionPeople: vi.fn(),
  isRecordedElsewhere: vi.fn(),
  isRecordingOpen: vi.fn(async () => false),
  recordRecordingHeartbeat: vi.fn(),
  audioLimit: () => ({ days: null, problem: null }),
  getStoppedSessionWait: vi.fn(),
  settleNoSpeechNotice: vi.fn(),
  getProcessingRun: vi.fn(),
  removeEmptyRecording: vi.fn(),
}));
const worker = vi.hoisted(() => ({
  startRecordingSession: vi.fn(),
  beginSessionShutdown: vi.fn(),
  finishSessionShutdown: vi.fn(),
}));
const session = vi.hoisted(() => ({ attachRecordingSession: vi.fn() }));
const discordVoice = vi.hoisted(() => ({ getVoiceConnection: vi.fn() }));
const clipFiles = vi.hoisted(() => ({
  busyClips: new Set<string>(),
  finishRemovingClips: vi.fn(),
  listSidecarSpeakers: vi.fn(),
  removeSavedClips: vi.fn(),
  saveUnsavedClips: vi.fn(),
}));

vi.mock("@rainbot/db", async (importOriginal) => {
  const {
    canManageCampaign,
    isDatabaseTrouble,
    isDatabaseUnreachable,
    RecordingAlreadyOpenError,
    RecordingIdUsedError,
    storedErrorMessage,
  } = await importOriginal<typeof import("@rainbot/db")>();
  return {
    ...db,
    canManageCampaign,
    isDatabaseTrouble,
    isDatabaseUnreachable,
    RecordingAlreadyOpenError,
    RecordingIdUsedError,
    storedErrorMessage,
  };
});
vi.mock("@rainbot/worker", () => worker);
vi.mock("./session.ts", () => session);
vi.mock("./clip-files.ts", async (importOriginal) => {
  const { trackUpload, uploadsLeft } = await importOriginal<typeof import("./clip-files.ts")>();
  return { ...clipFiles, trackUpload, uploadsLeft };
});
vi.mock("@discordjs/voice", () => discordVoice);
const notice = vi.hoisted(() => ({
  closeRecordingNotice: vi.fn(),
  showRecording: vi.fn(
    async (_bot: unknown, _run: string, _on: boolean, _wanted: () => boolean) => {},
  ),
}));
vi.mock("./recording-notice.ts", () => notice);
// The notes on disk, by the session's directory.
const stopMarks = vi.hoisted(() => new Map<string, StopMark>());
const stopAskers = vi.hoisted(() => new Map<string, string[]>());
vi.mock("./stop-mark.ts", async () => {
  const { readRemovedClips } = await import("./removed-clips.ts");
  const { startFailed, startWasUnderway } = await import("./failed-start.ts");
  return {
    markStopped: (dir: string, stoppedAt: Date | null, { unexplained = false } = {}) => {
      if (!stopMarks.has(dir)) stopMarks.set(dir, { stoppedAt, unexplained });
    },
    recordingHadEnded: vi.fn((dir: string, runId: string) => {
      const failed = startFailed(dir, runId);
      if (!failed && !stopMarks.has(dir) && !readRemovedClips(dir)) return null;
      const mark = (!failed && stopMarks.get(dir)) || {
        stoppedAt: null,
        unexplained: failed && startWasUnderway(dir),
      };
      return { ...mark, startFailed: failed };
    }),
    markEarlierSessionsStopped: vi.fn(),
    readStopAskers: vi.fn((dir: string) => stopAskers.get(dir) ?? []),
    readStopTime: (dir: string) => stopMarks.get(dir)?.stoppedAt ?? null,
    forgetStopAskers: (dir: string) => stopAskers.delete(dir),
    removeStopNotes: (dir: string) => {
      stopMarks.delete(dir);
      stopAskers.delete(dir);
    },
  };
});
const restartNote = vi.hoisted(() => ({ removeRestartNote: vi.fn() }));
vi.mock("./restart-note.ts", () => restartNote);
const stopOutcome = vi.hoisted(() => ({ readStopOutcome: vi.fn(), outcomeTold: vi.fn() }));
vi.mock("./stop-outcome.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./stop-outcome.ts")>()),
  ...stopOutcome,
}));

const { recoverSessions } = await import("./recovery.ts");
const {
  getUnfinishedShutdown,
  getUnfinishedShutdowns,
  noteReplaced,
  noteStartedHere,
  removeUnfinishedShutdown,
  getActiveSession,
  setActiveSession,
  setTakenOver,
  wasRecordedHere,
} = await import("./recording.ts");
const { StartAttempt, StartEndedError } = await import("./start-attempt.ts");
const { trackUpload } = await import("./clip-files.ts");
const { stoppedWaitNote } = await import("./commands/dm-access.ts");
const { noteRemovedClips } = await import("./removed-clips.ts");
const { openRecording } = await import("./open-recording.ts");
const { requestStop, tryRecoveryNow, tryResumeNow } = await import("./pending-recovery.ts");
const stopMark = await import("./stop-mark.ts");
const { unsureMessage } = await import("./recovery-notice.ts");
const { STRANGERS_REASON, voiceLostNotice } = await import("./voice-connection.ts");

const CONTROL = {
  campaignName: "The Sunken Library",
  control: "dm",
  dmId: "dm-1",
  memberIds: new Set(["dm-1", "player-1"]),
  adminIds: new Set(["admin-1"]),
};

function recoverable(id: string, status: "recording" | "closing" = "closing") {
  return {
    id,
    campaignId: "campaign-1",
    campaignName: "The Sunken Library",
    channelId: `channel-${id}`,
    sessionDir: `/media/${id}`,
    runId: `run-${id}`,
    status,
    startedAt: new Date("2026-01-01T00:00:00.000Z"),
    lastHeartbeatAt: new Date() as Date | null,
  };
}

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60_000);

function voiceChannel(
  id: string,
  members: [string, { user: { bot: boolean } }][] = [["user-1", { user: { bot: false } }]],
) {
  return { id, isVoiceBased: () => true, members: new Map(members) };
}

function fakeBot(guildIds: string[], channels: ReturnType<typeof voiceChannel>[] = []): Client {
  const guilds = new Map(
    guildIds.map(
      (id) =>
        [
          id,
          {
            id,
            shardId: 0,
            available: true,
            channels: { cache: new Map(channels.map((c) => [c.id, c])) },
            voiceStates: { cache: new Map<string, { channelId: string }>() },
          },
        ] as const,
    ),
  );
  return Object.assign(new EventEmitter(), {
    guilds: { cache: guilds },
    channels: { fetch: async () => ({ isSendable: () => true, send }) },
    user: { id: "libby" },
    readyTimestamp: Date.now(),
  }) as unknown as Client;
}

// Someone's voice state once they are out of voice.
const left = (id: string) => ({ id, guild: { id: "guild-1" }, channelId: null });

const emit = (client: Client, ...args: [string, ...unknown[]]) =>
  (client as unknown as EventEmitter).emit(...args);
const leave = (client: Client, id = "libby") => emit(client, "voiceStateUpdate", {}, left(id));
// Discord still has her in voice from before the crash.
const showInVoice = (client: Client) =>
  client.guilds.cache
    .get("guild-1")!
    .voiceStates.cache.set("libby", { channelId: "channel-s1" } as never);

// The channel /start was run in.
const send = vi.fn();
const edited = vi.fn();
const takesPosts = () =>
  send.mockImplementation(async ({ content }: { content: string }) => {
    const message = {
      content,
      edit: async (next: { content: string }) => {
        edited(next.content);
        return Object.assign(message, next);
      },
    };
    return message;
  });
const posted = () => send.mock.calls.map(([message]) => (message as { content: string }).content);
const NOT_RESUMED =
  "⚠️ Libby restarted and couldn't get back to recording **The Sunken Library**, so that recording has ended. Nothing has been recorded since the restart. Use `/start` to record again.";
const NOT_RECORDING =
  "⚠️ Libby restarted and isn't recording **The Sunken Library** any more. Nothing has been recorded since the restart. Use `/start` to record again.";
// The usual words about the recap follow, by what became of the session.
const STOPPED =
  "Recording stopped. Libby hasn't been able to save the audio yet. She still has it and will keep trying. The recap has to wait until it's saved.";
const dropped = () =>
  new Error("Failed query", {
    cause: Object.assign(new Error("write CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" }),
  });

function recordHere(sessionId: string) {
  setActiveSession("guild-1", {
    sessionId,
    campaignId: "campaign-1",
    segmentCount: 0,
    startedAt: new Date(),
    voiceChannelId: () => "voice-1",
    isWaiting: () => false,
    carryOn: async () => ({ outcome: "ended" as const }),
    makeWay: async () => false,
    control: {
      record: () => null,
      refresh: async () => {},
      check: vi.fn(),
      hold: vi.fn(),
      ask: () => true,
      stop: () => {},
    },
    lastedMs: () => 0,
    stopTold: () => false,
    end: async () => "recap",
    leftVoice: Promise.resolve(),
    closed: Promise.resolve("recap" as const),
    settled: Promise.resolve(null),
    inVoice: true,
    joined: Promise.resolve(null),
    post: async () => {},
    suspend: async () => {},
    postTo: () => {},
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  setActiveSession("guild-1", null);
  takesPosts();
  stopMarks.clear();
  stopAskers.clear();
  for (const guildId of ["guild-1", "guild-bad"]) {
    for (let finish; (finish = getUnfinishedShutdown(guildId)); ) {
      removeUnfinishedShutdown(guildId, finish);
    }
  }
  db.getSessionPeople.mockResolvedValue({ userIds: ["user-1"], lastClipAt: null });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  clipFiles.listSidecarSpeakers.mockResolvedValue({
    userIds: new Set(),
    lastClipAt: null,
    complete: true,
  });
  clipFiles.saveUnsavedClips.mockResolvedValue(0);
  clipFiles.removeSavedClips.mockResolvedValue(undefined);
  worker.beginSessionShutdown.mockResolvedValue(undefined);
  worker.finishSessionShutdown.mockResolvedValue(undefined);
  db.failProcessingRun.mockResolvedValue(undefined);
  db.removeEmptyRecording.mockResolvedValue(true);
  db.getClosedSessionDirs.mockResolvedValue([]);
  db.getProcessingRun.mockResolvedValue({ notificationChannelId: "text-1" });
  db.getCampaignMeta.mockResolvedValue({
    name: "The Sunken Library",
    dmId: "dm-1",
    recordingControl: "dm",
  });
  db.getCampaignRoleHolders.mockResolvedValue({
    memberIds: ["dm-1", "player-1"],
    adminIds: ["admin-1"],
  });
  db.getDeletedSessionIds.mockResolvedValue([]);
  notice.closeRecordingNotice.mockResolvedValue(true);
  stopOutcome.readStopOutcome.mockResolvedValue("unsaved");
});

const EIO = () => {
  throw new Error("EIO: i/o error, read");
};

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
    // Tried once plus 2 retries, then marked failed so the next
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

    expect(worker.finishSessionShutdown).toHaveBeenCalledWith("good", "run-good", undefined);
    expect(db.failProcessingRun).toHaveBeenCalledWith("run-bad", expect.any(String));
  });

  it("does not throw when marking the session failed also fails", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("bad")]);
    worker.finishSessionShutdown.mockRejectedValue(new Error("corrupt session"));
    db.failProcessingRun.mockRejectedValue(new Error("database down"));

    const { retries } = await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [0, 0] });
    await expect(retries).resolves.toBe(undefined);
  });

  it("closes a session it gave up on once the database is back, without joining voice", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      recoverable("s1", "recording"),
      recoverable("s2", "closing"),
    ]);
    worker.beginSessionShutdown.mockRejectedValue(new Error("database down"));
    worker.finishSessionShutdown.mockRejectedValue(new Error("database down"));
    db.failProcessingRun.mockRejectedValue(new Error("database down"));
    await (
      await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [0] })
    ).retries;

    // Still down: both stay for the next pass.
    expect(getUnfinishedShutdowns()).toHaveLength(2);
    await Promise.allSettled(getUnfinishedShutdowns().map((finish) => finish()));
    expect(getUnfinishedShutdowns()).toHaveLength(2);

    worker.beginSessionShutdown.mockResolvedValue(undefined);
    worker.finishSessionShutdown.mockReset().mockResolvedValue(undefined);
    db.failProcessingRun.mockClear();
    // /stop and the pass at the same moment close it once.
    await Promise.all(
      [...getUnfinishedShutdowns(), ...getUnfinishedShutdowns()].map((finish) => finish()),
    );

    expect(worker.finishSessionShutdown.mock.calls.toSorted()).toEqual([
      ["s1", "run-s1", undefined],
      ["s2", "run-s2", undefined],
    ]);
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(getUnfinishedShutdowns()).toEqual([]);
  });

  it("marks a session it gave up on failed when only the session itself is the trouble", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("bad")]);
    worker.finishSessionShutdown.mockRejectedValue(new Error("corrupt session"));
    db.failProcessingRun.mockRejectedValueOnce(new Error("database down"));
    await (
      await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [0] })
    ).retries;

    vi.useFakeTimers();
    try {
      const pass = getUnfinishedShutdown("guild-1")!;
      db.failProcessingRun.mockClear();
      // Pressing /stop again and again is not several passes.
      await expect(pass()).rejects.toThrow("corrupt session");
      await expect(pass()).rejects.toThrow("corrupt session");
      await expect(pass()).rejects.toThrow("corrupt session");
      vi.setSystemTime(Date.now() + 5 * 60_000);
      await expect(pass()).rejects.toThrow("corrupt session");
      expect(db.failProcessingRun).not.toHaveBeenCalled();
      vi.setSystemTime(Date.now() + 5 * 60_000);
      await expect(pass()).resolves.toMatchObject({ outcome: "failed" });
    } finally {
      vi.useRealTimers();
    }

    expect(db.failProcessingRun).toHaveBeenLastCalledWith(
      "run-bad",
      expect.stringContaining("corrupt session"),
    );
    expect(getUnfinishedShutdown("guild-1")).toBeNull();
  });

  it("keeps a session it closes later open through dropped connections", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1")]);
    worker.finishSessionShutdown.mockRejectedValue(new Error("corrupt session"));
    db.failProcessingRun.mockRejectedValueOnce(dropped());
    await (
      await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [0] })
    ).retries;
    db.failProcessingRun.mockClear();
    worker.finishSessionShutdown.mockRejectedValue(dropped());

    vi.useFakeTimers();
    try {
      for (let pass = 0; pass < 5; pass++) {
        vi.setSystemTime(Date.now() + 5 * 60_000);
        await expect(getUnfinishedShutdown("guild-1")!()).rejects.toThrow("Failed query");
      }
    } finally {
      vi.useRealTimers();
    }
    worker.finishSessionShutdown.mockResolvedValue(undefined);
    await expect(getUnfinishedShutdown("guild-1")!()).resolves.toMatchObject({
      outcome: "unsaved",
    });

    expect(db.failProcessingRun).not.toHaveBeenCalled();
    expect(getUnfinishedShutdowns()).toEqual([]);
  });

  it("closes the sessions of a guild it could not load, but none started since", async () => {
    db.getRecoverableSessionsForGuild.mockRejectedValueOnce(new Error("database error"));
    await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [] });
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      recoverable("old", "recording"),
      recoverable("new", "recording"),
      // Its row says it began later: the database's clock is ahead.
      { ...recoverable("just-before", "recording"), startedAt: new Date(Date.now() + 60_000) },
    ]);
    noteStartedHere("new");

    await expect(getUnfinishedShutdown("guild-1")!()).resolves.toMatchObject({
      outcome: "unknown",
    });

    expect(worker.finishSessionShutdown.mock.calls).toEqual([
      ["old", "run-old", undefined],
      ["just-before", "run-just-before", undefined],
    ]);
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(getUnfinishedShutdowns()).toEqual([]);
  });

  it("recovers other guilds when loading one guild's sessions throws", async () => {
    db.getRecoverableSessionsForGuild.mockImplementation(async (guildId: string) => {
      if (guildId === "guild-bad") throw new Error("database error");
      return [recoverable("good")];
    });

    await (
      await recoverSessions(fakeBot(["guild-bad", "guild-good"]), { retryDelaysMs: [0, 0] })
    ).retries;

    expect(worker.finishSessionShutdown).toHaveBeenCalledWith("good", "run-good", undefined);
  });

  it("returns before retries finish so other sessions are not held up", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("bad"), recoverable("good")]);
    worker.finishSessionShutdown.mockImplementation(async (sessionId: string) => {
      if (sessionId === "bad") throw new Error("database restarting");
    });

    const { retries } = await recoverSessions(fakeBot(["guild-1"]), {
      retryDelaysMs: [60_000],
    });

    expect(worker.finishSessionShutdown).toHaveBeenCalledWith("good", "run-good", undefined);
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
    expect(worker.finishSessionShutdown).toHaveBeenCalledWith("s1", "run-s1", undefined);
    expect(db.failProcessingRun).not.toHaveBeenCalled();
  });
  it("resumes a recording session in its voice channel with its clip count and start time", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    const channel = voiceChannel("channel-s1");
    const bot = fakeBot(["guild-1"], [channel]);

    await recoverSessions(bot, { retryDelaysMs: [0] });

    // Left to the session, once it is back in voice.
    expect(clipFiles.saveUnsavedClips).not.toHaveBeenCalled();
    expect(session.attachRecordingSession).toHaveBeenCalledExactlyOnceWith(
      bot,
      channel,
      "guild-1",
      "channel-s1",
      "s1",
      "run-s1",
      "/media/s1",
      "campaign-1",
      {
        people: new Set(["user-1"]),
        peopleComplete: true,
        awaySince: expect.any(Date),
        lastClipAt: expect.any(Number),
        waited: null,
        campaignName: "The Sunken Library",
        noticeUpdated: expect.any(Promise),
      },
      new Date("2026-01-01T00:00:00.000Z"),
      CONTROL,
    );
    expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    // Still recording, so the notice keeps its Stop recording button.
    expect(notice.closeRecordingNotice).not.toHaveBeenCalled();
  });

  it("says in the log when the folder of a session it resumes is missing", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("the folders of 1 are missing: /media/s1."),
    );
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("finishes a closing session without marking it closing again, and removes its saved clips", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "closing")]);

    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));

    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).toHaveBeenCalledWith("s1", "run-s1", undefined);
    expect(clipFiles.removeSavedClips).toHaveBeenCalledWith("s1", "/media/s1");
    // The recording stopped in the crash; when exactly isn't known.
    expect(notice.closeRecordingNotice).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "run-s1",
      "Libby hasn't been able to save the audio yet. She still has it and will keep trying. The recap has to wait until it's saved.",
      { noTranscript: false },
    );
    expect(stopOutcome.outcomeTold).toHaveBeenCalledExactlyOnceWith("s1", "unsaved");
  });

  it("never rejoins a session stopped while the database was down", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    const stoppedAt = new Date("2026-01-01T03:02:00.000Z");
    stopMarks.set("/media/s1", { stoppedAt, unexplained: false });
    // The database goes away again: the note stays for the next try.
    worker.finishSessionShutdown.mockRejectedValueOnce(new Error("database down"));

    const { retries } = await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]), {
      retryDelaysMs: [0],
    });
    expect(stopMarks.has("/media/s1")).toBe(true);
    await retries;

    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.beginSessionShutdown).toHaveBeenCalledWith("s1", "run-s1");
    expect(worker.finishSessionShutdown).toHaveBeenLastCalledWith("s1", "run-s1", stoppedAt);
    expect(stopMarks.has("/media/s1")).toBe(false);
    expect(notice.closeRecordingNotice).toHaveBeenLastCalledWith(
      expect.anything(),
      "run-s1",
      expect.any(String),
      { durationMs: (3 * 60 + 2) * 60_000, noTranscript: false },
    );
  });

  it("tells how long she recorded, not when the session ended in the database", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    const stoppedAt = new Date("2026-01-01T03:02:00.000Z");
    const recordedUntil = new Date("2026-01-01T02:00:00.000Z");
    stopMarks.set("/media/s1", { stoppedAt, recordedUntil, unexplained: false });

    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));

    expect(worker.finishSessionShutdown).toHaveBeenLastCalledWith("s1", "run-s1", stoppedAt);
    expect(notice.closeRecordingNotice).toHaveBeenLastCalledWith(
      expect.anything(),
      "run-s1",
      expect.any(String),
      { durationMs: 2 * 60 * 60_000, noTranscript: false },
    );
  });

  it.each([
    [
      "only other people are there",
      () =>
        fakeBot(["guild-1"], [voiceChannel("channel-s1", [["mallory", { user: { bot: false } }]])]),
    ],
    [
      "six hours were over",
      () => {
        db.getRecoverableSessionsForGuild.mockResolvedValue([
          { ...recoverable("s1", "recording"), lastHeartbeatAt: hoursAgo(6) },
        ]);
        return fakeBot(["guild-1"], [voiceChannel("channel-s1")]);
      },
    ],
    [
      "it stayed unsure whose a clip is",
      () => {
        clipFiles.listSidecarSpeakers.mockResolvedValue({
          userIds: new Set(),
          lastClipAt: null,
          complete: false,
        });
        return fakeBot(
          ["guild-1"],
          [voiceChannel("channel-s1", [["mallory", { user: { bot: false } }]])],
        );
      },
    ],
    ["its channel is gone", () => fakeBot(["guild-1"], [])],
    [
      "it can't be attached",
      () => {
        session.attachRecordingSession.mockImplementation(() => {
          throw new Error("voice adapter error");
        });
        return fakeBot(["guild-1"], [voiceChannel("channel-s1")]);
      },
    ],
  ])("doesn't resume after another restart a session ended because %s", async (_why, bot) => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    worker.beginSessionShutdown.mockRejectedValue(new Error("database down"));
    db.failProcessingRun.mockRejectedValue(new Error("database down"));
    await (
      await recoverSessions(bot(), { retryDelaysMs: [] })
    ).retries;
    expect(stopMarks.get("/media/s1")).toEqual({ stoppedAt: null, unexplained: true });

    // The restart, with everyone back in voice and the database answering.
    for (const finish of getUnfinishedShutdowns()) removeUnfinishedShutdown("guild-1", finish);
    session.attachRecordingSession.mockReset();
    worker.beginSessionShutdown.mockResolvedValue(undefined);
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).toHaveBeenCalledExactlyOnceWith("s1", "run-s1", undefined);
    expect(stopMarks.size).toBe(0);
    // Nobody had asked for that, and nobody was told yet.
    expect(posted()).toEqual([NOT_RESUMED]);
  });

  describe("when someone asked an earlier process to stop, and nobody could check them", () => {
    const recover = async (retryDelaysMs: number[] = []) => {
      db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
      const bot = fakeBot(["guild-1"], [voiceChannel("channel-s1")]);
      await (
        await recoverSessions(bot, { retryDelaysMs })
      ).retries;
    };

    it("ends it and tells everyone, without a word about the restart, if they may stop it", async () => {
      stopAskers.set("/media/s1", ["player-1", "dm-1"]);
      await recover();
      expect(session.attachRecordingSession).not.toHaveBeenCalled();
      expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
      expect(posted()).toEqual([STOPPED]);
      expect(stopAskers.size).toBe(0);
    });

    it("tells everyone once, when Discord takes it only later", async () => {
      vi.useFakeTimers();
      try {
        send.mockRejectedValueOnce(new Error("Service Unavailable"));
        stopAskers.set("/media/s1", ["dm-1"]);
        await recover();
        await vi.advanceTimersByTimeAsync(60 * 60_000);
      } finally {
        vi.useRealTimers();
      }
      expect(posted()).toEqual([STOPPED, STOPPED]);
      // By which Discord knows the second as the first, had it taken that.
      const [[first], [second]] = send.mock.calls;
      expect(first).toMatchObject({
        enforceNonce: true,
        nonce: expect.stringMatching(/^.{8,25}$/),
      });
      expect(second.nonce).toBe(first.nonce);
    });

    it.each([
      ["recap", "Recording stopped. The recap will be posted here when it's ready."],
      ["silent", "Recording stopped. Libby didn't hear anyone speak, so there won't be a recap."],
      ["finished", "Recording stopped."],
    ] as const)("says what becomes of it: %s", async (outcome, content) => {
      stopOutcome.readStopOutcome.mockResolvedValue(outcome);
      stopAskers.set("/media/s1", ["dm-1"]);
      await recover();
      expect(posted()).toEqual([content]);
      expect(stopOutcome.outcomeTold).toHaveBeenCalledWith("s1", outcome);
    });

    it("says that the recap waits for a subscription when it does", async () => {
      stopOutcome.readStopOutcome.mockResolvedValue("recap");
      db.getStoppedSessionWait.mockResolvedValue({
        waits: true,
        campaignId: "campaign-1",
        transcribed: false,
      });
      stopAskers.set("/media/s1", ["dm-1"]);
      await recover();
      expect(posted()).toEqual([`Recording stopped. ${stoppedWaitNote("campaign-1")}`]);
    });

    it("says so in the same message once an upload that was still going has ended", async () => {
      stopOutcome.readStopOutcome.mockResolvedValueOnce("unsaved").mockResolvedValue("recap");
      let upload!: () => void;
      trackUpload("s1", new Promise<void>((resolve) => (upload = resolve)));
      stopAskers.set("/media/s1", ["dm-1"]);
      await recover();
      expect(posted()).toEqual([STOPPED]);
      upload();
      await vi.waitFor(() =>
        expect(edited.mock.calls).toEqual([
          ["Recording stopped. The recap will be posted here when it's ready."],
        ]),
      );
      expect(posted()).toHaveLength(1);
    });

    it("still tells everyone when closing it fails first, also after another restart", async () => {
      stopAskers.set("/media/s1", ["dm-1"]);
      worker.beginSessionShutdown.mockRejectedValueOnce(dropped());
      await recover([0]);
      expect(posted()).toEqual([STOPPED]);

      send.mockClear();
      stopAskers.set("/media/s1", ["dm-1"]);
      worker.beginSessionShutdown.mockRejectedValueOnce(dropped());
      await recover();
      for (const finish of getUnfinishedShutdowns()) removeUnfinishedShutdown("guild-1", finish);
      expect(posted()).toEqual([]);
      await recover();
      expect(posted()).toEqual([STOPPED]);
    });

    it("says nothing when someone else stopped it before the restart", async () => {
      stopAskers.set("/media/s1", ["dm-1"]);
      stopMarks.set("/media/s1", { stoppedAt: new Date(), unexplained: false });
      await recover();
      expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
      expect(posted()).toEqual([]);
      expect(db.getCampaignRoleHolders).not.toHaveBeenCalled();
    });

    it("leaves telling everyone to a /stop that waits for it", async () => {
      vi.useFakeTimers();
      try {
        stopAskers.set("/media/s1", ["dm-1"]);
        db.getRecoverableSessionsForGuild.mockRejectedValueOnce(dropped());
        db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
        const { retries } = await recoverSessions(
          fakeBot(["guild-1"], [voiceChannel("channel-s1")]),
          { retryDelaysMs: [60_000] },
        );
        const tried = tryRecoveryNow("guild-1", { tellsAll: true });
        await vi.advanceTimersByTimeAsync(0);
        await expect(tried).resolves.toMatchObject({
          settled: true,
          closed: [{ sessionId: "s1" }],
        });
        await retries;
      } finally {
        vi.useRealTimers();
      }
      expect(posted()).toEqual([]);
    });

    it("resumes it and forgets them if they may not", async () => {
      stopAskers.set("/media/s1", ["player-1"]);
      await recover();
      expect(session.attachRecordingSession).toHaveBeenCalledOnce();
      expect(stopAskers.size).toBe(0);
    });

    it("keeps them while that can't be checked", async () => {
      stopAskers.set("/media/s1", ["dm-1"]);
      db.getCampaignMeta.mockRejectedValue(dropped());
      await recover();
      expect(session.attachRecordingSession).not.toHaveBeenCalled();
      expect(stopAskers.get("/media/s1")).toEqual(["dm-1"]);
    });
  });

  describe.each(["recordingHadEnded", "readStopAskers"] as const)(
    "while the disk can't read the notes of a stop (%s)",
    (read) => {
      const recover = async () => {
        db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
        const { retries } = await recoverSessions(
          fakeBot(["guild-1"], [voiceChannel("channel-s1")]),
          { retryDelaysMs: [5] },
        );
        expect(session.attachRecordingSession).not.toHaveBeenCalled();
        expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
        await retries;
      };

      it("waits, and resumes once it can", async () => {
        vi.mocked(stopMark[read]).mockImplementationOnce(EIO);
        await recover();
        expect(session.attachRecordingSession).toHaveBeenCalledOnce();
      });

      const waitSixHours = async () => {
        vi.useFakeTimers();
        const works = vi.mocked(stopMark[read]).getMockImplementation()!;
        vi.mocked(stopMark[read]).mockImplementation(EIO);
        try {
          db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
          const { retries } = await recoverSessions(
            fakeBot(["guild-1"], [voiceChannel("channel-s1")]),
          );
          await vi.advanceTimersByTimeAsync(5.9 * 60 * 60_000);
          expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
          expect(stopMarks.size).toBe(0);
          await vi.advanceTimersByTimeAsync(0.2 * 60 * 60_000);
          await retries;
        } finally {
          vi.mocked(stopMark[read]).mockImplementation(works as never);
          vi.useRealTimers();
        }
      };

      it("asks again for as long as the six hours run, and then closes the session", async () => {
        await waitSixHours();
        expect(session.attachRecordingSession).not.toHaveBeenCalled();
        expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
        expect(db.failProcessingRun).not.toHaveBeenCalled();
        // Someone may have stopped it before the restart.
        expect(posted()).toEqual([NOT_RECORDING]);
      });

      it("says so without a name for the campaign when it isn't known", async () => {
        db.getCampaignMeta.mockRejectedValue(new Error("database down"));
        await waitSixHours();
        expect(posted()).toEqual([NOT_RECORDING.replace(" **The Sunken Library**", "")]);
      });

      it("closes a session that was closing already without waiting, at the time it stopped", async () => {
        const stoppedAt = new Date("2026-01-01T03:02:00.000Z");
        stopMarks.set("/media/s1", { stoppedAt, unexplained: false });
        const works = vi.mocked(stopMark[read]).getMockImplementation()!;
        vi.mocked(stopMark[read]).mockImplementation(EIO);
        try {
          db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "closing")]);
          await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [] });
        } finally {
          vi.mocked(stopMark[read]).mockImplementation(works as never);
        }
        expect(worker.finishSessionShutdown).toHaveBeenCalledExactlyOnceWith(
          "s1",
          "run-s1",
          stoppedAt,
        );
      });

      it("blames the restart when a later try could read them", async () => {
        vi.mocked(stopMark[read]).mockImplementationOnce(EIO);
        session.attachRecordingSession.mockImplementation(() => {
          throw new Error("voice adapter error");
        });
        await recover();
        expect(posted()).toEqual([NOT_RESUMED]);
      });
    },
  );

  it("looks for the note once more right before it joins voice", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    db.getSessionPeople.mockImplementation(async () => {
      stopMarks.set("/media/s1", { stoppedAt: null, unexplained: false });
      return { userIds: ["user-1"], lastClipAt: null };
    });
    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    expect(posted()).toEqual([]);
  });

  it("still resumes when who may stop can't be read, and leaves that to the session", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    db.getCampaignRoleHolders.mockRejectedValue(new Error("database down"));

    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));

    expect(session.attachRecordingSession.mock.calls[0]!.at(-1)).toBeNull();
  });

  it("removes saved clips even when finishing the session fails", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "closing")]);
    worker.finishSessionShutdown.mockRejectedValue(new Error("database down"));

    await (
      await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [] })
    ).retries;

    expect(clipFiles.removeSavedClips).toHaveBeenCalledWith("s1", "/media/s1");
  });

  it("rejoins voice while another guild's clips are still uploading", async () => {
    db.getRecoverableSessionsForGuild.mockImplementation(async (guildId: string) => [
      guildId === "guild-1" ? recoverable("good", "closing") : recoverable("s1", "recording"),
    ]);
    const saving = Promise.withResolvers<number>();
    clipFiles.saveUnsavedClips.mockReturnValueOnce(saving.promise);
    const recovering = recoverSessions(
      fakeBot(["guild-1", "guild-2"], [voiceChannel("channel-s1")]),
    );
    await vi.waitFor(() => expect(session.attachRecordingSession).toHaveBeenCalledOnce());
    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    saving.resolve(1);
    await recovering;
    expect(worker.finishSessionShutdown).toHaveBeenCalledWith("good", "run-good", undefined);
  });

  it("ends a session with only other people in its channel, and says so", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    const strangers = voiceChannel("channel-s1", [["mallory", { user: { bot: false } }]]);

    await recoverSessions(fakeBot(["guild-1"], [strangers]));

    // Never in voice, and everything recorded is kept.
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(clipFiles.saveUnsavedClips).toHaveBeenCalledWith("s1", "run-s1", "/media/s1");
    expect(worker.finishSessionShutdown).toHaveBeenCalledWith("s1", "run-s1", undefined);
    await vi.waitFor(() => expect(posted()).toEqual([voiceLostNotice(STRANGERS_REASON)]));
  });

  it("counts someone whose only clip never reached the database as one of its people", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    db.getSessionPeople.mockResolvedValue({ userIds: [], lastClipAt: null });
    clipFiles.listSidecarSpeakers.mockResolvedValue({
      userIds: new Set(["user-1"]),
      lastClipAt: new Date(),
      complete: false,
    });
    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));
    expect(session.attachRecordingSession.mock.calls[0]![8]).toMatchObject({
      people: new Set(["user-1"]),
      peopleComplete: false,
    });
  });

  describe("when a clip on disk doesn't say yet whose it is", () => {
    const guest = [["guest", { user: { bot: false } }]] as Parameters<typeof voiceChannel>[1];
    const unread = { userIds: new Set<string>(), lastClipAt: null, complete: false };
    beforeEach(() => {
      db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
      clipFiles.listSidecarSpeakers.mockResolvedValue(unread);
    });

    it("asks again before it takes who is there for strangers", async () => {
      const bot = fakeBot(["guild-1"], [voiceChannel("channel-s1", guest)]);
      clipFiles.listSidecarSpeakers.mockResolvedValueOnce(unread).mockResolvedValue({
        userIds: new Set(["guest"]),
        lastClipAt: new Date(),
        complete: true,
      });
      const { retries } = await recoverSessions(bot, { retryDelaysMs: [0, 0, 0] });
      await retries;
      expect(session.attachRecordingSession).toHaveBeenCalledOnce();
      expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
      expect(posted()).toEqual([]);
    });

    it("has the notice say that nothing is recorded, until the session has it", async () => {
      const edit = Promise.withResolvers<void>();
      notice.showRecording.mockReturnValueOnce(edit.promise);
      const bot = fakeBot(["guild-1"], [voiceChannel("channel-s1", guest)]);
      clipFiles.listSidecarSpeakers
        .mockResolvedValueOnce(unread)
        .mockResolvedValue({ ...unread, userIds: new Set(["guest"]), complete: true });
      const { retries } = await recoverSessions(bot, { retryDelaysMs: [0, 0, 0] });
      expect(notice.showRecording).toHaveBeenCalledExactlyOnceWith(
        bot,
        "run-s1",
        false,
        expect.any(Function),
      );
      const wanted = notice.showRecording.mock.lastCall![3];
      expect(wanted()).toBe(true);
      await retries;
      expect(wanted()).toBe(false);
      // The session's own edits wait for the one under way.
      let settled = false;
      const { noticeUpdated } = session.attachRecordingSession.mock.calls[0]![8] as {
        noticeUpdated: Promise<unknown>;
      };
      void noticeUpdated.then(() => (settled = true));
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      edit.reject(new Error("Discord is down"));
      await vi.waitFor(() => expect(settled).toBe(true));
    });

    it("closes the notice only after such an edit", async () => {
      const edit = Promise.withResolvers<void>();
      notice.showRecording.mockReturnValueOnce(edit.promise);
      const bot = fakeBot(["guild-1"], [voiceChannel("channel-s1", guest)]);
      const { retries } = await recoverSessions(bot, { retryDelaysMs: [0] });
      await vi.waitFor(() => expect(worker.finishSessionShutdown).toHaveBeenCalled());
      await new Promise((resolve) => setImmediate(resolve));
      expect(notice.closeRecordingNotice).not.toHaveBeenCalled();
      edit.resolve();
      await retries;
      expect(notice.closeRecordingNotice).toHaveBeenCalled();
    });

    describe("for longer", () => {
      const UNSURE = unsureMessage("The Sunken Library");
      beforeEach(() => void vi.useFakeTimers());
      afterEach(() => vi.useRealTimers());

      it("tells them after about a minute, once, and at the end what became of it", async () => {
        const beatAt = new Date();
        db.getRecoverableSessionsForGuild.mockResolvedValue([
          { ...recoverable("s1", "recording"), lastHeartbeatAt: beatAt },
        ]);
        const bot = fakeBot(["guild-1"], [voiceChannel("channel-s1", guest)]);
        const { retries } = await recoverSessions(bot);
        await vi.advanceTimersByTimeAsync(40_000);
        expect(posted()).toEqual([]);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(posted()).toEqual([UNSURE]);
        // The pages say so too, and the six hours don't start again.
        expect(db.recordRecordingHeartbeat).toHaveBeenLastCalledWith("s1", "run-s1", {
          voiceLostAt: beatAt,
        });
        // So her return is announced, also if an earlier one was already.
        expect(restartNote.removeRestartNote).toHaveBeenCalledExactlyOnceWith("/media/s1");
        await vi.advanceTimersByTimeAsync(15 * 60_000);
        await retries;
        expect(posted()).toEqual([UNSURE, NOT_RESUMED]);
      });

      it("takes that back when a /start takes over", async () => {
        const takenBack = vi.fn();
        send.mockResolvedValue({ delete: takenBack });
        const bot = fakeBot(["guild-1"], [voiceChannel("channel-s1", guest)]);
        const { retries } = await recoverSessions(bot);
        await vi.advanceTimersByTimeAsync(70_000);
        expect(posted()).toEqual([UNSURE]);
        setTakenOver("s1", "done");
        recordHere("newer");
        noteReplaced("s1");
        await vi.advanceTimersByTimeAsync(30_000);
        await retries;
        setTakenOver("s1", null);
        expect(takenBack).toHaveBeenCalledOnce();
        expect(posted()).toEqual([UNSURE]);
      });

      it("doesn't keep a /start from recording by the beats it sends meanwhile", async () => {
        const { RecordingAlreadyOpenError } = await import("@rainbot/db");
        const bot = fakeBot(["guild-1"], [voiceChannel("channel-s1", guest)]);
        const { retries } = await recoverSessions(bot);
        expect(db.recordRecordingHeartbeat).toHaveBeenCalled();
        // As the database sees it: it beat lately, after this process started.
        db.isRecordedElsewhere.mockResolvedValue(true);
        worker.startRecordingSession
          .mockRejectedValueOnce(new RecordingAlreadyOpenError("guild-1"))
          .mockResolvedValue("run-newer");
        const attach = vi.fn(() => recordHere("newer"));
        const input = { id: "newer", runId: "run-newer", guildId: "guild-1", channelId: "v" };
        await expect(
          openRecording(bot, { ...input, campaignId: "c", sessionDir: "/media/newer" }, attach),
        ).resolves.toBe(true);
        expect(attach).toHaveBeenCalledOnce();
        expect(worker.beginSessionShutdown).toHaveBeenCalledWith("s1", "run-s1");
        await vi.advanceTimersByTimeAsync(60_000);
        await retries;
        setTakenOver("s1", null);
        expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
      });

      it("doesn't beat for a session that another process records", async () => {
        // One no other test here has seen.
        db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s9", "recording")]);
        db.isRecordedElsewhere.mockResolvedValue(true);
        const bot = fakeBot(["guild-1"], [voiceChannel("channel-s9", guest)]);
        const { retries } = await recoverSessions(bot);
        expect(db.recordRecordingHeartbeat).not.toHaveBeenCalled();
        expect(wasRecordedHere("s9")).toBe(false);
        // Once that one is gone, she does.
        db.isRecordedElsewhere.mockResolvedValue(false);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(db.recordRecordingHeartbeat).toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(15 * 60_000);
        await retries;
      });

      it("isn't told any more once a /start takes over", async () => {
        send.mockRejectedValueOnce(new Error("Discord is away"));
        const bot = fakeBot(["guild-1"], [voiceChannel("channel-s1", guest)]);
        const { retries } = await recoverSessions(bot);
        while (!send.mock.calls.length) await vi.advanceTimersByTimeAsync(1_000);
        setTakenOver("s1", "done");
        recordHere("newer");
        noteReplaced("s1");
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        await retries;
        setTakenOver("s1", null);
        expect(send).toHaveBeenCalledOnce();
      });

      it("records again as soon as someone from the session joins", async () => {
        const takenBack = vi.fn();
        send.mockResolvedValue({ delete: takenBack });
        const channel = voiceChannel("channel-s1", guest);
        const bot = fakeBot(["guild-1"], [channel]);
        const { retries } = await recoverSessions(bot);
        await vi.advanceTimersByTimeAsync(70_000);
        channel.members.set("user-1", { user: { bot: false } });
        emit(
          bot,
          "voiceStateUpdate",
          {},
          { id: "user-1", channelId: channel.id, guild: { id: "guild-1" } },
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(session.attachRecordingSession).toHaveBeenCalledOnce();
        await retries;
        expect(bot.listenerCount("voiceStateUpdate")).toBe(0);
        // Her return answers it.
        expect(takenBack).not.toHaveBeenCalled();
      });
    });

    it("closes the session with what it has after the usual tries, and says so truly", async () => {
      const bot = fakeBot(["guild-1"], [voiceChannel("channel-s1", guest)]);
      const { retries } = await recoverSessions(bot, { retryDelaysMs: [0, 0] });
      await retries;
      expect(clipFiles.listSidecarSpeakers).toHaveBeenCalledTimes(3);
      expect(session.attachRecordingSession).not.toHaveBeenCalled();
      expect(worker.finishSessionShutdown).toHaveBeenCalledExactlyOnceWith(
        "s1",
        "run-s1",
        undefined,
      );
      expect(db.failProcessingRun).not.toHaveBeenCalled();
      expect(posted()).toEqual([NOT_RESUMED]);
    });
  });

  it("resumes a retried session in the channel Libby was moved to meanwhile", async () => {
    const bot = fakeBot(["guild-1"], [voiceChannel("channel-s1"), voiceChannel("channel-moved")]);
    const guild = bot.guilds.cache.get("guild-1")!;
    db.getRecoverableSessionsForGuild
      .mockResolvedValueOnce([recoverable("s1", "recording")])
      .mockImplementationOnce(async () => {
        emit(bot, "voiceStateUpdate", {}, { id: "libby", channelId: "channel-moved", guild });
        throw new Error("a passing error");
      })
      .mockResolvedValue([recoverable("s1", "recording")]);
    const { retries } = await recoverSessions(bot, { retryDelaysMs: [0] });
    await retries;
    expect(session.attachRecordingSession.mock.calls.map((call) => call[3])).toEqual([
      "channel-moved",
    ]);
  });

  it("resumes with one of the session's people among others", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    const channel = voiceChannel("channel-s1", [
      ["mallory", { user: { bot: false } }],
      ["user-1", { user: { bot: false } }],
    ]);
    await recoverSessions(fakeBot(["guild-1"], [channel]));
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("resumes just under six hours after the last beat or the last clip", async () => {
    const just = new Date(Date.now() - 6 * 60 * 60_000 + 60_000);
    db.getSessionPeople.mockImplementation(async (id: string) => ({
      userIds: ["user-1"],
      lastClipAt: id === "good" ? just : null,
    }));
    db.getRecoverableSessionsForGuild.mockImplementation(async (guildId: string) => [
      guildId === "guild-1"
        ? { ...recoverable("s1", "recording"), lastHeartbeatAt: just }
        : { ...recoverable("good", "recording"), lastHeartbeatAt: null },
    ]);
    await recoverSessions(
      fakeBot(["guild-1", "guild-2"], [voiceChannel("channel-s1"), voiceChannel("channel-good")]),
    );
    expect(session.attachRecordingSession).toHaveBeenCalledTimes(2);
  });

  it("counts six hours from when nothing was recorded, not from beats sent since", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      { ...recoverable("s1", "recording"), voiceLostAt: hoursAgo(7) },
    ]);
    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
  });

  it.each([
    ["its voice channel is gone", [] as ReturnType<typeof voiceChannel>[], new Date()],
    ["the bot was away for six hours", [voiceChannel("channel-s1")], hoursAgo(6)],
  ])("ends a recording session when %s", async (_case, channels, lastHeartbeatAt) => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      { ...recoverable("s1", "recording"), lastHeartbeatAt },
    ]);

    await recoverSessions(fakeBot(["guild-1"], channels));

    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.beginSessionShutdown).toHaveBeenCalledWith("s1", "run-s1");
    expect(worker.finishSessionShutdown).toHaveBeenCalledWith("s1", "run-s1", undefined);
    expect(clipFiles.removeSavedClips).toHaveBeenCalledWith("s1", "/media/s1");
  });

  it.each([
    ["into an empty channel, where the normal grace period applies", [], new Date()],
    ["just under six hours after the last beat", undefined, hoursAgo(5.99)],
    ["a session that began lately and never beat", undefined, null],
  ])("resumes %s", async (_case, members, lastHeartbeatAt) => {
    const startedAt = lastHeartbeatAt ? hoursAgo(20) : hoursAgo(1);
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      { ...recoverable("s1", "recording"), startedAt, lastHeartbeatAt },
    ]);
    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1", members)]));
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
  });

  it("resumes a session that recorded all along while the database heard no beat", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      { ...recoverable("s1", "recording"), lastHeartbeatAt: hoursAgo(6.2) },
    ]);
    db.getSessionPeople.mockResolvedValue({ userIds: ["user-1"], lastClipAt: hoursAgo(0.03) });
    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("counts a clip on disk that the database never heard of as a sign of life", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      { ...recoverable("s1", "recording"), lastHeartbeatAt: hoursAgo(6.2) },
    ]);
    clipFiles.listSidecarSpeakers.mockResolvedValue({
      userIds: new Set(["user-1"]),
      lastClipAt: hoursAgo(0.03),
      complete: true,
    });
    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("goes back to the channel Discord shows her in, if she was moved unsaved", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    const channels = [voiceChannel("channel-s1"), voiceChannel("channel-moved")];
    const client = fakeBot(["guild-1"], channels);
    client.guilds.cache
      .get("guild-1")!
      .voiceStates.cache.set("libby", { channelId: "channel-moved" } as never);
    await recoverSessions(client);
    const [, joined, , channelId] = session.attachRecordingSession.mock.calls[0]!;
    expect([joined.id, channelId]).toEqual(["channel-moved", "channel-moved"]);
  });

  it("lets a session that registered itself before failing to attach end itself", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    const end = vi.fn(async () => "recap" as const);
    session.attachRecordingSession.mockImplementation(() => {
      setActiveSession("guild-1", {
        sessionId: "s1",
        campaignId: "campaign-1",
        segmentCount: 0,
        startedAt: new Date(),
        voiceChannelId: () => "voice-1",
        isWaiting: () => false,
        carryOn: async () => ({ outcome: "ended" as const }),
        makeWay: async () => false,
        control: {
          record: () => null,
          refresh: async () => {},
          check: vi.fn(),
          hold: vi.fn(),
          ask: () => true,
          stop: () => {},
        },
        lastedMs: () => 0,
        stopTold: () => false,
        end,
        leftVoice: Promise.resolve(),
        closed: Promise.resolve("recap" as const),
        settled: Promise.resolve(null),
        inVoice: true,
        joined: Promise.resolve(null),
        post: async () => {},
        suspend: async () => {},
        postTo: () => {},
      });
      throw new Error("voice adapter error");
    });

    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));

    expect(end).toHaveBeenCalledOnce();
    expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    expect(discordVoice.getVoiceConnection).not.toHaveBeenCalled();
  });

  it("leaves voice when attaching failed before the session registered itself", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    const connection = { destroy: vi.fn() };
    discordVoice.getVoiceConnection.mockReturnValue(connection);
    session.attachRecordingSession.mockImplementation(() => {
      throw new Error("voice adapter error");
    });

    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));

    expect(discordVoice.getVoiceConnection).toHaveBeenCalledWith("guild-1");
    expect(connection.destroy).toHaveBeenCalledOnce();
  });

  it("does not rejoin voice on a retry after attaching failed once", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    session.attachRecordingSession.mockImplementation(() => {
      throw new Error("voice adapter error");
    });
    worker.finishSessionShutdown.mockRejectedValueOnce(new Error("database restarting"));

    await (
      await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]), {
        retryDelaysMs: [0],
      })
    ).retries;

    expect(session.attachRecordingSession).toHaveBeenCalledTimes(1);
    expect(worker.finishSessionShutdown).toHaveBeenCalledTimes(2);
    expect(db.failProcessingRun).not.toHaveBeenCalled();
  });

  it("waits for the retry delays before trying again", async () => {
    vi.useFakeTimers();
    try {
      db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1")]);
      worker.finishSessionShutdown.mockRejectedValue(new Error("database down"));

      const { retries } = await recoverSessions(fakeBot(["guild-1"]), {
        retryDelaysMs: [5_000, 30_000],
      });
      expect(worker.finishSessionShutdown).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(worker.finishSessionShutdown).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(worker.finishSessionShutdown).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30_000);
      await retries;
      expect(worker.finishSessionShutdown).toHaveBeenCalledTimes(3);
      expect(db.failProcessingRun).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

const failing = (code = "42P01") =>
  new Error("Failed query", {
    cause: Object.assign(new Error("no such table"), { code, severity: "ERROR" }),
  });

// The database answers, but e.g. a migration hasn't run or its disk is full.
describe("a database that fails for another reason than being away", () => {
  const MINUTE = 60_000;
  const bot = () => fakeBot(["guild-1"], [voiceChannel("channel-s1")]);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    [
      "its people can't be read",
      () => {
        db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
        return db.getSessionPeople;
      },
    ],
    ["the sessions can't be listed", () => db.getRecoverableSessionsForGuild],
  ])("resumes the session once it works again, long after: %s", async (_what, prepare) => {
    const query = prepare();
    query.mockRejectedValue(failing());
    await recoverSessions(bot());
    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    // Twice a minute at most.
    expect(query.mock.calls.length).toBeLessThanOrEqual(3 * 60 * 2 + 2);

    query.mockResolvedValue(
      (query === db.getSessionPeople
        ? { userIds: ["user-1"], lastClipAt: new Date(), recordingsDisk: null }
        : [{ ...recoverable("s1", "recording"), lastHeartbeatAt: new Date() }]) as never,
    );
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      { ...recoverable("s1", "recording"), lastHeartbeatAt: new Date() } as never,
    ]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("gives up on it in the end, after more than six hours", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    db.getSessionPeople.mockRejectedValue(failing());
    const { retries } = await recoverSessions(bot());
    await vi.advanceTimersByTimeAsync(6 * 60 * MINUTE);
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    await retries;
    expect(db.failProcessingRun).toHaveBeenCalledOnce();
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
  });

  it("still gives up after 13 minutes on what is wrong with the session's rows", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    db.getSessionPeople.mockRejectedValue(failing("23503"));
    const { retries } = await recoverSessions(bot());
    await vi.advanceTimersByTimeAsync(14 * MINUTE);
    await retries;
    expect(db.failProcessingRun).toHaveBeenCalledExactlyOnceWith(
      "run-s1",
      "Session could not be recovered after a restart: Database error: no such table (23503)",
    );
  });
});

describe("a guild whose sessions can't be listed at startup", () => {
  const DELAYS = [5_000, 30_000];
  const bot = () => fakeBot(["guild-1"], [voiceChannel("channel-s1")]);

  beforeEach(() => {
    vi.useFakeTimers();
    db.getRecoverableSessionsForGuild
      .mockRejectedValueOnce(new Error("database down"))
      .mockResolvedValue([recoverable("s1", "recording")]);
  });
  afterEach(() => vi.useRealTimers());

  // The database is back for the second try.
  async function recoverWhile(meanwhile: (client: Client) => void) {
    const client = bot();
    const { retries } = await recoverSessions(client, { retryDelaysMs: DELAYS });
    meanwhile(client);
    await vi.advanceTimersByTimeAsync(5_000);
    await retries;
  }

  it("resumes its session once the database is back", async () => {
    await recoverWhile(() => {});

    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    expect(getUnfinishedShutdowns()).toEqual([]);
    expect(requestStop("guild-1", "dm-1")).toBe(false);
  });

  it.each([
    ["/stop", null],
    ["the Stop button", "s1"],
  ])("doesn't resume after %s from someone who may stop it", async (_way, sessionId) => {
    await recoverWhile(() => {
      expect(requestStop("guild-1", "player-1", sessionId)).toBe(true);
      expect(requestStop("guild-1", "dm-1", sessionId)).toBe(true);
    });

    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).toHaveBeenCalledExactlyOnceWith("s1", "run-s1", undefined);
    // Nobody else knows that they asked.
    expect(posted()).toEqual([STOPPED]);
  });

  it.each([
    ["someone who may not stop it", "player-1", null],
    ["a click on another recording's notice", "dm-1", "older"],
  ])("resumes in spite of %s", async (_case, userId, sessionId) => {
    await recoverWhile(() => requestStop("guild-1", userId, sessionId));

    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("isn't kept out of voice by someone who asks again and again, and may not", async () => {
    const roles = { memberIds: ["dm-1"], adminIds: [] };
    let reads = 0;
    db.getCampaignRoleHolders.mockImplementation(async () => {
      // Faster than the database answers.
      if (++reads < 20) requestStop("guild-1", "player-1");
      return roles;
    });
    await recoverWhile(() => requestStop("guild-1", "player-1"));

    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    // Once for whoever asked, once for those it came too early for, and once for
    // the session to go by.
    expect(reads).toBe(3);
  });

  it("has the session ask again about someone who asked after the last read began", async () => {
    const asked: string[] = [];
    session.attachRecordingSession.mockImplementationOnce(() => {
      recordHere("s1");
      getActiveSession("guild-1")!.control.ask = (userId) => asked.push(userId) > 0;
    });
    db.getCampaignRoleHolders.mockImplementation(async () => {
      requestStop("guild-1", "new-player");
      return { memberIds: ["dm-1"], adminIds: [] };
    });
    try {
      await recoverWhile(() => void requestStop("guild-1", "player-1"));
    } finally {
      setActiveSession("guild-1", null);
    }
    expect([...new Set(asked)]).toEqual(["new-player"]);
  });

  it.each([
    ["", 0],
    [", also when the clock is set back meanwhile", 3_600_000],
  ])("reads again for someone who got a role and asked while it read%s", async (_case, back) => {
    let memberIds = ["dm-1"];
    db.getCampaignRoleHolders.mockImplementation(async () => {
      const asRead = { memberIds, adminIds: [] };
      if (memberIds.length === 1) {
        memberIds = ["dm-1", "new-player"];
        vi.setSystemTime(Date.now() - back);
        requestStop("guild-1", "new-player");
      }
      return asRead;
    });
    db.getCampaignMeta.mockImplementation(async () => ({
      guildId: "guild-1",
      name: "The Sunken Library",
      dmId: "dm-1",
      recordingControl: "members",
    }));
    await recoverWhile(() => void requestStop("guild-1", "outsider"));

    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
  });

  it("has the session ask about nobody whom a later try could check in time", async () => {
    const asked: string[] = [];
    session.attachRecordingSession.mockImplementationOnce(() => {
      recordHere("s1");
      getActiveSession("guild-1")!.control.ask = (userId) => asked.push(userId) > 0;
    });
    let reads = 0;
    db.getCampaignRoleHolders.mockImplementation(async () => {
      if (++reads === 3) {
        // The first try ends here: the disk fails to say whether it had ended.
        vi.mocked(stopMark.recordingHadEnded).mockImplementationOnce(EIO);
      }
      if (reads <= 3) requestStop("guild-1", "outsider");
      return { memberIds: ["dm-1"], adminIds: [] };
    });
    try {
      const { retries } = await recoverSessions(bot(), { retryDelaysMs: DELAYS });
      requestStop("guild-1", "outsider");
      await vi.advanceTimersByTimeAsync(60_000);
      await retries;
    } finally {
      setActiveSession("guild-1", null);
    }
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    expect(reads).toBeGreaterThan(3);
    expect(asked).toEqual([]);
  });

  it("hears a /stop that comes in while it looks up the session's people", async () => {
    db.getSessionPeople.mockImplementation(async () => {
      requestStop("guild-1", "dm-1");
      return { userIds: ["user-1"], lastClipAt: null };
    });
    await recoverWhile(() => {});

    expect(session.attachRecordingSession).not.toHaveBeenCalled();
  });

  describe("when Libby leaves voice meanwhile", () => {
    // The database is back after 5 minutes; steps run at their second.
    async function recoverAfter(client: Client, steps: Record<number, () => void>) {
      const { retries } = await recoverSessions(client, { retryDelaysMs: [300_000] });
      let now = 0;
      for (const [second, step] of Object.entries(steps)) {
        await vi.advanceTimersByTimeAsync(Number(second) * 1000 - now);
        now = Number(second) * 1000;
        step();
      }
      await vi.advanceTimersByTimeAsync(300_000 - now);
      await retries;
      expect(client.listenerCount("voiceStateUpdate")).toBe(0);
      return session.attachRecordingSession.mock.calls.length === 1 ? "resumed" : "closed";
    }

    it("resumes when Discord only cleared her entry from before the restart", async () => {
      const client = bot();
      showInVoice(client);
      await expect(recoverAfter(client, { 59: () => leave(client) })).resolves.toBe("resumed");
    });

    it("takes a leave after the first minute for a removal, also after an earlier one", async () => {
      const client = bot();
      showInVoice(client);
      const steps = { 20: () => leave(client), 60: () => leave(client) };
      await expect(recoverAfter(client, steps)).resolves.toBe("closed");
    });

    it("takes any leave for a removal when Discord didn't show her in voice", async () => {
      const client = bot();
      await expect(recoverAfter(client, { 1: () => leave(client) })).resolves.toBe("closed");
    });

    // Someone mutes or moves her, or she joins anew, which has another session.
    const stay = (client: Client, sessionId: string) =>
      emit(
        client,
        "voiceStateUpdate",
        { channelId: "channel-s1", sessionId: "old" },
        { ...left("libby"), channelId: "channel-s1", sessionId },
      );

    it("still resumes when someone muted her before Discord cleared that entry", async () => {
      const client = bot();
      showInVoice(client);
      const steps = { 10: () => stay(client, "old"), 20: () => leave(client) };
      await expect(recoverAfter(client, steps)).resolves.toBe("resumed");
    });

    it("ends a /start that waits only when someone removed her", async () => {
      const client = fakeBot(["guild-1"], [voiceChannel("channel-s1")]);
      const guild = client.guilds.cache.get("guild-1")!;
      const channel = Object.assign(voiceChannel("channel-s1"), { guild });
      db.getRecoverableSessionsForGuild.mockRejectedValue(dropped());
      const { retries } = await recoverSessions(client, { retryDelaysMs: [0] });
      const removeHer = () =>
        emit(client, "voiceStateUpdate", { channelId: "channel-s1" }, left("libby"));
      const attempt = new StartAttempt(client, "guild-1", channel as never, async () => {});
      try {
        // Discord's word that she left when an earlier recording ended.
        recordHere("earlier");
        setActiveSession("guild-1", null);
        removeHer();
        expect(() => attempt.check()).not.toThrow();
        await vi.advanceTimersByTimeAsync(60_000);
        // She wasn't in voice, so nobody disconnected her.
        leave(client);
        expect(() => attempt.check()).not.toThrow();
        removeHer();
        expect(() => attempt.check()).toThrow(StartEndedError);
      } finally {
        attempt.close();
      }
      db.getRecoverableSessionsForGuild.mockResolvedValue([]);
      await vi.advanceTimersByTimeAsync(300_000);
      await retries;
    });

    it("grants no second minute for having been muted", async () => {
      const client = bot();
      showInVoice(client);
      const steps = {
        10: () => stay(client, "old"),
        50: () => emit(client, "shardReady", 0),
        70: () => leave(client),
      };
      await expect(recoverAfter(client, steps)).resolves.toBe("closed");
    });

    it("takes a leave for a removal once she joined after another, in the same session", async () => {
      const client = bot();
      showInVoice(client);
      const back = { ...left("libby"), channelId: "channel-s1", sessionId: "old" };
      const steps = {
        10: () => leave(client),
        20: () => emit(client, "voiceStateUpdate", { ...left("libby"), sessionId: "old" }, back),
        30: () => leave(client),
      };
      await expect(recoverAfter(client, steps)).resolves.toBe("closed");
    });

    it("takes a leave for a removal once she has joined anew", async () => {
      const client = bot();
      showInVoice(client);
      const steps = { 10: () => stay(client, "new"), 20: () => leave(client) };
      await expect(recoverAfter(client, steps)).resolves.toBe("closed");
    });

    it("gives a later gateway session its own minute", async () => {
      const client = bot();
      const steps = {
        120: () => {
          showInVoice(client);
          emit(client, "shardReady", 0);
        },
        150: () => leave(client),
      };
      await expect(recoverAfter(client, steps)).resolves.toBe("resumed");
    });

    it("grants the minute only once, however often the gateway reconnects", async () => {
      const client = bot();
      showInVoice(client);
      const steps = { 50: () => emit(client, "shardReady", 0), 70: () => leave(client) };
      await expect(recoverAfter(client, steps)).resolves.toBe("closed");
    });

    it("counts the minute from the start of the session, not of recovery", async () => {
      const client = bot();
      showInVoice(client);
      client.readyTimestamp = Date.now() - 50_000;
      await expect(recoverAfter(client, { 15: () => leave(client) })).resolves.toBe("closed");
    });

    it("stays when someone else leaves", async () => {
      const client = bot();
      const steps = { 90: () => leave(client, "player-1") };
      await expect(recoverAfter(client, steps)).resolves.toBe("resumed");
    });
  });

  it("closes its session after the last try, and tells the people still there", async () => {
    db.getRecoverableSessionsForGuild.mockReset().mockRejectedValue(new Error("database down"));
    const { retries } = await recoverSessions(bot(), { retryDelaysMs: DELAYS });
    await vi.advanceTimersByTimeAsync(35_000);
    await retries;
    const pass = getUnfinishedShutdown("guild-1")!;
    await expect(pass()).resolves.toMatchObject({ outcome: "unlisted" });
    expect(getUnfinishedShutdown("guild-1")).toBe(pass);
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);

    await expect(pass()).resolves.toMatchObject({ outcome: "unsaved" });

    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(posted()).toEqual([NOT_RESUMED]);
    expect(getUnfinishedShutdowns()).toEqual([]);
  });

  describe("closed after the last try, when someone asked for the stop", () => {
    // What people do while the database is down; then it comes back.
    async function closeAfter(meanwhile: (client: Client) => void) {
      db.getRecoverableSessionsForGuild.mockReset().mockRejectedValue(new Error("database down"));
      const client = bot();
      const { retries } = await recoverSessions(client, { retryDelaysMs: DELAYS });
      meanwhile(client);
      await vi.advanceTimersByTimeAsync(35_000);
      await retries;
      db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
      return getUnfinishedShutdown("guild-1")!;
    }

    it.each([
      ["/stop", () => requestStop("guild-1", "dm-1"), true],
      ["the Stop button", () => requestStop("guild-1", "dm-1", "s1"), true],
      ["a removal from voice", (client: Client) => leave(client), false],
    ])("after %s, says at most that it stopped", async (_way, ask, says) => {
      const pass = await closeAfter(ask);
      await expect(pass()).resolves.toMatchObject({ outcome: "unsaved" });
      expect(posted()).toEqual(says ? [STOPPED] : []);
    });

    it("leaves telling everyone to a /stop that closes it, but not when that fails", async () => {
      const finish = await closeAfter(() => {
        requestStop("guild-1", "dm-1");
        stopAskers.set("/media/s1", ["dm-1"]);
      });
      worker.beginSessionShutdown.mockRejectedValueOnce(dropped());
      await expect(finish(true)).rejects.toThrow("Failed query");
      expect(posted()).toEqual([]);

      await Promise.all(getUnfinishedShutdowns().map((pass) => pass()));
      await vi.advanceTimersByTimeAsync(0);
      expect(posted()).toEqual([STOPPED]);
    });

    it("says nothing more when a /stop that someone asked for before closes it", async () => {
      const finish = await closeAfter(() => requestStop("guild-1", "dm-1"));
      await finish(true);
      expect(posted()).toEqual([]);
    });

    it("explains nothing when /stop itself closes it", async () => {
      const finish = await closeAfter(() => {});
      await expect(finish(true)).resolves.toMatchObject({ outcome: "unsaved" });
      expect(posted()).toEqual([]);
    });

    it("explains nothing when it had been stopped before the restart", async () => {
      const pass = await closeAfter(() => {});
      stopMarks.set("/media/s1", {
        stoppedAt: new Date("2026-01-01T03:02:00.000Z"),
        unexplained: false,
      });
      await expect(pass()).resolves.toMatchObject({ outcome: "unsaved" });
      expect(posted()).toEqual([]);
    });

    it("isn't resumed by another restart, and is still explained once closed", async () => {
      const pass = await closeAfter(() => {});
      worker.beginSessionShutdown.mockRejectedValueOnce(dropped());
      await expect(pass()).rejects.toThrow("Failed query");
      expect(stopMarks.get("/media/s1")).toEqual({ stoppedAt: null, unexplained: true });

      await Promise.all(getUnfinishedShutdowns().map((finish) => finish()));
      expect(posted()).toEqual([NOT_RESUMED]);
    });

    it("still explains it when the person who asked may not stop it", async () => {
      const pass = await closeAfter(() => requestStop("guild-1", "player-1"));
      await pass();
      expect(posted()).toEqual([NOT_RESUMED]);
    });
  });

  it("finds nothing open, and never closes a session it records itself", async () => {
    db.getRecoverableSessionsForGuild.mockReset().mockRejectedValue(new Error("database down"));
    await recoverSessions(bot(), { retryDelaysMs: [] });
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("live", "recording")]);
    recordHere("live");

    await expect(getUnfinishedShutdown("guild-1")!()).resolves.toMatchObject({
      outcome: "nothing-open",
    });

    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    expect(getUnfinishedShutdowns()).toEqual([]);
  });
});

describe("a session whose recovery is tried again", () => {
  // Its first try fails; meanwhile runs before the second.
  async function retryAfter(meanwhile: () => void) {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    session.attachRecordingSession.mockClear();
    db.getRecoverableSessionsForGuild
      .mockResolvedValueOnce([recoverable("s1", "recording")])
      .mockRejectedValueOnce(dropped());
    const { retries } = await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]), {
      retryDelaysMs: [0],
    });
    meanwhile();
    await retries;
  }

  it("is resumed while its row still says it records", async () => {
    await retryAfter(() => {});
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it.each([
    ["closed", []],
    ["recorded under another run", [{ ...recoverable("s1", "recording"), runId: "run-2" }]],
  ])("is left alone once it was %s meanwhile", async (_how, rows) => {
    await retryAfter(() => db.getRecoverableSessionsForGuild.mockResolvedValue(rows));

    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    expect(posted()).toEqual([]);
  });

  it("is closed once it was marked closing meanwhile", async () => {
    await retryAfter(() =>
      db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "closing")]),
    );

    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).toHaveBeenCalledExactlyOnceWith("s1", "run-s1", undefined);
  });

  it("never takes over a newer recording", async () => {
    await retryAfter(() => recordHere("newer"));

    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).toHaveBeenCalledExactlyOnceWith("s1", "run-s1", undefined);
    expect(posted()).toEqual([]);
  });
});

describe("a server with an old session to close and a newer one to resume", () => {
  it("resumes first, and doesn't hold up a /start while it closes", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      recoverable("old", "closing"),
      recoverable("s1", "recording"),
    ]);
    let finish!: () => void;
    worker.finishSessionShutdown.mockReturnValue(new Promise<void>((r) => (finish = r)));
    const recovering = recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));
    // Though the old one is still closing.
    await vi.waitFor(() => expect(worker.finishSessionShutdown).toHaveBeenCalledOnce());
    await tryResumeNow("guild-1");
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    expect(session.attachRecordingSession.mock.calls[0]![4]).toBe("s1");
    finish();
    await (
      await recovering
    ).retries;
    expect(worker.finishSessionShutdown.mock.calls.map(([id]) => id)).toEqual(["old"]);
  });

  it("has a /start wait for the next try of one that couldn't be resumed yet", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      recoverable("old", "closing"),
      recoverable("s1", "recording"),
    ]);
    db.getSessionPeople.mockRejectedValueOnce(dropped());
    const { retries } = await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    const people = Promise.withResolvers<{ userIds: string[]; lastClipAt: null }>();
    db.getSessionPeople.mockReturnValueOnce(people.promise);
    const waited = vi.fn();
    const waiting = tryResumeNow("guild-1").then(waited);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(waited).not.toHaveBeenCalled();
    people.resolve({ userIds: ["user-1"], lastClipAt: null });
    await waiting;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    await retries;
  });

  it("has a /start wait while the newer one can still be resumed", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    const people = Promise.withResolvers<{ userIds: string[]; lastClipAt: null }>();
    db.getSessionPeople.mockReturnValueOnce(people.promise);
    const recovering = recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));
    await vi.waitFor(() => expect(db.getSessionPeople).toHaveBeenCalled());
    const waited = vi.fn();
    const waiting = tryResumeNow("guild-1").then(waited);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(waited).not.toHaveBeenCalled();
    people.resolve({ userIds: ["user-1"], lastClipAt: null });
    await waiting;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    await recovering;
  });
});

describe("a session that a /start took over from", () => {
  afterEach(() => {
    for (const id of ["s1", "s2", "s3", "s4"]) setTakenOver(id, null);
  });

  async function recoverWhile(state: "starting" | "done") {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    // Right before Libby would rejoin.
    db.getRecoverableSessionsForGuild.mockImplementationOnce(async () => [
      recoverable("s1", "recording"),
    ]);
    db.getRecoverableSessionsForGuild.mockImplementationOnce(async () => {
      setTakenOver("s1", state);
      return [recoverable("s1", "recording")];
    });
    const bot = fakeBot(["guild-1"], [voiceChannel("channel-s1")]);
    return recoverSessions(bot, { retryDelaysMs: [0] });
  }

  it("is only closed, even while the disk can't read its notes", async () => {
    const { retries } = await recoverWhile("done");
    vi.mocked(stopMark.recordingHadEnded).mockImplementation(EIO);
    recordHere("newer");
    noteReplaced("s1");
    await retries;
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).toHaveBeenCalledExactlyOnceWith("s1", "run-s1", undefined);
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    expect(posted()).toEqual([]);
  });

  it("never has Libby say that nothing was recorded, also once the new one is over", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s2", "recording")]);
    vi.mocked(stopMark.recordingHadEnded).mockImplementation(EIO);
    worker.finishSessionShutdown.mockRejectedValue(new Error("no answer"));
    const bot = fakeBot(["guild-1"], [voiceChannel("channel-s2")]);
    const recovering = recoverSessions(bot, { retryDelaysMs: [0] });
    setTakenOver("s2", "done");
    noteReplaced("s2");
    const { retries } = await recovering;
    worker.finishSessionShutdown.mockResolvedValue(undefined);
    await retries;
    expect(worker.finishSessionShutdown).toHaveBeenCalledTimes(2);
    expect(posted()).toEqual([]);
  });

  it("has Libby say that nothing records when that /start failed after all", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s3", "recording")]);
    setTakenOver("s3", "done");
    await (
      await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s3")]))
    ).retries;
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(posted()).toEqual([NOT_RESUMED]);
  });

  it("is resumed after all when that /start fails", async () => {
    const { retries } = await recoverWhile("starting");
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    setTakenOver("s1", null);
    await retries;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("doesn't use up its tries while it isn't known whether that /start works", async () => {
    // One try, had it been the session's own trouble.
    const { retries } = await recoverWhile("starting");
    const listed = db.getRecoverableSessionsForGuild;
    await vi.waitFor(() => expect(listed.mock.calls.length).toBeGreaterThan(6));
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    setTakenOver("s1", null);
    await retries;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("has Libby say nothing before it is known whether that /start works", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s4", "recording")]);
    let answer!: () => void;
    worker.startRecordingSession.mockReturnValueOnce(new Promise<void>((r) => (answer = r)));
    const bot = fakeBot(["guild-1"], [voiceChannel("channel-s4")]);
    const channel = { id: "channel-s4", guild: bot.guilds.cache.get("guild-1") };
    const attempt = new StartAttempt(bot, "guild-1", channel as never, async () => {});
    const input = { id: "newer", runId: "run-newer", guildId: "guild-1", channelId: "channel-s4" };
    const starting = openRecording(
      bot,
      { ...input, campaignId: "campaign-1", sessionDir: "/media/newer" },
      // The new recording may be over again before recovery looks.
      () => noteReplaced("s4"),
    ).finally(() => attempt.close());
    setTakenOver("s4", "done");
    const recovering = recoverSessions(bot);
    await vi.waitFor(() => expect(worker.finishSessionShutdown).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(posted()).toEqual([]);
    answer();
    await starting;
    await (
      await recovering
    ).retries;
    expect(posted()).toEqual([]);
  });
});

describe("a session closed in spite of trouble with its files", () => {
  it("is never marked failed for them", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1")]);
    clipFiles.removeSavedClips.mockRejectedValue(new Error("EIO"));

    await (
      await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [0] })
    ).retries;

    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    expect(getUnfinishedShutdowns()).toEqual([]);
  });
});

describe("what a session's notice says after recovery", () => {
  const notes = () =>
    (notice.closeRecordingNotice.mock.calls as unknown[][]).map(([, runId, note]) => [runId, note]);
  const FAILED = "Libby couldn't transcribe this session and is looking into it.";

  it("says that a session it gave up on failed", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("bad")]);
    worker.finishSessionShutdown.mockRejectedValue(new Error("corrupt session"));

    await (
      await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [0] })
    ).retries;

    expect(notes()).toEqual([["run-bad", FAILED]]);
    expect(stopOutcome.outcomeTold).toHaveBeenCalledExactlyOnceWith("bad", "failed");
  });

  it("is settled again once uploads that hung have ended", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1")]);
    let refuse!: (error: Error) => void;
    trackUpload("s1", new Promise((_, reject) => (refuse = reject)));
    await recoverSessions(fakeBot(["guild-1"]));
    expect(stopOutcome.outcomeTold).toHaveBeenCalledExactlyOnceWith("s1", "unsaved");

    stopOutcome.readStopOutcome.mockResolvedValue("failed");
    refuse(new Error("storage gave up"));

    await vi.waitFor(() =>
      expect(stopOutcome.outcomeTold).toHaveBeenLastCalledWith("s1", "failed"),
    );
    expect(notes().at(-1)).toEqual(["run-s1", FAILED]);
  });

  it("doesn't call a guild's sessions closed when one of them isn't", async () => {
    db.getRecoverableSessionsForGuild.mockRejectedValueOnce(new Error("database down"));
    await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [] });
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1"), recoverable("s2")]);
    worker.finishSessionShutdown.mockImplementation(async (id: string) => {
      if (id === "s2") throw dropped();
    });

    await expect(getUnfinishedShutdown("guild-1")!()).rejects.toThrow("Failed query");

    await vi.waitFor(() => expect(getUnfinishedShutdowns()).toHaveLength(1));
  });
});

describe("trying again sooner", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());
  const bot = () => fakeBot(["guild-1"], [voiceChannel("channel-s1")]);
  const tries = () => db.getRecoverableSessionsForGuild.mock.calls.length;

  it("lists a guild's sessions every 30 seconds", async () => {
    db.getRecoverableSessionsForGuild.mockRejectedValue(dropped());
    const { retries } = await recoverSessions(bot());
    await vi.advanceTimersByTimeAsync(5_000 + 90_000);
    expect(tries()).toBe(5);

    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    await vi.advanceTimersByTimeAsync(30_000);
    await retries;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("gives up on resuming after 13 minutes of any other error", async () => {
    db.getRecoverableSessionsForGuild.mockRejectedValue(new Error("bad query"));
    const { retries } = await recoverSessions(bot());
    await vi.advanceTimersByTimeAsync(754_000);
    expect(getUnfinishedShutdown("guild-1")).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    await retries;
    expect(getUnfinishedShutdown("guild-1")).not.toBeNull();
  });

  it.each([
    ["a guild's list", () => db.getRecoverableSessionsForGuild.mockRejectedValueOnce(dropped())],
    ["one session", () => worker.finishSessionShutdown.mockRejectedValueOnce(dropped())],
  ])("tries %s at once when someone asks", async (_what, failOnce) => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1")]);
    failOnce();
    const { retries } = await recoverSessions(bot());
    await expect(tryRecoveryNow("guild-1")).resolves.toEqual({
      settled: true,
      closing: [],
      closed: [{ sessionId: "s1", outcome: "unsaved" }],
    });

    await retries;
    await expect(tryRecoveryNow("guild-1")).resolves.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("doesn't give up any sooner for that, and tells that it isn't settled", async () => {
    db.getRecoverableSessionsForGuild.mockRejectedValue(new Error("bad query"));
    const { retries } = await recoverSessions(bot(), { retryDelaysMs: [5_000, 30_000] });
    for (let i = 0; i < 10; i++) {
      await expect(tryRecoveryNow("guild-1")).resolves.toEqual({
        settled: false,
        closing: [],
        closed: [],
      });
    }
    expect(tries()).toBe(11);
    await vi.advanceTimersByTimeAsync(34_000);
    expect(getUnfinishedShutdown("guild-1")).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    await retries;
    expect(getUnfinishedShutdown("guild-1")).not.toBeNull();
  });

  it("tells who joins the very last try that the session failed", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1")]);
    worker.finishSessionShutdown.mockRejectedValue(new Error("bad row"));
    const { retries } = await recoverSessions(bot(), { retryDelaysMs: [5_000] });
    let fail!: (error: Error) => void;
    worker.finishSessionShutdown.mockReturnValueOnce(
      new Promise((_resolve, reject) => (fail = reject)),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    const joined = tryRecoveryNow("guild-1");
    let marked!: () => void;
    db.failProcessingRun.mockReturnValueOnce(new Promise<void>((resolve) => (marked = resolve)));
    fail(new Error("bad row"));
    await vi.advanceTimersByTimeAsync(1_000);
    marked();
    await expect(joined).resolves.toEqual({
      settled: true,
      closing: [],
      closed: [{ sessionId: "s1", outcome: "failed" }],
    });
    await retries;
  });

  it("joins a try under way, and answers after half a minute when that hangs", async () => {
    let answer!: (sessions: unknown[]) => void;
    db.getRecoverableSessionsForGuild.mockReturnValueOnce(
      new Promise((resolve) => (answer = resolve)),
    );
    // The very first try, before recoverSessions has resolved.
    const recovering = recoverSessions(bot());
    await vi.advanceTimersByTimeAsync(0);
    const early = tryRecoveryNow("guild-1");
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(early).resolves.toEqual({ settled: false, closing: [], closed: [] });

    const late = tryRecoveryNow("guild-1");
    answer([]);
    await expect(late).resolves.toEqual({ settled: true, closing: [], closed: [] });
    await recovering;
    expect(tries()).toBe(1);
  });

  it("tells whoever waits half a minute that she found a recording and is ending it", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1")]);
    const saved = Promise.withResolvers<void>();
    worker.finishSessionShutdown.mockReturnValueOnce(saved.promise);
    const recovering = recoverSessions(bot());
    await vi.waitFor(() => expect(worker.finishSessionShutdown).toHaveBeenCalled());
    const tried = tryRecoveryNow("guild-1");
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(tried).resolves.toEqual({ settled: false, closing: ["s1"], closed: [] });

    const again = tryRecoveryNow("guild-1");
    saved.reject(dropped());
    await recovering;
    await expect(again).resolves.toMatchObject({ settled: false, closing: [] });
    await vi.advanceTimersByTimeAsync(5_000);
    await (
      await recovering
    ).retries;
  });
});

// A dead network closes no connection, but leaves each query without an answer
// until its limit (limitQueries), 30 seconds.
const silent = () =>
  new Promise<never>((_, reject) => {
    const cause = Object.assign(new Error("write QUERY_TIMEOUT"), { code: "QUERY_TIMEOUT" });
    setTimeout(() => reject(new Error("Failed query", { cause })), 30_000);
  });

describe("a database that is away for long after a restart", () => {
  const MINUTE = 60_000;
  const beatAt = new Date("2026-06-01T20:00:00.000Z");
  const session1 = {
    ...recoverable("s1", "recording"),
    startedAt: beatAt,
    lastHeartbeatAt: beatAt,
  };
  const bot = () => fakeBot(["guild-1"], [voiceChannel("channel-s1")]);

  beforeEach(() => {
    vi.useFakeTimers({ now: beatAt.getTime() + 5_000 });
  });
  afterEach(() => vi.useRealTimers());

  const goAway = (error = dropped()) => {
    db.getRecoverableSessionsForGuild.mockRejectedValue(error);
    db.getSessionPeople.mockRejectedValue(error);
  };
  const comeBack = () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([session1]);
    db.getSessionPeople.mockResolvedValue({ userIds: ["user-1"], lastClipAt: beatAt });
  };
  // Away before the bot could list its sessions, or only just after.
  const cases = [
    ["15 minutes", 15, false],
    ["15 minutes, gone after the sessions were listed", 15, true],
    ["five hours", 300, false],
    ["five hours, gone after the sessions were listed", 300, true],
  ] as const;

  async function away(client: Client, minutes: number, listed = false, error = dropped()) {
    goAway(error);
    if (listed) db.getRecoverableSessionsForGuild.mockResolvedValueOnce([session1]);
    const { retries } = await recoverSessions(client);
    await vi.advanceTimersByTimeAsync(minutes * MINUTE);
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(getUnfinishedShutdowns()).toEqual([]);
    // Nor would another restart meanwhile take the recording for ended.
    expect(stopMarks.size).toBe(0);
    return { retries };
  }

  it.each(cases)("resumes within 30 seconds after %s", async (_case, minutes, listed) => {
    const { retries } = await away(bot(), minutes, listed);
    comeBack();
    await vi.advanceTimersByTimeAsync(30_000);
    await retries;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    // Told how long nothing was recorded.
    expect(session.attachRecordingSession.mock.calls[0]![8]).toMatchObject({ awaySince: beatAt });
    expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
    expect(db.failProcessingRun).not.toHaveBeenCalled();
  });

  // After a failover, say, or a password changed in one place only.
  it.each([
    ["is read only", "25006"],
    ["refuses the password", "28P01"],
    ["is missing", "3D000"],
  ])("resumes too after an hour in which it %s", async (_how, code) => {
    const refused = new Error("Failed query", {
      cause: Object.assign(new Error("refused"), { code }),
    });
    const { retries } = await away(bot(), 60, false, refused);
    comeBack();
    await vi.advanceTimersByTimeAsync(30_000);
    await retries;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
    expect(db.failProcessingRun).not.toHaveBeenCalled();
  });

  it.each([
    ["a /stop", () => requestStop("guild-1", "dm-1"), [STOPPED]],
    ["someone removed her from voice", (client: Client) => leave(client), []],
  ])("doesn't resume after %s during it", async (_case, tellHer, said) => {
    const client = bot();
    const { retries } = await away(client, 200);
    tellHer(client);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    comeBack();
    await vi.advanceTimersByTimeAsync(30_000);
    await retries;
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).toHaveBeenCalledExactlyOnceWith("s1", "run-s1", undefined);
    expect(posted()).toEqual(said);
  });

  it("doesn't resume among people who weren't in the session", async () => {
    const strangers = voiceChannel("channel-s1", [["mallory", { user: { bot: false } }]]);
    const { retries } = await away(fakeBot(["guild-1"], [strangers]), 200);
    comeBack();
    await vi.advanceTimersByTimeAsync(30_000);
    await retries;
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
  });

  it("ends the session once six hours are over, also with a second restart among them", async () => {
    await away(bot(), 200);
    // Another process, which knows nothing of the first one's wait. Clearing the
    // timers also sets the clock back.
    const now = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(now);
    const { retries } = await away(bot(), 161);
    comeBack();
    await vi.advanceTimersByTimeAsync(30_000);
    await retries;
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    expect(posted()).toEqual([NOT_RESUMED]);
  });

  it("goes on trying through connections gone silent, without holding up other servers", async () => {
    const other = { ...session1, ...recoverable("s2", "recording"), lastHeartbeatAt: beatAt };
    db.getSessionPeople.mockResolvedValue({ userIds: ["user-1"], lastClipAt: beatAt });
    let back = false;
    db.getRecoverableSessionsForGuild.mockImplementation(async (guildId: string) => {
      if (guildId === "guild-2") return [other];
      return back ? [session1] : silent();
    });
    const channels = [voiceChannel("channel-s1"), voiceChannel("channel-s2")];
    const started = recoverSessions(fakeBot(["guild-1", "guild-2"], channels));

    // The other server has its recording back before the first query gives up.
    const startedAt = Date.now();
    await vi.waitFor(() => expect(session.attachRecordingSession).toHaveBeenCalledOnce());
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(session.attachRecordingSession.mock.calls[0]![4]).toBe("s2");
    // Nor does the bot's start wait for more than that one.
    await vi.advanceTimersByTimeAsync(30_000);
    const { retries } = await started;

    // Far more tries than an error of the session's own would get.
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(getUnfinishedShutdowns()).toEqual([]);
    back = true;
    await vi.advanceTimersByTimeAsync(60_000);
    await retries;
    expect(session.attachRecordingSession).toHaveBeenCalledTimes(2);
    expect(session.attachRecordingSession.mock.calls[1]![4]).toBe("s1");
    expect(db.failProcessingRun).not.toHaveBeenCalled();
  });

  it("then gives errors of another kind their usual tries", async () => {
    const { retries } = await away(bot(), 60);
    db.getRecoverableSessionsForGuild.mockRejectedValue(new Error("bad query"));
    await vi.advanceTimersByTimeAsync(12 * MINUTE);
    expect(getUnfinishedShutdowns()).toEqual([]);
    comeBack();
    await vi.advanceTimersByTimeAsync(30_000);
    await retries;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });
});

describe("telling people that a restart ended their recording", () => {
  const cannotAttach = () =>
    session.attachRecordingSession.mockImplementation(() => {
      throw new Error("voice adapter error");
    });

  it("says so when it could not rejoin", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    cannotAttach();
    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));
    expect(posted()).toEqual([NOT_RESUMED]);
  });

  it("does without the campaign's name when that can't be read", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
    db.getCampaignMeta.mockRejectedValue(new Error("database down"));
    cannotAttach();
    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));
    expect(posted()).toEqual([
      "⚠️ Libby restarted and couldn't get back to this recording, so it has ended. Nothing has been recorded since the restart. Use `/start` to record again.",
    ]);
  });

  it("says so when the bot was away for six hours", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      { ...recoverable("s1", "recording"), lastHeartbeatAt: hoursAgo(6) },
    ]);
    await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]));
    expect(posted()).toEqual([NOT_RESUMED]);
  });

  it("says nothing when nobody is there, or it had been stopped before", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      recoverable("s1", "closing"),
      { ...recoverable("s2", "recording"), lastHeartbeatAt: hoursAgo(6) },
    ]);
    await recoverSessions(
      fakeBot(["guild-1"], [voiceChannel("channel-s1"), voiceChannel("channel-s2", [])]),
    );
    expect(worker.finishSessionShutdown).toHaveBeenCalledTimes(2);
    expect(posted()).toEqual([]);
  });
});

describe("a guild that Discord can't tell about at startup", () => {
  beforeEach(() => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("s1", "recording")]);
  });

  it("is recovered once it is available, and only once", async () => {
    const client = fakeBot(["guild-1"], [voiceChannel("channel-s1")]);
    const guild = Object.assign(client.guilds.cache.get("guild-1")!, { available: false });
    await recoverSessions(client);
    emit(client, "guildAvailable", guild);
    expect(db.getRecoverableSessionsForGuild).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();

    Object.assign(guild, { available: true });
    emit(client, "guildAvailable", guild);
    expect(requestStop("guild-1", "player-1")).toBe(true);
    await vi.waitFor(() => expect(session.attachRecordingSession).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(requestStop("guild-1", "dm-1")).toBe(false));
    const asked = db.getRecoverableSessionsForGuild.mock.calls.length;
    // Every new gateway session says so again.
    emit(client, "guildAvailable", guild);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(db.getRecoverableSessionsForGuild).toHaveBeenCalledTimes(asked);
  });

  it("isn't resumed after a /stop from before it was available", async () => {
    const client = fakeBot(["guild-1"], [voiceChannel("channel-s1")]);
    const guild = Object.assign(client.guilds.cache.get("guild-1")!, { available: false });
    await recoverSessions(client);
    expect(requestStop("guild-1", "dm-1")).toBe(true);

    Object.assign(guild, { available: true });
    showInVoice(client);
    emit(client, "guildAvailable", guild);
    await vi.waitFor(() => expect(worker.finishSessionShutdown).toHaveBeenCalledOnce());
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
  });

  it("isn't recorded when only a stranger is there by then", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      { ...recoverable("s1", "recording"), lastHeartbeatAt: hoursAgo(3) },
    ]);
    const stranger = voiceChannel("channel-s1", [["mallory", { user: { bot: false } }]]);
    const client = fakeBot(["guild-1"], [stranger]);
    const guild = Object.assign(client.guilds.cache.get("guild-1")!, { available: false });
    await recoverSessions(client);
    Object.assign(guild, { available: true });
    emit(client, "guildAvailable", guild);
    await vi.waitFor(() => expect(worker.finishSessionShutdown).toHaveBeenCalledOnce());
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
  });

  it("takes Discord dropping her old place there for no removal", async () => {
    const client = fakeBot(["guild-1"], [voiceChannel("channel-s1")]);
    const guild = Object.assign(client.guilds.cache.get("guild-1")!, { available: false });
    await recoverSessions(client);
    Object.assign(guild, { available: true });
    showInVoice(client);
    emit(client, "guildAvailable", guild);
    leave(client);
    await vi.waitFor(() => expect(session.attachRecordingSession).toHaveBeenCalledOnce());
  });

  it("is recovered when it is listed only later, unless someone removed her by then", async () => {
    const client = fakeBot([]);
    await recoverSessions(client);
    const late = fakeBot(["guild-1"], [voiceChannel("channel-s1")]).guilds.cache.get("guild-1")!;
    emit(client, "guildCreate", late);
    leave(client);
    await vi.waitFor(() => expect(requestStop("guild-1", "player-1")).toBe(false));
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
  });
});

describe("a session whose clips can't be saved", () => {
  beforeEach(() => {
    clipFiles.saveUnsavedClips.mockRejectedValue(new Error("connection refused"));
  });

  it("still gets Libby back in voice", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("live", "recording")]);
    const { retries } = await recoverSessions(
      fakeBot(["guild-1"], [voiceChannel("channel-live")]),
      { retryDelaysMs: [] },
    );
    await retries;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    expect(db.failProcessingRun).not.toHaveBeenCalled();
  });

  it("is not closed without them", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("ending")]);
    clipFiles.saveUnsavedClips.mockRejectedValueOnce(new Error("connection refused"));
    clipFiles.saveUnsavedClips.mockResolvedValue(1);
    const { retries } = await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [0] });
    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    await retries;
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
  });
});

describe("clips left for sessions that closed while the bot was away", () => {
  it("saves or clears them, after listing them before recovering the guild's sessions", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "recovery-test-"));
    try {
      await mkdir(path.join(root, "guild-1", "stopped"), { recursive: true });
      await mkdir(path.join(root, "guild-1", "live"), { recursive: true });
      const stoppedDir = path.join(root, "guild-1", "stopped");
      stopMarks.set(stoppedDir, { stoppedAt: new Date(), unexplained: false });
      db.getClosedSessionDirs.mockResolvedValue([{ id: "stopped", sessionDir: stoppedDir }]);
      db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("live")]);
      const order: string[] = [];
      db.saveUnusedClips.mockImplementation(async () => void order.push("noted unused"));
      clipFiles.saveUnsavedClips.mockImplementation(async (id: string, runId: string | null) => {
        order.push(`saved ${id} ${runId}`);
        return 0;
      });
      clipFiles.removeSavedClips.mockImplementation(async (id: string) => {
        order.push(`removed ${id}`);
      });

      const { retries } = await recoverSessions(fakeBot(["guild-1"]), {
        retryDelaysMs: [],
        recordingsDir: root,
      });
      await retries;

      expect(db.getClosedSessionDirs).toHaveBeenCalledOnce();
      const [guildId, names] = db.getClosedSessionDirs.mock.calls[0]!;
      expect(guildId).toBe("guild-1");
      expect([...names].toSorted()).toEqual(["live", "stopped"]);
      expect(db.getClosedSessionDirs.mock.invocationCallOrder[0]).toBeLessThan(
        db.getRecoverableSessionsForGuild.mock.invocationCallOrder[0]!,
      );
      expect(order).toContain("saved stopped null");
      expect(order.indexOf("removed stopped")).toBeGreaterThan(order.indexOf("saved stopped null"));
      expect(clipFiles.removeSavedClips).toHaveBeenCalledWith("stopped", stoppedDir);
      // Of clips that can't be used, which only its directory tells.
      expect(order.indexOf("removed stopped")).toBeGreaterThan(order.indexOf("noted unused"));
      expect(db.saveUnusedClips).toHaveBeenCalledExactlyOnceWith([
        { sessionId: "stopped", segmentIds: [] },
      ]);
      expect(stopMarks.has(stoppedDir)).toBe(false);
      // The recording session is recovery's, under its own run.
      expect(clipFiles.saveUnsavedClips).toHaveBeenCalledWith("live", "run-live", "/media/live");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("finds them in the fallback folder too", async () => {
    const roots = await Promise.all(
      ["usual", "fallback"].map((name) => mkdtemp(path.join(tmpdir(), `recovery-${name}-`))),
    );
    try {
      await mkdir(path.join(roots[0]!, "guild-1", "s1"), { recursive: true });
      // The second has only a note there that its own disk refused.
      for (const id of ["s1", "s2"]) {
        await mkdir(path.join(roots[1]!, "guild-1", id), { recursive: true });
      }
      db.getRecoverableSessionsForGuild.mockResolvedValue([]);
      db.getClosedSessionDirs.mockResolvedValue([]);
      vi.stubEnv("RECORDINGS_DIR", roots[0]);
      vi.stubEnv("RECORDINGS_FALLBACK_DIR", roots[1]);
      await (
        await recoverSessions(fakeBot(["guild-1"]))
      ).retries;
      expect(db.getClosedSessionDirs).toHaveBeenCalledExactlyOnceWith("guild-1", ["s1", "s2"]);
    } finally {
      vi.unstubAllEnvs();
      for (const root of roots) await rm(root, { recursive: true, force: true });
    }
  });

  it("deletes them only for sessions known to be deleted, never merely unknown ones", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "recovery-test-"));
    try {
      // Also of a server the bot has left.
      for (const dir of ["guild-1/deleted", "guild-1/unknown", "guild-2/deleted-too"]) {
        await mkdir(path.join(root, dir, "clips"), { recursive: true });
      }
      db.getRecoverableSessionsForGuild.mockResolvedValue([]);
      db.getDeletedSessionIds.mockRejectedValueOnce(new Error("database error"));
      const recover = async () =>
        (await recoverSessions(fakeBot(["guild-1"]), { recordingsDir: root })).retries;
      await recover();
      expect(existsSync(path.join(root, "guild-1", "deleted"))).toBe(true);

      db.getDeletedSessionIds.mockImplementation(async (ids: string[]) =>
        ids.filter((id) => id.startsWith("deleted")),
      );
      await recover();

      expect(existsSync(path.join(root, "guild-1", "deleted"))).toBe(false);
      expect(existsSync(path.join(root, "guild-2", "deleted-too"))).toBe(false);
      expect(existsSync(path.join(root, "guild-1", "unknown", "clips"))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("still recovers the guild's sessions when the closed ones can't be listed", async () => {
    db.getClosedSessionDirs.mockRejectedValue(new Error("database error"));
    db.getRecoverableSessionsForGuild.mockResolvedValue([recoverable("good")]);

    await (
      await recoverSessions(fakeBot(["guild-1"]), { retryDelaysMs: [], recordingsDir: "/nowhere" })
    ).retries;

    expect(worker.finishSessionShutdown).toHaveBeenCalledWith("good", "run-good", undefined);
  });
});

describe("a session that died while removing strangers' clips", () => {
  let sessionDir: string;
  beforeEach(async () => {
    sessionDir = await mkdtemp(path.join(tmpdir(), "libby-removal-test-"));
    noteRemovedClips(sessionDir, ["stranger"], ["alice"]);
  });
  afterEach(() => rm(sessionDir, { recursive: true, force: true }));

  it("is ended once they are gone, not resumed, and without a word about the restart", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      { ...recoverable("s1", "recording"), sessionDir },
    ]);
    // The first try fails, and the session must not close with them.
    clipFiles.finishRemovingClips.mockRejectedValueOnce(new Error("database down"));
    const { retries } = await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]), {
      retryDelaysMs: [0],
    });
    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    await retries;
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(clipFiles.finishRemovingClips).toHaveBeenLastCalledWith("s1", sessionDir);
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    expect(posted()).toEqual([]);
  });

  it("is not resumed either when the list of them is damaged", async () => {
    await writeFile(path.join(sessionDir, "removed-clips.json"), "");
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      { ...recoverable("s1", "recording"), sessionDir },
    ]);
    // The first try moves them, but can't close the session.
    clipFiles.finishRemovingClips.mockResolvedValueOnce(true).mockResolvedValue(false);
    worker.finishSessionShutdown.mockRejectedValueOnce(new Error("a passing error"));
    const { retries } = await recoverSessions(fakeBot(["guild-1"], [voiceChannel("channel-s1")]), {
      retryDelaysMs: [0],
    });
    await retries;
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).toHaveBeenCalledTimes(2);
    // So that the notice can say what became of the recording.
    expect(stopOutcome.readStopOutcome).toHaveBeenCalledExactlyOnceWith("s1", sessionDir, {
      restarted: true,
      doubtful: true,
    });
  });

  it("has them removed though it was closed meanwhile", async () => {
    db.getRecoverableSessionsForGuild.mockResolvedValue([]);
    db.getClosedSessionDirs.mockResolvedValue([{ id: "s1", sessionDir }]);
    const { retries } = await recoverSessions(fakeBot(["guild-1"]));
    await retries;
    expect(clipFiles.finishRemovingClips).toHaveBeenCalledExactlyOnceWith("s1", sessionDir);
  });
});

describe("a session whose /start reported a problem before the restart", () => {
  let sessionDir: string;
  const note = (runId: string) =>
    writeFile(path.join(sessionDir, "failed-start.json"), JSON.stringify({ runId }));
  const recover = async () => {
    const bot = fakeBot(["guild-1"], [voiceChannel("channel-s1")]);
    await (
      await recoverSessions(bot, { retryDelaysMs: [0] })
    ).retries;
  };
  beforeEach(async () => {
    sessionDir = await mkdtemp(path.join(tmpdir(), "failed-start-test-"));
    db.getRecoverableSessionsForGuild.mockResolvedValue([
      { ...recoverable("s1", "recording"), sessionDir },
    ]);
  });
  afterEach(() => rm(sessionDir, { recursive: true, force: true }));

  it("is ended, not resumed, and without a word in the channel", async () => {
    await note("run-s1");
    // The note must outlast a try that fails.
    db.removeEmptyRecording.mockRejectedValueOnce(new Error("database down"));
    await recover();
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(db.removeEmptyRecording).toHaveBeenCalledTimes(2);
    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    expect(posted()).toEqual([]);
    expect(existsSync(sessionDir)).toBe(false);
  });

  it("ends when it was stopped, not when it was recovered, if it holds a clip", async () => {
    await note("run-s1");
    await mkdir(path.join(sessionDir, "clips"));
    await writeFile(path.join(sessionDir, "clips", "clip.ogg"), "audio");
    const stoppedAt = new Date("2026-01-01T03:02:00.000Z");
    stopMarks.set(sessionDir, { stoppedAt, unexplained: false });
    await recover();
    expect(worker.finishSessionShutdown).toHaveBeenCalledExactlyOnceWith("s1", "run-s1", stoppedAt);
    expect(posted()).toEqual([]);
    // When it began is not known, so no length is told.
    expect(notice.closeRecordingNotice).toHaveBeenCalled();
    for (const [, , , told] of notice.closeRecordingNotice.mock.calls) {
      expect(told?.durationMs).toBeUndefined();
    }
  });

  it("is closed without a word when its server couldn't be loaded for long", async () => {
    await note("run-s1");
    db.getRecoverableSessionsForGuild.mockRejectedValueOnce(new Error("database down"));
    const bot = fakeBot(["guild-1"], [voiceChannel("channel-s1")]);
    await recoverSessions(bot, { retryDelaysMs: [] });
    await getUnfinishedShutdown("guild-1")!();
    expect(db.removeEmptyRecording).toHaveBeenCalledExactlyOnceWith("s1", "run-s1");
    expect(posted()).toEqual([]);
  });

  it("tells people when the restart itself cut that /start short", async () => {
    await writeFile(
      path.join(sessionDir, "failed-start.json"),
      JSON.stringify({ runId: "run-s1", underway: true }),
    );
    db.getCampaignMeta.mockResolvedValue({ name: "The *Sunken* Library" });
    await recover();
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(db.removeEmptyRecording).toHaveBeenCalledExactlyOnceWith("s1", "run-s1");
    expect(posted()).toEqual([
      "⚠️ Libby restarted before she began recording **The \\*Sunken\\* Library**. Nothing was recorded. Use `/start` to record.",
    ]);
  });

  it("is processed when it holds a clip after all", async () => {
    await note("run-s1");
    await mkdir(path.join(sessionDir, "clips"));
    await writeFile(path.join(sessionDir, "clips", "clip.ogg"), "audio");
    await recover();
    expect(db.removeEmptyRecording).not.toHaveBeenCalled();
    expect(clipFiles.saveUnsavedClips).toHaveBeenCalledWith("s1", "run-s1", sessionDir);
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
  });

  it("is resumed when the note is about another start", async () => {
    clipFiles.saveUnsavedClips.mockResolvedValue(0);
    await note("run-other");
    await recover();
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });
});
