import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A database with one table, that can be down, and can save a session without
// its answer arriving.
const database = vi.hoisted(() => ({
  down: false,
  loseAnswer: false,
  rows: new Map<string, { sessionId: string; guildId: string; status: string }>(),
  settled: [] as string[],
  errors: [] as string[],
  removing: Promise.resolve(),
}));
const RecordingAlreadyOpenError = vi.hoisted(() => class extends Error {});
const RecordingIdUsedError = vi.hoisted(() => class extends Error {});
const reach = vi.hoisted(() => () => {
  if (database.down) throw new Error("database down");
});
const open = vi.hoisted(
  () => (guildId: string) =>
    [...database.rows.values()].some(
      (row) => row.guildId === guildId && row.status === "recording",
    ),
);

vi.mock("@rainbot/db", async () => ({
  ...(await import("../../db/src/stored-error.ts")),
  RecordingAlreadyOpenError,
  RecordingIdUsedError,
  getProcessingRun: async (runId: string) => {
    reach();
    return database.rows.get(runId) ?? null;
  },
  isRecordingOpen: async (id: string, runId: string) => {
    reach();
    const row = database.rows.get(runId);
    return row?.sessionId === id && row.status === "recording";
  },
  isDatabaseUnreachable: (error: Error) => /down|closed/.test(error.message),
  isDatabaseTrouble: (error: Error) => /down|closed/.test(error.message),
  failProcessingRun: async (runId: string, error: string) => {
    reach();
    database.errors.push(error);
    database.rows.get(runId)!.status = "failed";
  },
  settleNoSpeechNotice: async (sessionId: string) => {
    reach();
    database.settled.push(sessionId);
  },
  removeEmptyRecording: async (_: string, runId: string) => {
    await database.removing;
    reach();
    return database.rows.delete(runId);
  },
  getRecoverableSessionsForGuild: async (guildId: string) => {
    reach();
    return [...database.rows]
      .filter(([, row]) => row.guildId === guildId && /recording|closing/.test(row.status))
      .map(([runId, row]) => ({ id: row.sessionId, runId, status: row.status }));
  },
  getCampaignsForGuild: async () => [{ id: "campaign-1", name: "The Sunken Library" }],
  setRecordingNoticeMessage: async () => {},
}));
const worker = vi.hoisted(() => {
  const move = (from: string, to: string) => async (sessionId: string, runId: string) => {
    reach();
    const row = database.rows.get(runId);
    if (row?.sessionId === sessionId && row.status === from) row.status = to;
  };
  return {
    beginSessionShutdown: vi.fn(move("recording", "closing")),
    finishSessionShutdown: vi.fn(move("closing", "transcribing")),
    startRecordingSession: vi.fn(
      async ({ id, runId, guildId }: { id: string; runId: string; guildId: string }) => {
        reach();
        if (database.rows.has(runId)) throw new RecordingIdUsedError();
        if (open(guildId)) throw new RecordingAlreadyOpenError();
        database.rows.set(runId, { sessionId: id, guildId, status: "recording" });
        if (database.loseAnswer) throw new Error("connection closed");
        return runId;
      },
    ),
  };
});
vi.mock("@rainbot/worker", () => worker);
const session = vi.hoisted(() => ({ attachRecordingSession: vi.fn() }));
vi.mock("./session.ts", () => session);
const discordVoice = vi.hoisted(() => ({ getVoiceConnection: vi.fn() }));
vi.mock("@discordjs/voice", () => discordVoice);
vi.mock("./env.ts", () => ({ WEB_URL: "https://libby.example/" }));
vi.mock("./commands/recording-control.ts", () => ({
  allows: () => true,
  checkRecordingControl: async () => ({
    allowed: true,
    record: { campaignName: "The Sunken Library" },
  }),
}));
vi.mock("./commands/dm-access.ts", () => ({
  readStartNote: async () => ({ note: null, waits: false }),
  RECAP_ON_ITS_WAY: {},
}));

// The disk is real, and most tests here drive the time.
vi.mock("./folder-choice.ts", async (importOriginal) => {
  const { recordingsDir } = await import("./recordings-dir.ts");
  return {
    ...(await importOriginal<typeof import("./folder-choice.ts")>()),
    pickRecordingsDir: vi.fn(async () => recordingsDir()),
  };
});
const folder = vi.hoisted(() => ({ checkRecordingsFolder: vi.fn(async () => {}) }));
vi.mock("./recordings-check.ts", () => folder);

