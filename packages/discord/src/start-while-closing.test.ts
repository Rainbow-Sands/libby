// /start while the server's previous recording is still being closed, with the
// real commands, recorder and clip files around a small database.
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SegmentRef } from "@rainbot/worker";
import { Status } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FakeClipEncoder,
  FakeOpusDecoder,
  FakeVoiceConnection,
  runUntilSettled,
  settle,
} from "./testing/fake-voice.ts";

const world = vi.hoisted(() => ({
  down: false,
  // How long the database takes for each answer.
  answerMs: 0,
  // Whatever queues a job fails, while the database answers.
  queueBroken: false,
  // Uploads wait for this.
  storage: Promise.resolve(),
  sessions: new Map<string, { id: string; runId: string; status: string; sessionDir: string }>(),
  clips: new Map<
    string,
    { ref: { segmentId: string; userId: string }; session: string; status: string }
  >(),
  encoders: [] as FakeClipEncoder[],
  connections: [] as FakeVoiceConnection[],
  notices: [] as string[],
  // Whether Libby gets into voice at once, or never.
  joinsAtOnce: true,
}));

vi.mock("@rainbot/db", async () => {
  class RecordingAlreadyOpenError extends Error {}
  class RecordingIdUsedError extends Error {}
  class SessionNotRecordingError extends Error {}
  const reach = async () => {
    if (world.answerMs) await new Promise((resolve) => setTimeout(resolve, world.answerMs));
    if (world.down) throw Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" });
  };
  const byRun = (runId: string) => [...world.sessions.values()].find((s) => s.runId === runId);
  const clipsOf = (id: string) => [...world.clips.values()].filter((clip) => clip.session === id);
  return {
    ...(await import("../../db/src/stored-error.ts")),
    RecordingAlreadyOpenError,
    RecordingIdUsedError,
    SessionNotRecordingError,
    reach,
    isDataError: () => false,
    isDatabaseUnreachable: (error: { code?: string }) => error.code === "ECONNREFUSED",
    isDatabaseTrouble: (error: { code?: string }) => error.code === "ECONNREFUSED",
    getCampaignsForGuild: async () => (
      await reach(),
      [{ id: "campaign-1", name: "The Sunken Library" }]
    ),
    getRecoverableSessionsForGuild: async () => (
      await reach(),
      [...world.sessions.values()].filter(({ status }) => /recording|closing/.test(status))
    ),
    getProcessingRun: async (runId: string) => byRun(runId) ?? null,
    getAudioSegmentsForRecovery: async (id: string) => (
      await reach(),
      clipsOf(id).map(({ ref, status }) => ({
        ...ref,
        audioStatus: status,
        runId: world.sessions.get(id)!.runId,
        audioObjectKey: `audio/${ref.segmentId}.ogg`,
      }))
    ),
    getSegmentAudioStatuses: async (id: string) => (
      await reach(),
      clipsOf(id).map(({ ref, status }) => ({ segmentId: ref.segmentId, audioStatus: status }))
    ),
    getSessionProgress: async (id: string) => ({ status: world.sessions.get(id)!.status }),
    waitsForMissingClips: async () => false,
    settleFailureNotice: async () => {},
    settleNoSpeechNotice: async () => {},
    setRecordingNoticeMessage: async () => {},
    isRecordingOpen: async (id: string) => world.sessions.get(id)?.status === "recording",
    recordRecordingHeartbeat: async (id: string) => (
      await reach(),
      world.sessions.get(id)?.status === "recording"
    ),
    removeEmptyRecording: async (id: string) => (
      await reach(),
      clipsOf(id).length === 0 && world.sessions.delete(id)
    ),
    failProcessingRun: async (runId: string) => {
      byRun(runId)!.status = "failed";
    },
  };
});
vi.mock("@rainbot/worker", async () => {
  const { reach, RecordingAlreadyOpenError, SessionNotRecordingError } =
    (await import("@rainbot/db")) as unknown as Record<
      "RecordingAlreadyOpenError" | "SessionNotRecordingError",
      typeof Error
    > & {
      reach: () => Promise<void>;
    };
  const move = (from: string, to: string) => async (id: string) => {
    await reach();
    const session = world.sessions.get(id);
    if (session?.status === from) session.status = to;
  };
  const queue = () => {
    if (world.queueBroken) throw new Error("relation pgboss.job does not exist");
  };
  const register = (session: string, ref: SegmentRef) => {
    if (!world.clips.has(ref.segmentId)) {
      world.clips.set(ref.segmentId, { ref, session, status: "recording" });
    }
  };
  return {
    startRecordingSession: async (input: { id: string; runId: string; sessionDir: string }) => {
      await reach();
      for (const { status } of world.sessions.values()) {
        if (status === "recording") throw new RecordingAlreadyOpenError();
      }
      world.sessions.set(input.id, { ...input, status: "recording" });
    },
    beginSessionShutdown: move("recording", "closing"),
    finishSessionShutdown: async (id: string) => {
      queue();
      await move("closing", "transcribing")(id);
    },
    registerAudioSegment: async (id: string, _run: string, ref: SegmentRef) => {
      await reach();
      if (world.sessions.get(id)?.status !== "recording") throw new SessionNotRecordingError();
      register(id, ref);
    },
    registerLateAudioSegments: async (id: string, _run: string, refs: SegmentRef[]) => {
      await reach();
      for (const ref of refs) register(id, ref);
      return { refused: [], unusable: [] };
    },
    completeAudioSegment: async (id: string, _run: string, file: string, ref: SegmentRef) => {
      await world.storage;
      await reach();
      queue();
      const clip = world.clips.get(ref.segmentId)!;
      expect(clip.session).toBe(id);
      expect(file).toContain(id);
      clip.status = "ready";
      await rm(file);
    },
    discardAudioSegment: async (_id: string, _run: string, segmentId: string) => {
      world.clips.get(segmentId)!.status = "discarded";
    },
    removeAudioSegments: async () => {},
  };
});
vi.mock("./recording-notice.ts", () => ({
  recordingNotice: () => ({}),
  startedReply: () => "Recording.",
  closeRecordingNotice: async (_client: unknown, runId: string) => {
    world.notices.push(runId);
    return true;
  },
}));
vi.mock("./env.ts", () => ({ EMPTY_CHANNEL_GRACE_MS: 120_000, WEB_URL: "https://libby.example/" }));
vi.mock("./commands/recording-control.ts", () => ({
  checkRecordingControl: async () => ({
    allowed: true,
    record: { campaignName: "The Sunken Library" },
  }),
  allows: (_record: unknown, userId: string) => userId !== "outsider",
  checkStopControl: async (userId: string) =>
    userId === "outsider" ? { allowed: false, reply: "Not you." } : { allowed: true },
  rememberRecordingControl: () => ({
    record: () => null,
    check: vi.fn(),
    ask: () => true,
    stop: () => {},
  }),
}));
vi.mock("./commands/dm-access.ts", () => ({
  readStartNote: async () => ({ note: null, waits: false }),
  readStopped: async () => ({ waits: false, recapNote: "", noTranscript: false }),
  RECAP_ON_ITS_WAY: "",
}));
vi.mock("prism-media", () => ({ default: { opus: { Decoder: FakeOpusDecoder } } }));
vi.mock("./clip-encoder.ts", async (importOriginal) => {
  const { FakeClipEncoder } = await import("./testing/fake-voice.ts");
  return {
    ...(await importOriginal<typeof import("./clip-encoder.ts")>()),
    spawnClipEncoder: (file: string) => {
      const encoder = new FakeClipEncoder(file);
      world.encoders.push(encoder);
      return encoder;
    },
  };
});
vi.mock("./voice-connection.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./voice-connection.ts")>()),
  joinRecordingVoiceChannel: () => {
    const connection = new FakeVoiceConnection();
    world.connections.push(connection);
    return connection;
  },
  superviseVoiceConnection: (
    _connection: unknown,
    _label: string,
    on: { onJoined: () => void },
  ) => {
    if (world.joinsAtOnce) queueMicrotask(() => on.onJoined());
    return {
      mayRecord: () => true,
      awaitPeople: () => true,
      mustCheck: () => false,
      awaySince: () => null,
      stop: () => {},
    };
  },
}));

// The disk is real, and most tests here drive the time.
vi.mock("./folder-choice.ts", async (importOriginal) => {
  const { recordingsDir } = await import("./recordings-dir.ts");
  return {
    ...(await importOriginal<typeof import("./folder-choice.ts")>()),
    pickRecordingsDir: vi.fn(async () => recordingsDir()),
  };
});
const recordingsCheck = vi.hoisted(() => ({ checkRecordingsFolder: vi.fn(async () => {}) }));
vi.mock("./recordings-check.ts", () => recordingsCheck);

const { start } = await import("./commands/start.ts");
const { stop } = await import("./commands/stop.ts");
const { getActiveSession, getUnfinishedShutdowns, setActiveSession } =
  await import("./recording.ts");
const { retryUnsavedClips } = await import("./unsaved-clips.ts");
const { recoverSessions } = await import("./recovery.ts");

const ALREADY =
  "A recording has already started in this server. To record something else, use `/stop` first.";
const audio = Buffer.alloc(4096, "speech");
let root: string;

// The server and its voice channel, the same for every command of a test.
let discord: ReturnType<typeof createDiscord>;
function createDiscord() {
  const guild = {
    id: "guild-1",
    available: true,
    shardId: 0,
    shard: { status: Status.Ready },
    voiceStates: { cache: new Map([["dm", { channelId: "voice-1" }]]) },
    channels: { cache: new Map<string, unknown>() },
    members: { cache: new Map() },
    voiceAdapterCreator: {},
  };
  const members = new Map([["dm", { user: { bot: false }, voice: {} }]]);
  guild.channels.cache.set("voice-1", { id: "voice-1", isVoiceBased: () => true, guild, members });
  const client = Object.assign(new EventEmitter(), {
    guilds: { cache: new Map([["guild-1", guild]]) },
    channels: { fetch: async () => null },
  });
  const everyoneLeaves = () => {
    members.clear();
    client.emit("voiceStateUpdate", { channelId: "voice-1" }, { guild, id: "dm", channelId: null });
  };
  return { guild, members, client, everyoneLeaves };
}