const { ENDED_REPLIES, start } = await import("./commands/start.ts");
const { START_WAIT_MS } = await import("./start-attempt.ts");
const { TURN_LIMIT_MS } = await import("./open-recording.ts");
const { ENDED_START_REPLY, stop } = await import("./commands/stop.ts");
const {
  closeFailedStart,
  forgetFailedStart,
  forgetStartUnderway,
  forgetUnsavedStart,
  LATE_COMMIT_MS,
  noteFailedStart,
  startFailed,
} = await import("./failed-start.ts");
const {
  addUnfinishedShutdown,
  getActiveSession,
  getUnfinishedShutdown,
  getUnfinishedShutdowns,
  noteStartedHere,
  removeUnfinishedShutdown,
  setActiveSession,
} = await import("./recording.ts");

const GUILD = "guild-1";
const NOTHING = "No recording is currently in progress.";
const UNSURE =
  "Libby isn't recording right now. She can't check yet whether an earlier recording is still open, but will keep trying. If she starts recording again, use `/stop` again.";
const ALREADY =
  "A recording has already started in this server. To record something else, use `/stop` first.";

function interaction(commandName: string) {
  const guild = {
    id: GUILD,
    voiceStates: { cache: new Map([["user-1", { channelId: "voice-1" }]]) },
    channels: { cache: new Map<string, unknown>() },
  };
  const members = new Map([["user-1", { user: { bot: false } }]]);
  guild.channels.cache.set("voice-1", { id: "voice-1", guild, members });
  return {
    commandName,
    guildId: GUILD,
    channelId: "text-1",
    client: new EventEmitter(),
    user: { id: "user-1" },
    options: { getString: () => "campaign-1" },
    guild,
    reply: vi.fn(async (_: unknown) => {}),
    deferReply: vi.fn(async () => {}),
    editReply: vi.fn(async (_: unknown) => {}),
    followUp: vi.fn(async (_: unknown) => ({ id: "notice-1" })),
    deleteReply: vi.fn(async () => {}),
  };
}
async function runStart() {
  const command = interaction("start");
  await start.handler(command as never);
  return command;
}
// The database stays away until /start has given up.
async function giveUpStart() {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  const running = runStart();
  await vi.advanceTimersByTimeAsync(START_WAIT_MS);
  const command = await running;
  expect(command.followUp).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ content: ENDED_REPLIES.away }),
  );
}
async function runStop(): Promise<unknown> {
  const command = interaction("stop");
  await stop.handler(command as never);
  const [answer] = [...command.reply.mock.calls, ...command.editReply.mock.calls].at(-1)!;
  return typeof answer === "string" ? answer : (answer as { content: string }).content;
}
const saving = async () => ({ outcome: "recap" as const, sessionId: "2" });
const pass = () => Promise.all(getUnfinishedShutdowns().map((finish) => finish()));
const statuses = () => [...database.rows.values()].map(({ status }) => status);
const live = (sessionId: string, end = vi.fn(async () => "recap" as const)) => {
  setActiveSession(GUILD, {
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
    end,
    leftVoice: Promise.resolve(),
    closed: Promise.resolve("recap" as const),
    settled: Promise.resolve(null),
    lastedMs: () => 0,
    stopTold: () => false,
    inVoice: true,
    joined: Promise.resolve(null),
    post: async () => {},
    suspend: async () => {},
    postTo: () => {},
  });
  return end;
};

// Nobody can say then whether the session was saved.
const goDownWhileSaving = () =>
  worker.startRecordingSession.mockImplementationOnce(async () => {
    database.down = true;
    throw new Error("connection closed");
  });

const finishAsUsual = worker.finishSessionShutdown.getMockImplementation()!;
let root: string;
beforeEach(async () => {
  vi.clearAllMocks();
  worker.finishSessionShutdown.mockReset().mockImplementation(finishAsUsual);
  session.attachRecordingSession.mockReset();
  discordVoice.getVoiceConnection.mockReturnValue(undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  database.down = false;
  database.loseAnswer = false;
  database.removing = Promise.resolve();
  database.rows.clear();
  database.settled.length = 0;
  root = await mkdtemp(path.join(tmpdir(), "failed-start-test-"));
  vi.stubEnv("RECORDINGS_DIR", root);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setActiveSession(GUILD, null);
  for (const finish of getUnfinishedShutdowns()) removeUnfinishedShutdown(GUILD, finish);
  await rm(root, { recursive: true, force: true });
});

describe("a /start whose answer from the database is lost", () => {
  it("records once the database answers again, in the same session", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    database.loseAnswer = true;
    const running = runStart();
    await vi.advanceTimersByTimeAsync(0);
    database.loseAnswer = false;
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await running;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    expect(statuses()).toEqual(["recording"]);
    expect(getUnfinishedShutdowns()).toEqual([]);
  });

  it("can't be resumed after a restart until Libby records", async () => {
    const noted: boolean[] = [];
    const isNoted = (id: string, runId: string) => startFailed(path.join(root, GUILD, id), runId);
    const save = worker.startRecordingSession.getMockImplementation()!;
    worker.startRecordingSession.mockImplementationOnce(async (input) => {
      noted.push(isNoted(input.id, input.runId));
      return save(input);
    });
    session.attachRecordingSession.mockImplementationOnce((...args: unknown[]) => {
      noted.push(isNoted(args[4] as string, args[5] as string));
    });
    await runStart();
    // The session removes the note once she is in voice (session.test.ts).
    expect(noted).toEqual([true, true]);
  });

  it("never records when the insert is answered after the 2 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const save = worker.startRecordingSession.getMockImplementation()!;
    const { promise: held, resolve: answer } = Promise.withResolvers<void>();
    worker.startRecordingSession.mockImplementationOnce(async (input) => {
      await held;
      return save(input);
    });
    const running = runStart();
    await vi.advanceTimersByTimeAsync(START_WAIT_MS);
    const command = await running;
    expect(command.followUp).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: ENDED_REPLIES.away }),
    );
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    await pass();
    expect(statuses()).toEqual([]);
  });

  it("lets the next /start record meanwhile, and then says that one has", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const { promise: held, resolve: answer } = Promise.withResolvers<void>();
    worker.startRecordingSession.mockImplementationOnce(async () => {
      await held;
      throw new RecordingAlreadyOpenError();
    });
    session.attachRecordingSession.mockImplementationOnce((...args: unknown[]) => {
      live(args[4] as string);
    });
    const first = runStart();
    await vi.advanceTimersByTimeAsync(0);
    const second = runStart();
    await vi.advanceTimersByTimeAsync(TURN_LIMIT_MS);
    await second;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    answer();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(JSON.stringify((await first).editReply.mock.calls)).toContain(ALREADY);
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    expect(statuses()).toEqual(["recording"]);
  });

  it("records under new ids when another /start took over its session, but not beside it", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    session.attachRecordingSession.mockImplementation((...args: unknown[]) => {
      live(args[4] as string);
    });
    database.loseAnswer = true;
    const first = runStart();
    await vi.advanceTimersByTimeAsync(500);
    // It takes over the first one's session, and loses an answer too.
    const second = runStart();
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses()).toEqual(["closing", "recording"]);
    database.loseAnswer = false;
    await vi.advanceTimersByTimeAsync(10_000);
    const answers = (await Promise.all([first, second])).map(({ editReply }) =>
      JSON.stringify(editReply.mock.calls).includes(ALREADY),
    );
    // Whichever is back first records.
    expect(answers.toSorted()).toEqual([false, true]);
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    await pass();
    expect(statuses().filter((status) => status === "recording")).toHaveLength(1);
    expect(statuses().filter((status) => !/recording|transcribing/.test(status))).toEqual([]);
    expect(getUnfinishedShutdowns()).toEqual([]);
  });

  it("records when the one that took over its session ended without recording", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    database.loseAnswer = true;
    const running = runStart();
    await vi.advanceTimersByTimeAsync(0);
    // As the other one leaves it.
    const [taken] = database.rows.values();
    taken.status = "closing";
    database.loseAnswer = false;
    await vi.advanceTimersByTimeAsync(10_000);
    await running;
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    expect(session.attachRecordingSession.mock.calls[0]![4]).not.toBe(taken.sessionId);
    await pass();
    // The old one is empty, so nothing is left of it.
    expect(statuses()).toEqual(["recording"]);
    expect(getUnfinishedShutdowns()).toEqual([]);
  });

  it("leaves nothing recording when the /start is stopped meanwhile", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    database.loseAnswer = true;
    const running = runStart();
    await vi.advanceTimersByTimeAsync(0);
    expect(await runStop()).toBe(ENDED_START_REPLY);
    await running;
    await pass();
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
    expect(statuses()).toEqual([]);
    expect(getUnfinishedShutdowns()).toEqual([]);
  });

  it("is closed once the database is back, by the next /start at the latest", async () => {
    database.loseAnswer = true;
    worker.startRecordingSession.mockImplementationOnce(async ({ id, runId, guildId }) => {
      database.rows.set(runId, { sessionId: id, guildId, status: "recording" });
      database.down = true;
      throw new Error("connection closed");
    });
    await giveUpStart();
    await pass();
    expect(statuses()).toEqual(["recording"]);
    expect(await runStop()).toBe(UNSURE);
    await giveUpStart();
    const [[runId, row]] = [...database.rows];
    const dir = path.join(root, GUILD, row.sessionId);
    // For a restart meanwhile.
    expect(startFailed(dir, runId)).toBe(true);

    database.down = false;
    database.loseAnswer = false;
    await runStart();
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    await pass();
    expect(statuses()).toEqual(["recording"]);
    expect(existsSync(dir)).toBe(false);
  });

  it("is still closed when the database saves it late", async () => {
    goDownWhileSaving();
    await giveUpStart();
    const { id, runId } = worker.startRecordingSession.mock.calls[0][0];
    database.down = false;
    await pass();
    expect(await runStop()).toBe(NOTHING);

    database.rows.set(runId, { sessionId: id, guildId: GUILD, status: "recording" });
    await pass();
    expect(statuses()).toEqual([]);
    expect(getUnfinishedShutdowns()).toEqual([]);
  });

  it("isn't forgotten early with the clock set forward", async () => {
    goDownWhileSaving();
    await giveUpStart();
    database.down = false;
    vi.setSystemTime(Date.now() + LATE_COMMIT_MS + 60_000);
    await pass();
    const { id, runId } = worker.startRecordingSession.mock.calls[0][0];
    // As the pass over unsaved clips does.
    await forgetUnsavedStart(path.join(root, GUILD, id));
    expect(getUnfinishedShutdowns()).toHaveLength(1);
    expect(startFailed(path.join(root, GUILD, id), runId)).toBe(true);
  });

  it("is forgotten when it never turns up, but not while the database is down", async () => {
    goDownWhileSaving();
    await giveUpStart();
    vi.advanceTimersByTime(LATE_COMMIT_MS);
    await pass();
    expect(getUnfinishedShutdowns()).toHaveLength(1);
    database.down = false;
    await pass();
    expect(getUnfinishedShutdowns()).toEqual([]);
    expect(
      existsSync(path.join(root, GUILD, worker.startRecordingSession.mock.calls[0][0].id)),
    ).toBe(false);
  });
});