function command(userId = "dm") {
  return {
    guildId: "guild-1",
    channelId: "text-1",
    client: discord.client,
    user: { id: userId },
    options: { getString: () => "campaign-1" },
    guild: discord.guild,
    reply: vi.fn(async () => {}),
    deferReply: vi.fn(async () => {}),
    editReply: vi.fn(async (_: unknown) => {}),
    followUp: vi.fn(async () => ({ id: "notice" })),
    deleteReply: vi.fn(async () => {}),
  };
}
async function runStart() {
  const interaction = command();
  await start.handler(interaction as never);
  return interaction;
}
const live = () => getActiveSession("guild-1")!;
const voice = () => world.connections.at(-1)!;
const statuses = () => [...world.sessions.values()].map(({ status }) => status);
const saved = () =>
  [...world.clips.values()].map(({ ref, session, status }) => [session, ref.userId, status]);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  world.down = false;
  world.answerMs = 0;
  world.queueBroken = false;
  world.joinsAtOnce = true;
  discord = createDiscord();
  world.storage = Promise.resolve();
  for (const list of [world.sessions, world.clips]) list.clear();
  for (const list of [world.encoders, world.connections, world.notices]) list.length = 0;
  root = await mkdtemp(path.join(tmpdir(), "start-while-closing-"));
  vi.stubEnv("RECORDINGS_DIR", root);
});
afterEach(async () => {
  expect(getUnfinishedShutdowns()).toEqual([]);
  setActiveSession("guild-1", null);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("/start while the previous recording is still being closed", () => {
  // Records Alice in one session, stops it, and starts another for Bob.
  async function stopAndStart(beforeStop = () => {}) {
    await runStart();
    const old = live();
    voice().receiver.speak("alice", audio);
    await settle();
    beforeStop();
    const ending = old.end();
    ending.catch(() => undefined);
    await settle();
    const answer = await runStart();
    return { old, ending, answer };
  }

  it.each([
    ["an encoder hangs", () => (world.encoders[0]!.outcome = "hang")],
    [
      "storage hangs",
      () => (world.storage = new Promise((resolve) => setTimeout(resolve, 60_000))),
    ],
  ])("records at once when %s, and keeps the two apart", async (_why, trouble) => {
    const { old, ending, answer } = await stopAndStart(trouble as () => void);
    // Without any time having passed.
    expect(answer.followUp).toHaveBeenCalledOnce();
    expect(statuses()).toEqual(["closing", "recording"]);
    const now = live();
    expect(now.sessionId).not.toBe(old.sessionId);
    expect(world.connections.map(({ destroyCount }) => destroyCount)).toEqual([1, 0]);

    voice().receiver.speak("bob", audio);
    // What the old connection still says is nobody's.
    world.connections[0]!.receiver.speak("mallory", audio);
    await runUntilSettled(ending);
    await settle();

    expect(live()).toBe(now);
    expect(voice().destroyCount).toBe(0);
    expect(statuses()).toEqual(["transcribing", "recording"]);
    // Only the notice of the old one says that it stopped.
    const [oldRun, newRun] = [...world.sessions.values()].map(({ runId }) => runId);
    expect(new Set(world.notices)).toEqual(new Set([oldRun]));

    await runUntilSettled(now.end());
    expect(statuses()).toEqual(["transcribing", "transcribing"]);
    expect(saved()).toEqual([
      [old.sessionId, "alice", "ready"],
      [now.sessionId, "bob", "ready"],
    ]);
    expect(world.notices).toContain(newRun);
    expect(await readdir(path.join(root, "guild-1"))).toEqual([]);
  });

  it("records once the database is back, though the stop never reached it", async () => {
    await runStart();
    const old = live();
    world.down = true;
    // Never registered before the stop.
    voice().receiver.speak("alice", audio);
    await expect(runUntilSettled(old.end())).rejects.toThrow("could not be closed");
    expect(statuses()).toEqual(["recording"]);

    world.down = false;
    await runStart();
    expect(statuses()).toEqual(["closing", "recording"]);
    const now = live();
    await runUntilSettled(retryUnsavedClips(root).catch(() => undefined));
    expect(statuses()).toEqual(["transcribing", "recording"]);
    expect(live()).toBe(now);
    expect(saved()).toEqual([[old.sessionId, "alice", "ready"]]);
    await runUntilSettled(now.end());
  });

  it("records while the job queue is broken, and saves the old one once it works", async () => {
    await runStart();
    const old = live();
    voice().receiver.speak("alice", audio);
    await settle();
    world.queueBroken = true;
    await expect(runUntilSettled(old.end())).rejects.toThrow("could not be closed");
    expect(statuses()).toEqual(["closing"]);

    const answer = await runStart();
    expect(answer.followUp).toHaveBeenCalledOnce();
    expect(statuses()).toEqual(["closing", "recording"]);
    const now = live();

    world.queueBroken = false;
    await runUntilSettled(retryUnsavedClips(root).catch(() => undefined));
    expect(statuses()).toEqual(["transcribing", "recording"]);
    expect(live()).toBe(now);
    expect(saved()).toEqual([[old.sessionId, "alice", "ready"]]);
    await runUntilSettled(now.end());
  });

  it("stops the new one with /stop, and ending the old one again changes nothing", async () => {
    const { old, ending } = await stopAndStart(() => (world.encoders[0]!.outcome = "hang"));
    const now = live();
    // A late event of the old one: its channel is empty, or its row is closed.
    old.end().catch(() => undefined);
    await settle();
    expect(live()).toBe(now);

    const stopping = stop.handler(command() as never) as Promise<void>;
    await runUntilSettled(stopping);
    expect(getActiveSession("guild-1")).toBeNull();
    expect(voice().destroyCount).toBe(1);
    await runUntilSettled(ending);
    expect(statuses()).toEqual(["transcribing", "transcribing"]);
  });

  it("tells everyone about each of the two that people stop", async () => {
    let storageBack!: () => void;
    world.storage = new Promise((resolve) => (storageBack = resolve));
    // Two people stop each recording. The messages get ids of their own.
    const stopTwice = async (id: string) => {
      const [first, second] = [command(), command()];
      for (const { followUp } of [first, second]) followUp.mockResolvedValue({ id });
      const stopping = Promise.all([stop.handler(first as never), stop.handler(second as never)]);
      stopping.catch(() => undefined);
      await settle();
      return { first, second, stopping };
    };
    const speakAndStop = async (id: string) => {
      await runStart();
      voice().receiver.speak("alice", audio);
      await settle();
      return stopTwice(id);
    };
    const old = await speakAndStop("about-the-old");
    const now = await speakAndStop("about-the-new");
    expect(statuses()).toHaveLength(2);
    storageBack();
    await runUntilSettled(Promise.all([old.stopping, now.stopping]));

    for (const [{ first, second }, id] of [
      [old, "about-the-old"],
      [now, "about-the-new"],
    ] as const) {
      expect(first.followUp).toHaveBeenCalledOnce();
      expect(second.followUp).not.toHaveBeenCalled();
      expect(second.editReply).toHaveBeenLastCalledWith(expect.stringContaining(`/${id}`));
    }
    expect(statuses()).toEqual(["transcribing", "transcribing"]);
  });

  it("isn't ended by a /stop from before it, which waits for the old one", async () => {
    // Left closing by the last process, with a clip that storage takes long over.
    const old = { id: "old", runId: "run-old", sessionDir: path.join(root, "guild-1", "old") };
    world.sessions.set("old", { ...old, status: "closing" });
    const ref = { segmentId: "clip-old", userId: "alice" };
    world.clips.set("clip-old", { ref, session: "old", status: "recording" });
    await mkdir(path.join(old.sessionDir, "clips"), { recursive: true });
    await writeFile(path.join(old.sessionDir, "clips", "clip-old.ogg"), audio);
    world.storage = new Promise((resolve) => setTimeout(resolve, 11_000));
    const recovering = recoverSessions(discord.client as never);
    await settle();

    const asked = command();
    const stopping = stop.handler(asked as never);
    await settle();
    await vi.advanceTimersByTimeAsync(1_500);
    await runStart();
    const now = live();
    await vi.advanceTimersByTimeAsync(3_000);
    // Meanwhile she doesn't say that nothing is recorded.
    expect(asked.editReply.mock.calls.flat()).toEqual([
      "There's no earlier recording left to stop, but a new one has started since. If you meant the new one, use `/stop` again.",
    ]);
    await runUntilSettled(stopping);
    await runUntilSettled(recovering.then(({ retries }) => retries));

    expect(statuses()).toEqual(["transcribing", "recording"]);
    expect(live()).toBe(now);
    expect(voice().destroyCount).toBe(0);
    // It says that the earlier one is saved.
    expect(asked.followUp).toHaveBeenCalledOnce();

    // One from now on is about the new recording.
    await runUntilSettled(stop.handler(command() as never));
    expect(statuses()).toEqual(["transcribing", "transcribing"]);
  });

  describe("given before a /stop, with a slow database", () => {
    const failedStarts = async () =>
      (await readdir(path.join(root, "guild-1"), { recursive: true })).filter((name) =>
        name.endsWith("failed-start.json"),
      );
    // An old session is being saved by recovery, for longer than a /stop waits.
    async function startThenStop(when: "early" | "opening", userId?: string) {
      const sessionDir = path.join(root, "guild-1", "old");
      world.sessions.set("old", { id: "old", runId: "run-old", sessionDir, status: "closing" });
      const ref = { segmentId: "clip-old", userId: "alice" };
      world.clips.set("clip-old", { ref, session: "old", status: "recording" });
      await mkdir(path.join(sessionDir, "clips"), { recursive: true });
      await writeFile(path.join(sessionDir, "clips", "clip-old.ogg"), audio);
      let storageBack!: () => void;
      world.storage = new Promise((resolve) => (storageBack = resolve));
      const recovering = recoverSessions(discord.client as never);
      await settle();

      world.answerMs = 1_500;
      const started = command();
      const starting = start.handler(started as never);
      // Before it is known who may stop it, or while its session is being opened.
      await vi.advanceTimersByTimeAsync(500);
      if (when === "opening") {
        // In small steps, so as not to run past it.
        for (let step = 0; step < 200 && !(await failedStarts()).length; step++) {
          await vi.advanceTimersByTimeAsync(100);
          await settle();
        }
        expect(await failedStarts()).toHaveLength(1);
      }
      const stopped = command(userId);
      const stopping = stop.handler(stopped as never);
      // Both are answered without waiting for the old one, which takes 30 seconds.
      const answered = async () => {
        const tooLong = vi.fn();
        const limit = setTimeout(tooLong, 15_000);
        await runUntilSettled(Promise.all([starting, stopping]));
        clearTimeout(limit);
        expect(tooLong).not.toHaveBeenCalled();
      };
      const finish = async () => {
        world.answerMs = 0;
        storageBack();
        await runUntilSettled(recovering.then(({ retries }) => retries));
        await runUntilSettled(Promise.all(getUnfinishedShutdowns().map((close) => close())));
      };
      return { started, stopped, answered, storageBack, finish };
    }

    it.each([
      ["before it is known who may stop it", "early"],
      ["while its session is being opened", "opening"],
    ] as const)("never records after it: %s", async (_what, when) => {
      const { started, stopped, answered, finish } = await startThenStop(when);
      await answered();
      expect(getActiveSession("guild-1")).toBeNull();
      expect(world.connections).toEqual([]);
      expect(started.editReply).toHaveBeenLastCalledWith(
        "Someone used `/stop`, so Libby didn't start recording. Nothing was recorded.",
      );
      expect(started.followUp).not.toHaveBeenCalled();
      expect(stopped.editReply).toHaveBeenLastCalledWith(
        "Libby wasn't recording yet, and now she won't start. Nothing was recorded.",
      );
      await finish();
      // Nothing is left of the one that never recorded.
      expect(statuses()).toEqual(["transcribing"]);
      expect(statuses()).not.toContain("recording");
    });

    it("answers about the new one, though the old one is saved first", async () => {
      const { stopped, answered, storageBack, finish } = await startThenStop("early");
      world.answerMs = 0;
      storageBack();
      await runUntilSettled(vi.waitFor(() => expect(statuses()).toEqual(["transcribing"])));
      await answered();
      expect(stopped.editReply).toHaveBeenLastCalledWith(
        "Libby wasn't recording yet, and now she won't start. Nothing was recorded.",
      );
      expect(stopped.followUp).not.toHaveBeenCalled();
      expect(getActiveSession("guild-1")).toBeNull();
      await finish();
    });

    it("records in spite of someone who may not stop it, and tells them", async () => {
      const { stopped, answered, finish } = await startThenStop("early", "outsider");
      await answered();
      const now = live();
      expect(now).not.toBeNull();
      expect(stopped.editReply).toHaveBeenLastCalledWith("Not you.");
      await finish();
      expect(live()).toBe(now);
      await runUntilSettled(now.end());
    });

    it("isn't taken up by recovery when the bot restarts before it records", async () => {
      const { answered, finish } = await startThenStop("opening");
      await answered();
      await finish();
    });

    it("leaves no such note once it records", async () => {
      await runStart();
      expect(await failedStarts()).toEqual([]);
      await runUntilSettled(live().end());
    });
  });

  describe("given before a /stop that ends another recording", () => {
    const PREVENTED =
      "Someone used `/stop`, so Libby didn't start recording. Nothing was recorded.";

    it("never records, though Discord answered it only after that", async () => {
      await runStart();
      const started = command();
      started.deferReply.mockImplementation(
        () => new Promise((resolve) => setTimeout(resolve, 800)),
      );
      const starting = start.handler(started as never);
      await vi.advanceTimersByTimeAsync(300);
      const stopped = command();
      await runUntilSettled(Promise.all([stop.handler(stopped as never), starting]));

      expect(getActiveSession("guild-1")).toBeNull();
      expect(statuses()).toEqual(["transcribing"]);
      expect(started.editReply).toHaveBeenCalledExactlyOnceWith(PREVENTED);
      expect(started.followUp).not.toHaveBeenCalled();
      // It says what became of the one that recorded.
      expect(stopped.followUp).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ content: expect.stringMatching(/^Recording stopped\./) }),
      );
    });

    it.each([
      ["never records, though it was given with the other one", "dm", ["transcribing"]],
      ["records in spite of someone who may stop neither", "outsider", ["recording"]],
    ])("%s", async (_what, userId, left) => {
      world.answerMs = 500;
      const first = start.handler(command() as never);
      // So that it still reads when the first one begins to record.
      await vi.advanceTimersByTimeAsync(800);
      const second = command();
      const starting = Promise.all([first, start.handler(second as never)]);
      for (let step = 0; step < 200 && !getActiveSession("guild-1"); step++) {
        await vi.advanceTimersByTimeAsync(10);
        await settle();
      }
      const now = live();
      await runUntilSettled(Promise.all([stop.handler(command(userId) as never), starting]));
      expect(statuses()).toEqual(left);
      expect(getActiveSession("guild-1")).toBe(userId === "dm" ? null : now);
      expect(second.editReply).toHaveBeenCalledExactlyOnceWith(
        userId === "dm" ? PREVENTED : { content: ALREADY, allowedMentions: { parse: [] } },
      );
      world.answerMs = 0;
      if (userId !== "dm") await runUntilSettled(now.end());
    });
  });

  it("is refused while Libby records", async () => {
    await runStart();
    const now = live();
    const answer = await runStart();
    expect(answer.editReply).toHaveBeenCalledExactlyOnceWith({
      content: ALREADY,
      allowedMentions: { parse: [] },
    });
    expect(live()).toBe(now);
    expect(statuses()).toEqual(["recording"]);
    await runUntilSettled(now.end());
  });

  it("ends only the new one when the channel empties, after its own grace period", async () => {
    const { ending } = await stopAndStart(() => (world.encoders[0]!.outcome = "hang"));
    const now = live();
    discord.everyoneLeaves();
    await vi.advanceTimersByTimeAsync(119_000);
    expect(live()).toBe(now);
    await runUntilSettled(ending);
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(getActiveSession("guild-1")).toBeNull();
    await runUntilSettled(now.closed);
    expect(statuses()).toEqual(["transcribing", "transcribing"]);
    expect(world.connections.map(({ destroyCount }) => destroyCount)).toEqual([1, 1]);
  });

  it("doesn't end the new one by a grace period that began in the old one", async () => {
    await runStart();
    const old = live();
    discord.everyoneLeaves();
    await vi.advanceTimersByTimeAsync(60_000);
    await runUntilSettled(old.end());
    discord.members.set("dm", { user: { bot: false }, voice: {} });
    await runStart();
    const now = live();
    await vi.advanceTimersByTimeAsync(180_000);
    await settle();
    expect(live()).toBe(now);
    await runUntilSettled(now.end());
  });

  it("closes both when the recordings folder can't be written to", async () => {
    const { ending } = await stopAndStart(() => (world.encoders[0]!.outcome = "hang"));
    const now = live();
    const folder = path.join(root, "guild-1");
    const dirs = [folder, ...(await readdir(folder)).map((id) => path.join(folder, id))];
    for (const dir of dirs) await chmod(dir, 0o500);
    try {
      await runUntilSettled(Promise.allSettled([ending, now.end()]));
      expect(getActiveSession("guild-1")).toBeNull();
      expect(statuses()).toEqual(["transcribing", "transcribing"]);
    } finally {
      for (const dir of dirs) await chmod(dir, 0o700);
    }
    // A /start says that it failed, and leaves nothing that records.
    await chmod(folder, 0o500);
    try {
      await expect(runStart()).rejects.toThrow("EACCES");
    } finally {
      await chmod(folder, 0o700);
    }
    expect(getActiveSession("guild-1")).toBeNull();
    await runUntilSettled(Promise.all(getUnfinishedShutdowns().map((finish) => finish())));
    expect(statuses()).not.toContain("recording");
  });
});

describe("/start while Libby can't get into voice yet", () => {
  it("records nobody, and leaves no session behind, when she never does", async () => {
    world.joinsAtOnce = false;
    const starting = runStart();
    await settle();
    const { closed, inVoice } = live();
    expect(inVoice).toBe(false);
    expect(statuses()).toEqual(["recording"]);
    discord.everyoneLeaves();
    const answer = await runUntilSettled(starting);
    expect(answer.editReply).toHaveBeenCalledExactlyOnceWith(
      "Everyone left the voice channel, so Libby didn't start recording. Nothing was recorded.",
    );
    expect(answer.followUp).not.toHaveBeenCalled();
    // The answer doesn't wait for the session to be taken away.
    await runUntilSettled(closed);
    expect(getActiveSession("guild-1")).toBeNull();
    expect(world.sessions.size).toBe(0);
    expect(await readdir(path.join(root, "guild-1"))).toEqual([]);
  });

  it("tells another /start given at the same moment that she is still trying", async () => {
    world.joinsAtOnce = false;
    const first = runStart();
    const second = await runUntilSettled(runStart());
    expect(second.editReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Libby is still trying to get into the voice channel"),
      }),
    );
    const { closed } = live();
    discord.everyoneLeaves();
    await runUntilSettled(first);
    await runUntilSettled(closed);
  });

  it("lets /stop end it, and a new /start record", async () => {
    world.joinsAtOnce = false;
    const starting = runStart();
    await settle();
    const { closed } = live();
    const stopping = command();
    await stop.handler(stopping as never);
    const answer = await runUntilSettled(starting);
    expect(answer.editReply).toHaveBeenCalledExactlyOnceWith(
      "Someone used `/stop`, so Libby didn't start recording. Nothing was recorded.",
    );
    expect(voice().destroyCount).toBe(1);
    await runUntilSettled(closed);

    world.joinsAtOnce = true;
    await runUntilSettled(runStart());
    expect(live().inVoice).toBe(true);
    voice().receiver.speak("alice", audio);
    await settle();
    await runUntilSettled(live().end());
    expect(statuses()).toEqual(["transcribing"]);
    expect(saved()).toEqual([[expect.any(String), "alice", "ready"]]);
  });
});