describe("a /start that can't join voice", () => {
  it("closes its session and leaves voice", async () => {
    const connection = { destroy: vi.fn() };
    discordVoice.getVoiceConnection.mockReturnValue(connection);
    session.attachRecordingSession.mockImplementationOnce(() => {
      throw new Error("could not join");
    });
    await expect(runStart()).rejects.toThrow("could not join");
    expect(connection.destroy).toHaveBeenCalledOnce();
    await pass();
    expect(statuses()).toEqual([]);
  });

  it("ends a session that got as far as recording, even when that fails", async () => {
    session.attachRecordingSession.mockImplementationOnce((...args: unknown[]) => {
      const end = live(args[4] as string);
      end.mockImplementation(async () => {
        setActiveSession(GUILD, null);
        // It would tell /stop that the recording still has to be saved.
        addUnfinishedShutdown(
          GUILD,
          Object.assign(vi.fn().mockRejectedValue(new Error("no heartbeat to stop")), {
            sessionId: args[4] as string,
          }),
        );
        throw new Error("no heartbeat to stop");
      });
      throw new Error("could not start the heartbeat");
    });
    await expect(runStart()).rejects.toThrow("could not start the heartbeat");
    await vi.waitFor(() => expect(statuses()).toEqual([]));
    await vi.waitFor(() => expect(getUnfinishedShutdowns()).toEqual([]));
  });
});

describe("a /start that fails after Libby began to record", () => {
  it("stops recording before it waits for the database", async () => {
    let answer!: () => void;
    database.removing = new Promise((resolve) => (answer = resolve));
    session.attachRecordingSession.mockImplementationOnce((...args: unknown[]) => {
      live(args[4] as string).mockImplementation(async () => {
        setActiveSession(GUILD, null);
        return "recap" as const;
      });
      throw new Error("could not start the heartbeat");
    });
    await expect(runStart()).rejects.toThrow("could not start the heartbeat");
    expect(getActiveSession(GUILD)).toBeNull();
    answer();
    await vi.waitFor(() => expect(statuses()).toEqual([]));
    await vi.waitFor(() => expect(getUnfinishedShutdowns()).toEqual([]));
  });
});

describe("two /starts at the same moment", () => {
  it("records one, tells the other so, and keeps their sessions apart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    session.attachRecordingSession.mockImplementation((...args: unknown[]) => {
      live(args[4] as string);
    });
    const answers = await Promise.all([runStart(), runStart()]);

    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
    expect(answers[1].editReply).toHaveBeenCalledExactlyOnceWith({
      content: ALREADY,
      allowedMentions: { parse: [] },
    });
    expect(worker.startRecordingSession).toHaveBeenCalledOnce();
    expect(getUnfinishedShutdowns()).toEqual([]);
    expect(statuses()).toEqual(["recording"]);
  });
});

describe("two /starts at the same moment, the first of which fails", () => {
  it("keeps their sessions apart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    worker.startRecordingSession.mockRejectedValueOnce(new Error("bad row"));
    const answers = await Promise.allSettled([runStart(), runStart()]);

    expect(answers.map(({ status }) => status)).toEqual(["rejected", "fulfilled"]);
    const [[first], [second]] = worker.startRecordingSession.mock.calls;
    expect(first.id).not.toBe(second.id);
    expect(statuses()).toEqual(["recording"]);
  });
});

describe("closing a failed start", () => {
  const failed = (sessionId: string, runId: string) => ({
    guildId: GUILD,
    sessionId,
    runId,
    sessionDir: path.join(root, GUILD, sessionId),
  });

  it("leaves another recording of the server alone", async () => {
    const connection = { destroy: vi.fn() };
    discordVoice.getVoiceConnection.mockReturnValue(connection);
    database.rows.set("run-2", { sessionId: "2", guildId: GUILD, status: "recording" });
    const end = live("2");
    closeFailedStart(failed("1", "run-1"));
    await pass();
    expect(end).not.toHaveBeenCalled();
    expect(connection.destroy).not.toHaveBeenCalled();
    expect(statuses()).toEqual(["recording"]);
  });

  it("marks it failed when it can't be closed though the database answers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    database.rows.set("run-1", { sessionId: "1", guildId: GUILD, status: "recording" });
    database.removing = Promise.reject(
      new Error("Failed query: …\nparams: a secret", {
        cause: Object.assign(new Error("bad row"), { code: "23503", severity: "ERROR" }),
      }),
    );
    database.removing.catch(() => undefined);
    closeFailedStart(failed("1", "run-1"));
    await pass();
    vi.setSystemTime(Date.now() + 60_000);
    await pass();
    expect(statuses()).toEqual(["closing"]);
    vi.setSystemTime(Date.now() + 60_000);
    await pass();
    expect(statuses()).toEqual(["failed"]);
    expect(database.errors).toEqual([
      "Session never started, and could not be closed: Database error: bad row (23503)",
    ]);
    expect(getUnfinishedShutdowns()).toEqual([]);
    const gaveUp = vi.mocked(console.error).mock.calls.at(-1)!;
    expect(gaveUp[0]).toContain("gave up on closing session 1");
    expect(gaveUp[1]).toMatch(/^Database error: bad row \(23503\)\n.*\n +at /s);
    expect(gaveUp.join()).not.toContain("a secret");
  });

  it("keeps whatever else is in the session's directory", async () => {
    database.rows.set("run-1", { sessionId: "1", guildId: GUILD, status: "recording" });
    const failure = failed("1", "run-1");
    const clip = path.join(failure.sessionDir, "clips", "clip.ogg");
    await mkdir(path.dirname(clip), { recursive: true });
    await writeFile(clip, "audio");
    closeFailedStart(failure);
    await pass();
    expect(existsSync(clip)).toBe(true);
    expect(startFailed(failure.sessionDir, "run-1")).toBe(false);
    // Its session is processed like any other, only without "nobody spoke".
    expect(statuses()).toEqual(["transcribing"]);
    expect(database.settled).toEqual(["1"]);
  });

  it("comes after a recording that still has to be saved, for /stop", async () => {
    closeFailedStart(failed("1", "run-1"));
    addUnfinishedShutdown(GUILD, saving);
    expect(getUnfinishedShutdown(GUILD)).toBe(saving);
  });

  it("notes only the run it is about", async () => {
    database.down = true;
    const failure = failed("1", "run-1");
    closeFailedStart(failure);
    expect(startFailed(failure.sessionDir, "run-1")).toBe(true);
    expect(startFailed(failure.sessionDir, "run-2")).toBe(false);
    // A crash may leave it damaged, and it must not keep the session open then.
    await writeFile(path.join(failure.sessionDir, "failed-start.json"), "");
    expect(startFailed(failure.sessionDir, "run-1")).toBe(true);
    forgetFailedStart(failure.sessionDir);
    expect(startFailed(failure.sessionDir, "run-1")).toBe(false);
  });

  it("is noted in the other recordings folder when the session's own disk refuses", async () => {
    const other = path.join(process.env.RECORDINGS_FALLBACK_DIR!, GUILD, "1");
    const sessionDir = path.join(root, GUILD, "1");
    await mkdir(path.join(sessionDir, "failed-start.json.tmp"), { recursive: true });
    try {
      noteFailedStart({ ...failed("1", "run-1"), sessionDir });
      expect(existsSync(path.join(other, "failed-start.json"))).toBe(true);
      expect(startFailed(sessionDir, "run-1")).toBe(true);
      expect(startFailed(sessionDir, "run-2")).toBe(false);
      forgetFailedStart(sessionDir);
      expect(existsSync(other)).toBe(false);
      expect(startFailed(sessionDir, "run-1")).toBe(false);
    } finally {
      await rm(sessionDir, { recursive: true, force: true });
    }
  });

  it("is no longer noted as underway in either folder once Libby records", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const sessionDir = path.join(root, GUILD, "1");
    const other = path.join(process.env.RECORDINGS_FALLBACK_DIR!, GUILD, "1");
    for (const dir of [sessionDir, other]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "failed-start.json"), JSON.stringify({ runId: "run-1" }));
    }
    forgetStartUnderway(sessionDir);
    expect(startFailed(sessionDir, "run-1")).toBe(false);

    // One that can't be deleted now is tried again for as long as she records.
    const note = path.join(sessionDir, "failed-start.json");
    await writeFile(note, JSON.stringify({ runId: "run-1" }));
    await chmod(sessionDir, 0o500);
    setActiveSession(GUILD, { sessionId: "1" } as never);
    forgetStartUnderway(sessionDir);
    vi.advanceTimersByTime(5_000);
    expect(startFailed(sessionDir, "run-1")).toBe(true);
    await chmod(sessionDir, 0o700);
    vi.advanceTimersByTime(5_000);
    expect(startFailed(sessionDir, "run-1")).toBe(false);
    setActiveSession(GUILD, null);
  });

  it("is cleared from the disk after a restart, once its session can't turn up any more", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { sessionDir } = failed("1", "run-1");
    const note = path.join(sessionDir, "failed-start.json");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(note, JSON.stringify({ runId: "run-1" }));
    await forgetUnsavedStart(sessionDir);
    expect(existsSync(note)).toBe(true);

    vi.setSystemTime(Date.now() + LATE_COMMIT_MS + 1_000);
    database.rows.set("run-1", { sessionId: "1", guildId: GUILD, status: "recording" });
    await forgetUnsavedStart(sessionDir);
    expect(existsSync(note)).toBe(true);

    database.rows.clear();
    await forgetUnsavedStart(sessionDir);
    expect(existsSync(sessionDir)).toBe(false);
  });

  it("stays on the disk while this process works on its session, whatever the clock says", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { sessionDir } = failed("started-here", "run-1");
    noteStartedHere("started-here");
    noteFailedStart({ ...failed("started-here", "run-1"), guildId: GUILD });
    vi.setSystemTime(Date.now() + LATE_COMMIT_MS + 1_000);
    await forgetUnsavedStart(sessionDir);
    expect(startFailed(sessionDir, "run-1")).toBe(true);
  });

  it("isn't what a /stop is about when a recording waits to be saved, the latest of several", () => {
    const [first, last] = ["1", "2"].map((sessionId) =>
      Object.assign(async () => ({ outcome: "unknown" as const, sessionId }), { sessionId }),
    );
    const failedOne = Object.assign(async () => ({ outcome: "nothing-open" as const }), {
      failedStart: true,
      unsure: true,
    });
    for (const finish of [first!, last!, failedOne]) addUnfinishedShutdown(GUILD, finish);
    expect(getUnfinishedShutdown(GUILD)).toBe(last);
    for (const finish of [first!, last!, failedOne]) removeUnfinishedShutdown(GUILD, finish);
  });
});
