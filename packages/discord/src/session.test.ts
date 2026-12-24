import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EndBehaviorType, VoiceConnectionStatus } from "@discordjs/voice";
import { Events, Status, type Client, type VoiceBasedChannel } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CORRUPT_PACKET,
  FakeClipEncoder,
  FakeOpusDecoder,
  FakeVoiceConnection,
  runUntilSettled,
  settle,
} from "./testing/fake-voice.ts";

// Everything that happened, in order, across the fakes and the database.
const events: string[] = [];

const worker = vi.hoisted(() => ({
  registerAudioSegment: vi.fn(),
  completeAudioSegment: vi.fn(),
  discardAudioSegment: vi.fn(),
  removeAudioSegments: vi.fn(),
  beginSessionShutdown: vi.fn(),
  finishSessionShutdown: vi.fn(),
}));
const db = vi.hoisted(() => ({
  canManageCampaign: (campaign: { dmId: string }, user: { id: string }) =>
    campaign.dmId === user.id,
  failProcessingRun: vi.fn(),
  isDatabaseUnreachable: (error: Error) => String(error.cause ?? error).includes("down"),
  isDatabaseTrouble: (error: Error) => String(error.cause ?? error).includes("down"),
  getCampaignMeta: vi.fn(async () => null),
  getCampaignRoleHolders: vi.fn(async () => ({ memberIds: [], adminIds: [] })),
  getProcessingRun: vi.fn(),
  getSessionPeople: vi.fn(async (_id: string, _own?: ReadonlySet<string>) => ({
    userIds: ["alice"],
    lastClipAt: null,
  })),
  getStoppedSessionWait: vi.fn(async () => null),
  isRecordingOpen: vi.fn(),
  setRecordingNoticeMessage: vi.fn(async () => {}),
  saveRecordingChannel: vi.fn(async () => {}),
  recordRecordingHeartbeat: vi.fn(),
  removeEmptyRecording: vi.fn(async (_id: string, _run: string) => true),
  settleNoSpeechNotice: vi.fn(async () => {}),
  getSessionsMissingOnlyLateClips: vi.fn(async () => []),
  SessionNotRecordingError: class SessionNotRecordingError extends Error {
    ended: boolean;
    constructor(ended = true) {
      super("no longer recording");
      this.ended = ended;
    }
  },
}));
const clipFiles = vi.hoisted(() => ({
  busyClips: new Set<string>(),
  checkClipAudio: vi.fn(),
  saveUnsavedClips: vi.fn(),
  removeSavedClips: vi.fn(),
  writeSidecar: vi.fn(),
  sidecarPath: (clipPath: string) => clipPath.replace(/\.ogg$/, ".json"),
  removeSidecar: async (clipPath: string) =>
    rmSync(clipPath.replace(/\.ogg$/, ".json"), { force: true }),
  saveClip: (...args: unknown[]) => worker.completeAudioSegment(...args),
  removeClip: vi.fn(),
  removeStrangersClips: vi.fn(),
  listSidecarSpeakers: vi.fn(),
}));
const voice = vi.hoisted(() => ({
  connections: [] as FakeVoiceConnection[],
  supervisors: [] as {
    notify: (message: string) => Promise<void> | void;
    onLost: (reason: string) => void;
    onClosed: () => void;
    gatewayUp: () => boolean;
    rejoinable: () => { channelId: string } | { lost: string };
    stillOpen: () => Promise<boolean>;
    company: () => string;
    onUnconfirmed: () => void;
    onResumed: (announced: boolean) => void;
    onAway: () => void;
    restart?: { onAnnounced: () => void };
    awaySince: ReturnType<typeof vi.fn>;
    onJoined?: () => void;
    stop: ReturnType<typeof vi.fn>;
    mayRecord: ReturnType<typeof vi.fn>;
    voiceReplaced: ReturnType<typeof vi.fn>;
    isRecording: ReturnType<typeof vi.fn>;
    reconnect: ReturnType<typeof vi.fn>;
    guildGone: ReturnType<typeof vi.fn>;
    unsureForGood: ReturnType<typeof vi.fn>;
  }[],
  watches: [] as {
    heard: ReturnType<typeof vi.fn>;
    options: {
      onEmpty: () => void;
      onGraceStart?: (graceMs: number) => void;
      onMoved?: (channelId: string) => void;
      onGraceCancel?: () => void;
      graceMs?: number;
    };
    emptySince: number | null;
    stop: ReturnType<typeof vi.fn>;
    checkNow: ReturnType<typeof vi.fn>;
  }[],
  encoders: [] as FakeClipEncoder[],
  // Every try to start an encoder, and whether they fail.
  spawns: 0,
  cannotSpawn: false,
  // Whether nobody is in the channel when the bot joins.
  emptyAtFirst: false,
  // Whether Libby isn't in voice at once. Then the test calls onJoined.
  slowJoin: false,
  // Supervise a connection that is Ready with the real code.
  real: false,
  // The connection that code supervises.
  supervised: null as (EventEmitter & { state: { status: VoiceConnectionStatus } }) | null,
}));

// Clip files are deleted synchronously, so a test sees the deletion as soon
// as the promises around it have run.
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await import("node:fs");
  return {
    ...(await importOriginal<typeof import("node:fs/promises")>()),
    rm: vi.fn(async (target: string, options?: { force?: boolean; recursive?: boolean }) => {
      fs.rmSync(target, options);
    }),
    // The same for the note of a stop.
    mkdir: vi.fn(async (target: string) => void fs.mkdirSync(target, { recursive: true })),
    writeFile: vi.fn(async (target: string, data: string) => fs.writeFileSync(target, data)),
  };
});
vi.mock("@rainbot/worker", () => worker);
vi.mock("@rainbot/db", async () => ({
  ...(await import("../../db/src/stored-error.ts")),
  ...db,
}));
vi.mock("./clip-files.ts", async (importOriginal) => {
  const { RetryPass, shuffled, trackUpload, uploadsLeft } =
    await importOriginal<typeof import("./clip-files.ts")>();
  return { ...clipFiles, RetryPass, shuffled, trackUpload, uploadsLeft };
});
const notice = vi.hoisted(() => ({
  closeRecordingNotice: vi.fn(async () => true),
  showRecording: vi.fn(
    async (_client: unknown, _run: string, _on: boolean, _wanted: () => boolean) => {},
  ),
}));
vi.mock("./recording-notice.ts", () => notice);
const stopOutcome = vi.hoisted(() => ({ readStopOutcome: vi.fn(), outcomeTold: vi.fn() }));
vi.mock("./stop-outcome.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./stop-outcome.ts")>()),
  ...stopOutcome,
}));
vi.mock("./env.ts", () => ({ EMPTY_CHANNEL_GRACE_MS: 120_000 }));
vi.mock("prism-media", async () => {
  const fakes = await import("./testing/fake-voice.ts");
  return { default: { opus: { Decoder: fakes.FakeOpusDecoder } } };
});
vi.mock("./clip-encoder.ts", async (importOriginal) => {
  const { FakeClipEncoder } = await import("./testing/fake-voice.ts");
  return {
    ...(await importOriginal<typeof import("./clip-encoder.ts")>()),
    spawnClipEncoder: (outputPath: string) => {
      voice.spawns++;
      if (voice.cannotSpawn) throw new Error("ffmpeg could not be started");
      const encoder = new FakeClipEncoder(outputPath);
      encoder.onInputEnd = () => events.push("clip input ended");
      voice.encoders.push(encoder);
      return encoder;
    },
  };
});
vi.mock("./voice-connection.ts", async (importOriginal) => {
  const { FakeVoiceConnection } = await import("./testing/fake-voice.ts");
  const original = await importOriginal<typeof import("./voice-connection.ts")>();
  return {
    ...original,
    joinRecordingVoiceChannel: () => {
      const connection = new FakeVoiceConnection();
      connection.onDestroy = () => events.push("left voice");
      voice.connections.push(connection);
      return connection;
    },
    superviseVoiceConnection: (
      _connection: unknown,
      label: string,
      handlers: Omit<
        (typeof voice.supervisors)[number],
        | "stop"
        | "mayRecord"
        | "awaySince"
        | "voiceReplaced"
        | "isRecording"
        | "reconnect"
        | "guildGone"
        | "unsureForGood"
        | "awaitPeople"
        | "mustCheck"
      >,
    ) => {
      if (voice.real) {
        const connection = Object.assign(new EventEmitter(), {
          state: { status: VoiceConnectionStatus.Ready },
          joinConfig: { channelId: "voice-1" },
        });
        voice.supervised = connection;
        return original.superviseVoiceConnection(connection as never, label, handlers as never);
      }
      const stop = vi.fn(() => events.push("stopped supervising"));
      const mayRecord = vi.fn(() => true);
      const supervised = {
        stop,
        mayRecord,
        awaySince: vi.fn((): Date | null => null),
        voiceReplaced: vi.fn(),
        isRecording: vi.fn(() => mayRecord()),
        reconnect: vi.fn(() => true),
        guildGone: vi.fn(),
        unsureForGood: vi.fn(),
        awaitPeople: vi.fn(),
        mustCheck: vi.fn(() => !mayRecord()),
      };
      voice.supervisors.push({ ...handlers, ...supervised });
      if (!voice.slowJoin) handlers.onJoined?.();
      return supervised;
    },
  };
});
vi.mock("./voice-channel-watch.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./voice-channel-watch.ts")>()),
  watchVoiceChannel: (
    _client: unknown,
    _guildId: string,
    channelId: string,
    options: (typeof voice.watches)[number]["options"],
  ) => {
    const watch = {
      options,
      channelId,
      emptySince: null as number | null,
      heard: vi.fn(),
      extend: vi.fn(),
      stop: vi.fn(() => events.push("stopped watching")),
      checkNow: vi.fn(() => {
        if (voice.emptyAtFirst) options.onGraceStart!(120_000);
      }),
    };
    voice.watches.push(watch);
    return watch;
  },
}));

const { attachRecordingSession, SPLIT_ANYWAY_MS, SPLIT_AT_PAUSE_MS, SPLIT_RETRY_MS } =
  await import("./session.ts");
const { isSilent, lookAtDisks, SilentDiskError } = await import("./disk.ts");
const { readStrangerNote } = await import("./stranger-clips.ts");
const {
  getActiveSession,
  getEndings,
  addUnfinishedShutdown,
  getUnfinishedShutdown,
  removeUnfinishedShutdown,
  setActiveSession,
} = await import("./recording.ts");
const { postStartNotice } = await import("./start-notice.ts");
const { retryUnsavedClips } = await import("./unsaved-clips.ts");
const { readRemovedClips } = await import("./removed-clips.ts");
const { hasNoClips, noteFailedStart, retryFailedStarts, startFailed, startWasUnderway } =
  await import("./failed-start.ts");
const { StartAttempt, StartEndedError } = await import("./start-attempt.ts");
const { DEAFENED_WARNING, LOOK_EVERY_MS, unheardWarning } = await import("./audio-watch.ts");
const { readStopMark } = await import("./stop-mark.ts");
const { openRestartNote } = await import("./restart-note.ts");
const { noteWaiting, readWaiting } = await import("./waiting-note.ts");
const { SessionShutdownIncompleteError } = await import("./session-end.ts");
const {
  DENIED_REASON,
  NO_ANSWER_REASON,
  NOT_RESUMED_REASON,
  REMOVED_REASON,
  restartedMessage,
  STRANGERS_REASON,
  VOICE_LOST_WARNING,
  voiceLostNotice,
} = await import("./voice-connection.ts");

const GUILD = "guild-1";
const SESSION = "session-1";
const RUN = "run-1";
const SAVING = "Libby is saving the audio.";
const UNSAVED =
  "Libby hasn't been able to save the audio yet. She still has it and will keep trying. The recap has to wait until it's saved.";
const RECAP = "The recap will be posted here when it's ready.";
const noticeNotes = () =>
  (notice.closeRecordingNotice.mock.calls as unknown[][]).map(([, , note]) => note);
const SILENT_FRAME_BYTES = 960 * 2 * 2;

let sessionDir: string;
const sent: string[] = [];

function packet(text: string): Buffer {
  return Buffer.from(text);
}

function fakeClient() {
  const channel = {
    isSendable: () => true,
    send: vi.fn(async ({ content }: { content: string }) => {
      const at = sent.push(content) - 1;
      const message = {
        content,
        edit: async (next: { content: string }) => {
          sent[at] = next.content;
          return Object.assign(message, next);
        },
        delete: vi.fn(async () => void sent.splice(sent.indexOf(content), 1)),
      };
      return message;
    }),
  };
  const guild = {
    available: true,
    shard: { status: Status.Ready as Status },
    shardId: 0,
    id: GUILD,
    voiceStates: { cache: new Map() },
    channels: {
      cache: new Map([
        [
          "voice-1",
          {
            id: "voice-1",
            isVoiceBased: () => true,
            members: new Map([["alice", { user: { bot: false }, voice: {} }]]),
          },
        ],
      ]),
    },
  };
  return {
    channel,
    guild,
    client: Object.assign(new EventEmitter(), {
      channels: { fetch: vi.fn(async () => channel) },
      guilds: { cache: new Map([[GUILD, guild]]) },
    }) as unknown as Client,
  };
}

const MINUTE = 60_000;

const members = new Map([
  ["alice", { user: { bot: false, username: "alice_plays" } }],
  ["music-bot", { user: { bot: true, username: "Groovy" } }],
]);

// An hour ago, for a session that has gone on for that long.
const begun = new Date("2026-12-18T20:00:00Z");

function attach(
  resumed = false,
  people: Pick<
    import("./session.ts").ResumedSession,
    "people" | "peopleComplete" | "noticeUpdated"
  > = {
    people: ["alice"],
    peopleComplete: true,
  },
  startedBy: string | null = null,
) {
  const { client, channel, guild } = fakeClient();
  const voiceChannel = {
    guild: { voiceAdapterCreator: {}, members: { cache: members } },
  } as unknown as VoiceBasedChannel;
  attachRecordingSession(
    client,
    voiceChannel,
    GUILD,
    "voice-1",
    SESSION,
    RUN,
    sessionDir,
    "campaign-1",
    resumed
      ? {
          ...people,
          awaySince: new Date(Date.now() - 60_000),
          campaignName: "The Sunken Library",
        }
      : null,
    begun,
    {
      campaignName: "The Sunken Library",
      control: "members",
      dmId: null,
      memberIds: new Set(),
      adminIds: new Set(),
    },
    startedBy,
  );
  return {
    connection: voice.connections.at(-1)!,
    receiver: voice.connections.at(-1)!.receiver,
    supervisor: voice.supervisors.at(-1)!,
    watch: voice.watches.at(-1)!,
    session: getActiveSession(GUILD)!,
    channel,
    guild,
    client,
  };
}

// What an encoder was given, without the silence that fills pauses.
function clipAudio(encoder: FakeClipEncoder): string {
  return Buffer.concat(encoder.input)
    .toString("latin1")
    .replace(/\xf8\xff\xfe/g, "");
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  notice.closeRecordingNotice.mockResolvedValue(true);
  stopOutcome.readStopOutcome.mockResolvedValue("recap");
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
  });
  vi.setSystemTime(new Date("2026-12-18T21:00:00Z"));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  events.length = 0;
  sent.length = 0;
  voice.connections.length = 0;
  clipFiles.busyClips.clear();
  voice.supervisors.length = 0;
  voice.watches.length = 0;
  voice.encoders.length = 0;
  voice.spawns = 0;
  voice.cannotSpawn = false;
  voice.emptyAtFirst = false;
  voice.real = false;
  voice.slowJoin = false;
  FakeOpusDecoder.created = 0;
  sessionDir = mkdtempSync(path.join(tmpdir(), "libby-session-test-"));

  worker.registerAudioSegment.mockImplementation(async (_s, _r, ref: { userId: string }) => {
    events.push(`registered ${ref.userId}`);
  });
  worker.completeAudioSegment.mockImplementation(async (_s, _r, _path, ref: { userId: string }) => {
    events.push(`uploaded ${ref.userId}`);
  });
  worker.discardAudioSegment.mockImplementation(async () => {
    events.push("discarded");
  });
  worker.beginSessionShutdown.mockImplementation(async () => {
    events.push("began shutdown");
  });
  worker.finishSessionShutdown.mockImplementation(async () => {
    events.push("finished shutdown");
  });
  clipFiles.checkClipAudio.mockReturnValue("usable");
  clipFiles.saveUnsavedClips.mockImplementation(async () => {
    events.push("saved leftover clips");
    return 0;
  });
  clipFiles.removeSavedClips.mockImplementation(async () => {
    events.push("removed saved clips");
  });
  clipFiles.removeClip.mockImplementation(async (dir: string, id: string) => {
    for (const ext of [".ogg", ".json"]) rmSync(path.join(dir, "clips", id + ext), { force: true });
    return true;
  });
  clipFiles.removeStrangersClips.mockImplementation(
    async (sessionId: string, dir: string, ids: string[]) => {
      for (const id of ids) await clipFiles.removeClip(dir, id);
      await worker.removeAudioSegments(sessionId, ids, "a stranger");
      return true;
    },
  );
  db.getProcessingRun.mockResolvedValue({ notificationChannelId: "text-1" });
  db.recordRecordingHeartbeat.mockResolvedValue(true);
});

afterEach(() => {
  setActiveSession(GUILD, null);
  for (let left; (left = getUnfinishedShutdown(GUILD)); ) removeUnfinishedShutdown(GUILD, left);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  rmSync(sessionDir, { recursive: true, force: true });
});

describe("attachRecordingSession", () => {
  it("notes when the folder of a session that goes on was missing", () => {
    const note = path.join(sessionDir, "folder-made-again.json");
    attach();
    expect(existsSync(note)).toBe(false);
    rmSync(path.join(sessionDir, "clips"), { recursive: true });
    attach(true);
    expect(existsSync(note)).toBe(true);
  });

  it("registers the session and starts watching the channel and connection", () => {
    const { session, watch } = attach();

    expect(session.segmentCount).toBe(0);
    expect(session.startedAt).toEqual(new Date());
    expect(watch.options.graceMs).toBe(120_000);
    expect(watch.checkNow).toHaveBeenCalledOnce();
    expect(existsSync(path.join(sessionDir, "clips"))).toBe(true);
  });
});

describe("stopping while storage hangs", () => {
  it("closes the session within about two minutes, leaving the upload running", async () => {
    let answer!: () => void;
    worker.completeAudioSegment.mockImplementation(
      () => new Promise<void>((resolve) => (answer = resolve)),
    );
    stopOutcome.readStopOutcome.mockResolvedValue("unsaved");
    const { receiver, session } = attach();
    receiver.speak("alice", packet("hello"));
    await settle();

    let stopped = false;
    const stopping = session.end().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(130_000);

    expect(stopped).toBe(true);
    await stopping;
    expect(noticeNotes()).toEqual([SAVING, UNSAVED]);
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    // Not given up on: neither discarded nor taken for a leftover clip.
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();

    // What it said is settled again once the upload has ended.
    stopOutcome.readStopOutcome.mockResolvedValue("recap");
    answer();
    await settle();
    await expect(session.settled).resolves.toBe("recap");
    expect(noticeNotes()).toEqual([SAVING, UNSAVED, RECAP]);
    expect(stopOutcome.outcomeTold).toHaveBeenLastCalledWith(SESSION, "recap");
  });

  it("takes back the failure notice of an upload that fails long after the stop", async () => {
    let refuse!: (error: Error) => void;
    worker.completeAudioSegment.mockImplementation(
      () => new Promise<void>((_, reject) => (refuse = reject)),
    );
    stopOutcome.readStopOutcome.mockResolvedValue("unsaved");
    const { receiver, session } = attach();
    receiver.speak("alice", packet("hello"));
    await settle();
    const stopping = session.end();
    await vi.advanceTimersByTimeAsync(130_000);
    await stopping;
    stopOutcome.outcomeTold.mockClear();

    refuse(new Error("storage gave up"));
    await settle();

    expect(stopOutcome.outcomeTold).toHaveBeenCalledExactlyOnceWith(SESSION, "unsaved");
  });
});

describe("whether nobody spoke", () => {
  const heardAll = () => stopOutcome.readStopOutcome.mock.calls.at(-1)?.[2].heardAll;

  it.each([true, false])("says whether the bot restarted: %s", async (resumed) => {
    await attach(resumed).session.end();
    expect(stopOutcome.readStopOutcome.mock.calls.at(-1)?.[2]).toMatchObject({
      restarted: resumed,
    });
  });

  it("is certain when this process recorded all of it and lost nothing", async () => {
    const { receiver, session } = attach();
    clipFiles.checkClipAudio.mockReturnValue("empty");
    worker.registerAudioSegment.mockRejectedValue(new Error("database down"));
    receiver.speak("alice", packet("(cough)"));
    await settle();
    await session.end();
    expect(heardAll()).toBe(true);
    await expect(session.settled).resolves.toBeNull();
  });

  it("is not after a restart", async () => {
    await attach(true).session.end();
    expect(heardAll()).toBe(false);
  });

  it("goes with whether a stranger was heard", async () => {
    const { client, receiver, supervisor, session } = attach();
    worker.registerAudioSegment.mockRejectedValue(new Error("database down"));
    clipFiles.checkClipAudio.mockReturnValue("empty");
    client.emit(Events.ShardReconnecting, 0);
    receiver.speak("mallory", packet("who?"));
    await settle();
    supervisor.onLost(STRANGERS_REASON);
    await settle();
    await session.end();
    expect(stopOutcome.readStopOutcome.mock.calls.at(-1)?.[2]).toEqual({
      heardAll: true,
      strangersHeard: true,
      restarted: false,
    });
  });

  it("is not when no encoder could be started for someone", async () => {
    voice.cannotSpawn = true;
    const { receiver, session } = attach();
    receiver.speak("alice", packet("hello"));
    await settle();
    await session.end();
    expect(heardAll()).toBe(false);
  });

  it("is not when someone's audio stream failed", async () => {
    clipFiles.checkClipAudio.mockReturnValue("empty");
    const { receiver, session } = attach();
    receiver.speak("alice", packet("hello"));
    await settle();
    receiver.fail("alice");
    await settle();
    await session.end();
    expect(heardAll()).toBe(false);
  });

  it("is not when an encoder failed in the middle of a clip", async () => {
    clipFiles.checkClipAudio.mockReturnValue("empty");
    const { receiver, session } = attach();
    receiver.speak("alice", packet("hello"));
    await settle();
    voice.encoders[0].crash();
    await settle();
    await session.end();
    expect(heardAll()).toBe(false);
  });

  it("is not when someone spoke after something else had ended the session", async () => {
    worker.registerAudioSegment.mockRejectedValue(new db.SessionNotRecordingError());
    const { receiver, session } = attach();
    receiver.speak("alice", packet("hello"));
    await settle();
    await session.end();
    expect(heardAll()).toBe(false);
  });

  it("is not when a clip could not be registered while it was recorded", async () => {
    const { receiver, session } = attach();
    worker.registerAudioSegment.mockRejectedValue(new Error("database down"));
    receiver.speak("alice", packet("hello"));
    await settle();
    await session.end();
    expect(heardAll()).toBe(false);
  });
});

describe("an activation", () => {
  it("records a speaker from the first packet and uploads the clip once they fall silent", async () => {
    const { receiver, session } = attach();

    receiver.speak("alice", packet("hello"), packet("there"));
    await settle();

    expect(receiver.history[0].options).toEqual({
      end: { behavior: EndBehaviorType.AfterSilence, duration: 2000 },
    });
    expect(worker.registerAudioSegment).toHaveBeenCalledWith(
      SESSION,
      RUN,
      expect.objectContaining({
        userId: "alice",
        username: "alice_plays",
        timestamp: "2026-12-18T21:00:00.000Z",
        audioFile: expect.stringMatching(/^clips\/[0-9a-f-]{36}\.ogg$/),
      }),
    );
    expect(session.segmentCount).toBe(1);

    vi.setSystemTime(new Date("2026-12-18T21:00:05Z"));
    receiver.fallSilent("alice");
    await settle();

    const [encoder] = voice.encoders;
    expect(Buffer.concat(encoder.input).toString()).toBe("hellothere");
    const ref = worker.registerAudioSegment.mock.calls[0][2];
    expect(worker.completeAudioSegment).toHaveBeenCalledWith(
      SESSION,
      RUN,
      path.join(sessionDir, ref.audioFile),
      // The clip ended when its speaker stopped, before the closing silence.
      { ...ref, endedAt: "2026-12-18T21:00:03.000Z" },
    );
    expect(events).toEqual(["registered alice", "clip input ended", "uploaded alice"]);
  });

  it("starts a new clip when the same speaker talks again after their clip ended", async () => {
    const { receiver } = attach();

    receiver.speak("alice", packet("one"));
    receiver.speak("alice", packet("two"));
    await settle();
    expect(worker.registerAudioSegment).toHaveBeenCalledOnce();

    receiver.fallSilent("alice");
    await settle();
    receiver.speak("alice", packet("three"));
    receiver.fallSilent("alice");
    await settle();

    expect(worker.registerAudioSegment).toHaveBeenCalledTimes(2);
    const [first, second] = worker.registerAudioSegment.mock.calls.map(([, , ref]) => ref);
    expect(first.segmentId).not.toBe(second.segmentId);
    expect(voice.encoders.map((e) => Buffer.concat(e.input).toString())).toEqual([
      "onetwo",
      "three",
    ]);
    expect(worker.completeAudioSegment).toHaveBeenCalledTimes(2);
  });

  it("keeps one clip across a short pause, though the speaker starts speaking again", async () => {
    const { receiver } = attach();

    receiver.speak("alice", packet("so the dragon"));
    await settle();
    receiver.pause("alice");
    receiver.speak("alice", packet(" ... wakes up"));
    receiver.fallSilent("alice");
    await settle();

    expect(worker.registerAudioSegment).toHaveBeenCalledOnce();
    expect(voice.encoders).toHaveLength(1);
    expect(Buffer.concat(voice.encoders[0].input).toString()).toBe("so the dragon ... wakes up");
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
  });

  it("never records a bot", async () => {
    const { receiver } = attach();

    receiver.speak("music-bot", packet("la la"));
    await settle();

    expect(receiver.history).toHaveLength(0);
    expect(worker.registerAudioSegment).not.toHaveBeenCalled();
  });

  it("labels a speaker missing from the member cache by their id", async () => {
    const { receiver } = attach();

    receiver.speak("stranger", packet("hi"));
    await settle();

    expect(worker.registerAudioSegment.mock.calls[0][2]).toMatchObject({
      userId: "stranger",
      username: "stranger",
    });
  });

  it("ends the session when the database answers that it no longer records, and keeps nothing of clips begun since", async () => {
    const bobs = deferred();
    worker.registerAudioSegment.mockImplementation(async (_s, _r, { userId }) => {
      // Bob's answer comes when the session is ending already.
      if (userId === "bob") await bobs.promise;
      throw new db.SessionNotRecordingError();
    });
    const { receiver } = attach();

    receiver.speak("bob", packet("me too"));
    receiver.speak("alice", packet("said after the end"));
    await settle();
    receiver.speak("alice", packet("too late"));
    bobs.resolve();
    await settle();

    expect(events).toContain("left voice");
    expect(events).toContain("saved leftover clips");
    expect(voice.encoders).toHaveLength(2);
    for (const { outputPath } of voice.encoders) expect(existsSync(outputPath)).toBe(false);
    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "notes a clip begun after the end before deleting it, for as long as the disk refuses (%s)",
    async (refuses) => {
      worker.registerAudioSegment.mockRejectedValue(new db.SessionNotRecordingError());
      const { receiver } = attach();
      const notes: ReturnType<typeof readRemovedClips>[] = [];
      const refuse = async () => {
        notes.push(readRemovedClips(sessionDir));
        return false;
      };
      if (refuses) {
        clipFiles.removeClip.mockImplementation(refuse);
        clipFiles.removeStrangersClips.mockResolvedValue(false);
      } else clipFiles.removeClip.mockImplementationOnce(refuse);

      receiver.speak("alice", packet("said after the end"));
      await settle();

      const { segmentId } = worker.registerAudioSegment.mock.calls[0][2];
      expect(notes[0]).toEqual([segmentId]);
      expect(clipFiles.saveUnsavedClips.mock.calls[0]![3].skip).toContain(segmentId);
      expect(existsSync(voice.encoders[0].outputPath)).toBe(refuses);
      expect(readRemovedClips(sessionDir)).toEqual(refuses ? [segmentId] : null);
    },
  );

  it("deletes a clip begun after the end at once also when nothing is in it", async () => {
    worker.registerAudioSegment.mockRejectedValue(new db.SessionNotRecordingError());
    clipFiles.checkClipAudio.mockReturnValue("empty");
    // The database goes away before the session can be closed.
    const database = deferred();
    worker.beginSessionShutdown.mockImplementation(() => database.promise);
    const { receiver, session } = attach();
    receiver.speak("alice", packet("(cough)"));
    await settle();
    expect(existsSync(voice.encoders[0].outputPath)).toBe(false);
    database.resolve();
    await session.end();
  });

  it("keeps a clip of a session that isn't in the database, and doesn't note it", async () => {
    worker.registerAudioSegment.mockRejectedValue(new db.SessionNotRecordingError(false));
    const { receiver } = attach();
    receiver.speak("alice", packet("said during the session"));
    await settle();
    expect(events).toContain("left voice");
    expect(existsSync(voice.encoders[0].outputPath)).toBe(true);
    expect(readRemovedClips(sessionDir)).toBeNull();
    expect(clipFiles.saveUnsavedClips.mock.calls[0]![3].skip.size).toBe(0);
  });

  it("keeps a clip refused after an outage, which may have begun before the end", async () => {
    worker.registerAudioSegment.mockRejectedValueOnce(new Error("connection refused"));
    worker.registerAudioSegment.mockRejectedValue(new db.SessionNotRecordingError());
    const { receiver } = attach();

    receiver.speak("alice", packet("said before anyone knew"));
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();

    const [encoder] = voice.encoders;
    expect(clipAudio(encoder)).toBe("said before anyone knew");
    expect(events).toContain("left voice");
    // Whether it began before the session was stopped is for
    // registerLateSegments to say, through saveUnsavedClips.
    expect(existsSync(encoder.outputPath)).toBe(true);
    expect(clipFiles.writeSidecar).toHaveBeenLastCalledWith(
      encoder.outputPath,
      RUN,
      expect.objectContaining({ userId: "alice", endedAt: expect.any(String) }),
    );
    expect(events.indexOf("saved leftover clips")).toBeGreaterThan(events.indexOf("left voice"));
    expect(readRemovedClips(sessionDir)).toBeNull();
    expect(clipFiles.saveUnsavedClips.mock.calls[0]![3].skip.size).toBe(0);
    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
  });

  it("keeps nothing of a clip whose refusal comes after a beat found the session closed", async () => {
    const answer = deferred();
    const { receiver } = attach();
    await settle();
    db.recordRecordingHeartbeat.mockResolvedValue(false);
    worker.registerAudioSegment.mockImplementation(async () => {
      await answer.promise;
      throw new db.SessionNotRecordingError();
    });
    await vi.advanceTimersByTimeAsync(59_900);
    receiver.speak("alice", packet("said after the end"));
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(events).toContain("left voice");

    answer.resolve();
    await settle();

    expect(existsSync(voice.encoders[0].outputPath)).toBe(false);
  });

  it("keeps a clip refused because this bot is ending the session itself", async () => {
    const answer = deferred();
    worker.registerAudioSegment.mockImplementation(async () => {
      await answer.promise;
      throw new db.SessionNotRecordingError();
    });
    const { receiver, session } = attach();
    receiver.speak("alice", packet("the last words"));
    await settle();

    const ending = session.end();
    answer.resolve();
    await ending;

    const [encoder] = voice.encoders;
    expect(clipAudio(encoder)).toBe("the last words");
    expect(readRemovedClips(sessionDir)).toBeNull();
    expect(existsSync(encoder.outputPath)).toBe(true);
    expect(clipFiles.saveUnsavedClips.mock.calls[0]![3].skip.size).toBe(0);
  });

  it("keeps recording while the database is down, and saves the clip once it is back", async () => {
    worker.registerAudioSegment.mockRejectedValue(new Error("connection refused"));
    const { receiver } = attach();

    receiver.speak("alice", packet("said in the outage"));
    await settle();
    await vi.advanceTimersByTimeAsync(20_000);
    receiver.speak("alice", packet(" and still talking"));
    await settle();
    expect(voice.encoders[0].inputEnded).toBe(false);
    worker.registerAudioSegment.mockResolvedValue(undefined);
    receiver.fallSilent("alice");
    await settle();
    expect(worker.completeAudioSegment).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(30_000);
    await settle();

    expect(voice.encoders).toHaveLength(1);
    // With the pause between them filled with silence.
    const recorded = Buffer.concat(voice.encoders[0].input).toString();
    expect(recorded).toMatch(/^said in the outage.* and still talking$/s);
    const refs = worker.registerAudioSegment.mock.calls.map(([, , ref]) => ref);
    expect(refs.length).toBeGreaterThan(2);
    expect(new Set(refs.map((ref) => ref.segmentId)).size).toBe(1);
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
    expect(existsSync(voice.encoders[0].outputPath)).toBe(true);
  });

  it("writes a sidecar before the clip is registered, saying whose it is", async () => {
    const { receiver } = attach();
    receiver.speak("alice", packet("hello"));
    expect(clipFiles.writeSidecar).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/\.ogg$/),
      RUN,
      expect.objectContaining({ userId: "alice", timestamp: "2026-12-18T21:00:00.000Z" }),
    );
  });

  it("discards a clip without meaningful audio", async () => {
    clipFiles.checkClipAudio.mockReturnValue("empty");
    const { receiver } = attach();

    receiver.speak("alice", packet("."));
    receiver.fallSilent("alice");
    await settle();

    const ref = worker.registerAudioSegment.mock.calls[0][2];
    expect(worker.discardAudioSegment).toHaveBeenCalledWith(
      SESSION,
      RUN,
      ref.segmentId,
      "Audio clip did not contain meaningful data",
    );
    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
  });

  it("leaves a clip the disk can't read for when the session ends", async () => {
    clipFiles.checkClipAudio.mockReturnValue("unreadable");
    const { receiver, session } = attach();

    receiver.speak("alice", packet("hello"));
    receiver.fallSilent("alice");
    await settle();

    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    expect(clipFiles.removeClip).not.toHaveBeenCalled();
    // Not busy any more, so saveUnsavedClips looks at it.
    expect(clipFiles.busyClips.size).toBe(0);
    await session.end();
    expect(clipFiles.saveUnsavedClips).toHaveBeenCalled();
    expect(stopOutcome.readStopOutcome.mock.calls.at(-1)?.[2]).toEqual({
      heardAll: false,
      strangersHeard: false,
      restarted: false,
    });
  });

  it("keeps the sidecar of an unregistered clip the disk can't read", async () => {
    clipFiles.checkClipAudio.mockReturnValue("unreadable");
    worker.registerAudioSegment.mockRejectedValue(new Error("database down"));
    const { receiver, session } = attach();

    receiver.speak("alice", packet("hello"));
    receiver.fallSilent("alice");
    await settle();
    await session.end();

    expect(clipFiles.writeSidecar).toHaveBeenLastCalledWith(
      expect.stringMatching(/\.ogg$/),
      RUN,
      expect.objectContaining({ userId: "alice", endedAt: expect.any(String) }),
    );
    expect(clipFiles.removeClip).not.toHaveBeenCalled();
  });

  it("leaves a clip whose file is gone for later: it may be on a disk that is missing", async () => {
    clipFiles.checkClipAudio.mockReturnValue("missing");
    const { receiver } = attach();

    receiver.speak("alice", packet("hello"));
    receiver.fallSilent("alice");
    await settle();

    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
  });

  it("has a file from the start, so that a crash never leaves a clip without one", async () => {
    const { receiver } = attach();
    receiver.speak("alice", packet("hello"));
    const [ref] = worker.registerAudioSegment.mock.calls.map(
      (call) => call[2] as { audioFile: string },
    );
    expect(existsSync(path.join(sessionDir, ref!.audioFile))).toBe(true);
  });

  it("saves what a failed encoder wrote", async () => {
    const { receiver } = attach();

    receiver.speak("alice", packet("hello"));
    await settle();
    voice.encoders[0].outcome = "fail";
    receiver.fallSilent("alice");
    await settle();

    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    expect(voice.encoders).toHaveLength(1);
  });

  it("discards a clip whose encoder failed before writing any audio", async () => {
    clipFiles.checkClipAudio.mockReturnValue("empty");
    const { receiver } = attach();

    receiver.speak("alice", packet("hello"));
    await settle();
    voice.encoders[0].outcome = "fail";
    receiver.fallSilent("alice");
    await settle();

    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
    expect(worker.discardAudioSegment).toHaveBeenCalledWith(
      SESSION,
      RUN,
      expect.any(String),
      "ffmpeg exited with 1",
    );
  });

  it("replaces a corrupt packet with silence and keeps recording", async () => {
    const { receiver } = attach();

    receiver.speak("alice", packet("before"));
    await settle();
    receiver.speak("alice", CORRUPT_PACKET);
    await settle();
    receiver.speak("alice", packet("after"));
    receiver.fallSilent("alice");
    await settle();

    const [encoder] = voice.encoders;
    expect(encoder.input.map((chunk) => chunk.length)).toEqual([
      "before".length,
      SILENT_FRAME_BYTES,
      "after".length,
    ]);
    expect(encoder.input[1].every((byte) => byte === 0)).toBe(true);
    expect(FakeOpusDecoder.created).toBe(2);
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
  });

  it("saves what was received when the receive stream fails", async () => {
    const { receiver } = attach();

    receiver.speak("alice", packet("partial"));
    await settle();
    receiver.fail("alice");
    await settle();
    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
    // Nothing more comes, so the clip ends as after any silence.
    receiver.pause("alice");
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();

    expect(clipAudio(voice.encoders[0])).toBe("partial");
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
    expect(worker.completeAudioSegment.mock.calls[0][3].endedAt).toBe("2026-12-18T21:00:00.000Z");
    expect(receiver.subscriptions.size).toBe(0);
  });
});

describe("a speaker whose clip fails while they talk", () => {
  it("gets a new clip at once when the encoder fails, and both are saved", async () => {
    const { receiver, session } = attach();
    receiver.speak("alice", packet("first half"));
    await settle();

    voice.encoders[0].crash();
    await settle();
    // No pause, so Discord doesn't say they start speaking again.
    receiver.speak("alice", packet("second half"));
    receiver.fallSilent("alice");
    await settle();

    expect(voice.encoders.map(clipAudio)).toEqual(["first half", "second half"]);
    expect(worker.completeAudioSegment).toHaveBeenCalledTimes(2);
    expect(session.segmentCount).toBe(2);
  });

  it("stays in the same clip when the receive stream fails", async () => {
    const { receiver } = attach();
    receiver.speak("alice", packet("first half"));
    await settle();

    receiver.fail("alice");
    await settle();
    receiver.speak("alice", packet(", second half"));
    receiver.fallSilent("alice");
    await settle();

    expect(voice.encoders.map(clipAudio)).toEqual(["first half, second half"]);
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
  });

  it("waits longer and longer while clips keep failing, though they pause and start again", async () => {
    const { receiver } = attach();
    receiver.speak("alice", packet("a"));
    await settle();
    for (let ms = 0; ms < 60_000; ms += 100) {
      const encoder = voice.encoders.at(-1)!;
      if (encoder.exitCode === null) encoder.crash();
      await settle(3);
      await vi.advanceTimersByTimeAsync(100);
      receiver.pause("alice");
      receiver.speak("alice", packet("a"));
    }

    // At 0, 0, 0.5, 1.5, 3.5 seconds or just after, then every 5 seconds.
    expect(voice.encoders.length).toBeGreaterThanOrEqual(14);
    expect(voice.encoders.length).toBeLessThanOrEqual(16);
  });

  it("is recorded again once the wait is over, though they never paused", async () => {
    const { receiver } = attach();
    receiver.speak("alice", packet("a"));
    await settle();
    voice.encoders[0].crash();
    await settle();
    receiver.speak("alice", packet("a"));
    await settle();
    voice.encoders[1].crash();
    await settle();
    expect(voice.encoders).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(500);
    receiver.speak("alice", packet("b"));
    await settle();

    expect(voice.encoders).toHaveLength(3);
    expect(clipAudio(voice.encoders[2])).toBe("b");
  });

  it("is not recorded again if they stopped talking, or once the session ends", async () => {
    const { receiver, session } = attach();
    receiver.speak("alice", packet("a"));
    await settle();
    receiver.pause("alice");
    voice.encoders[0].crash();
    await settle();
    expect(voice.encoders).toHaveLength(1);

    receiver.speak("alice", packet("b"));
    await settle();
    voice.encoders[1].crash();
    await settle();
    await session.end();
    await vi.advanceTimersByTimeAsync(60_000);
    receiver.speak("alice", packet("c"));
    await settle();

    expect(voice.encoders).toHaveLength(2);
  });
});

describe("a speaker whose clip fails as they finish talking", () => {
  it.each(["encoder", "stream"])(
    "has their next speech dated by when it began (%s)",
    async (failure) => {
      const { receiver } = attach();
      receiver.speak("alice", packet("first"));
      await settle();
      // Still counted as speaking, but no packet follows.
      if (failure === "encoder") voice.encoders[0].crash();
      else receiver.fail("alice");
      await settle();
      expect(voice.encoders).toHaveLength(1);
      receiver.pause("alice");

      await vi.advanceTimersByTimeAsync(12_000);
      receiver.speak("alice", packet("second"));
      receiver.fallSilent("alice");
      await settle();

      expect(voice.encoders.map(clipAudio)).toEqual(["first", "second"]);
      expect(worker.registerAudioSegment).toHaveBeenCalledTimes(2);
      expect(worker.registerAudioSegment.mock.calls[1][2].timestamp).toBe(
        "2026-12-18T21:00:12.000Z",
      );
    },
  );

  it("records nothing more once the session ends", async () => {
    const { receiver, session } = attach();
    receiver.speak("alice", packet("first"));
    await settle();
    voice.encoders[0].crash();
    await settle();
    expect(receiver.subscriptions.size).toBe(1);

    const ending = session.end();
    receiver.speak("alice", packet("too late"));
    await ending;
    await settle();

    expect(voice.encoders).toHaveLength(1);
    expect(receiver.subscriptions.size).toBe(0);
  });
});

describe("a speaker whose packets can't all be read", () => {
  it("is recorded in one clip, with every packet that can", async () => {
    const warned = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const { receiver } = attach();
    for (let i = 0; i < 50; i++) {
      receiver.speak("alice", packet(`${i} `));
      await settle(3);
      receiver.fail("alice");
      await settle(3);
      await vi.advanceTimersByTimeAsync(40);
      // So the pass over unsaved clips leaves it alone all along.
      expect(clipFiles.busyClips.size).toBe(1);
    }
    receiver.speak("alice", packet("end"));
    receiver.fallSilent("alice");
    await settle();

    const all = Array.from({ length: 50 }, (_, i) => `${i} `).join("");
    expect(voice.encoders.map(clipAudio)).toEqual([`${all}end`]);
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
    expect(clipFiles.busyClips.size).toBe(0);
    expect(vi.mocked(console.error)).toHaveBeenCalledOnce();
    // Node warns once a stream collects more than 10 listeners.
    expect(warned).not.toHaveBeenCalled();
  });

  it("gets a new clip when one can be read again after 2 s, though they never paused", async () => {
    const { receiver } = attach();
    receiver.speak("alice", packet("before"));
    await settle();
    for (let ms = 0; ms < 10_000; ms += 100) {
      receiver.fail("alice");
      await settle(2);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(voice.encoders).toHaveLength(1);
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();

    receiver.speak("alice", packet("after"));
    receiver.fallSilent("alice");
    await settle();
    expect(voice.encoders.map(clipAudio)).toEqual(["before", "after"]);
    expect(worker.registerAudioSegment.mock.calls[1][2].timestamp).toBe("2026-12-18T21:00:10.000Z");
    // The first, and one about every 5 seconds.
    expect(vi.mocked(console.error).mock.calls.length).toBeLessThanOrEqual(3);
  });

  it.each([
    ["back", -3_600_000],
    ["forward", 3_600_000],
  ])("keeps its clip open for 2 s, no more, with the clock set %s", async (_way, ms) => {
    const { receiver } = attach();
    receiver.speak("alice", packet("words"));
    await settle();
    vi.setSystemTime(Date.now() + ms);
    receiver.fail("alice");
    await settle();
    receiver.pause("alice");
    await vi.advanceTimersByTimeAsync(1_900);
    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
  });

  it("is not recorded again once the session ends", async () => {
    const { receiver, session } = attach();
    receiver.speak("alice", packet("words"));
    await settle();
    receiver.fail("alice");
    await session.end();
    await settle();
    receiver.speak("alice", packet("too late"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(voice.encoders.map(clipAudio)).toEqual(["words"]);
    expect(receiver.subscriptions.size).toBe(0);
  });
});

describe("an encoder that can't be started", () => {
  it("is tried again with the backoff, and records nothing by halves", async () => {
    voice.cannotSpawn = true;
    const { receiver } = attach();
    for (let ms = 0; ms < 2_000; ms += 20) {
      receiver.speak("alice", packet("a"));
      await settle(2);
      await vi.advanceTimersByTimeAsync(20);
    }
    // At 0, 0, 0.5 and 1.5 seconds.
    expect(voice.spawns).toBe(4);
    expect(worker.registerAudioSegment).not.toHaveBeenCalled();
    expect(clipFiles.writeSidecar).not.toHaveBeenCalled();
    expect(receiver.subscriptions.size).toBe(0);

    voice.cannotSpawn = false;
    await vi.advanceTimersByTimeAsync(1_500);
    receiver.speak("alice", packet("back"));
    receiver.fallSilent("alice");
    await settle();
    expect(voice.encoders.map(clipAudio)).toEqual(["back"]);
  });

  it("leaves a long clip going, and splits it later", async () => {
    const { receiver } = attach();
    receiver.speak("alice", packet("one "));
    await settle();
    voice.cannotSpawn = true;
    await vi.advanceTimersByTimeAsync(SPLIT_ANYWAY_MS);
    receiver.speak("alice", packet("two "));
    await settle();
    expect(voice.spawns).toBe(2);
    expect(voice.encoders[0].inputEnded).toBe(false);

    voice.cannotSpawn = false;
    await vi.advanceTimersByTimeAsync(SPLIT_RETRY_MS);
    receiver.speak("alice", packet("three"));
    receiver.fallSilent("alice");
    await settle();
    expect(voice.encoders.map(clipAudio)).toEqual(["one two ", "three"]);
  });
});

describe("a clip that goes on for minutes", () => {
  it("is split at the first short pause after 5 minutes, losing nothing", async () => {
    const { receiver } = attach();
    receiver.speak("alice", packet("one "));
    await vi.advanceTimersByTimeAsync(SPLIT_AT_PAUSE_MS - 1);
    receiver.pause("alice");
    receiver.speak("alice", packet("two "));
    await settle();
    expect(voice.encoders).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    receiver.speak("alice", packet("three "));
    receiver.pause("alice");
    receiver.speak("alice", packet("four "), packet("five"));
    await settle();
    receiver.fallSilent("alice");
    await settle();

    expect(voice.encoders.map(clipAudio)).toEqual(["one two three ", "four five"]);
    expect(receiver.history).toHaveLength(1);
    const uploads = worker.completeAudioSegment.mock.calls.map(([, , , ref]) => ref);
    expect(uploads).toHaveLength(2);
    expect(uploads[1].timestamp).toBe("2026-12-18T21:05:00.000Z");
    expect(uploads[0].endedAt).toBe("2026-12-18T21:05:00.000Z");
  });

  it("is split after 10 minutes without a pause, each packet in exactly one clip", async () => {
    const { receiver } = attach();
    receiver.speak("alice", packet("one "));
    await vi.advanceTimersByTimeAsync(SPLIT_ANYWAY_MS - 1);
    // Still queued when the timer fires.
    receiver.speak("alice", packet("two "), packet("three "));
    vi.advanceTimersByTime(1);
    receiver.speak("alice", packet("four "), packet("five"));
    await settle();
    expect(voice.encoders).toHaveLength(2);

    vi.advanceTimersByTime(SPLIT_ANYWAY_MS);
    receiver.speak("alice", packet("six"));
    receiver.fallSilent("alice");
    await settle();

    expect(voice.encoders.map(clipAudio)).toEqual(["one two three ", "four five", "six"]);
    expect(worker.completeAudioSegment).toHaveBeenCalledTimes(3);
  });

  it("is not split during a pause, but when they speak again", async () => {
    const { receiver } = attach();
    receiver.speak("alice", packet("one"));
    await settle();
    receiver.pause("alice");
    await vi.advanceTimersByTimeAsync(SPLIT_ANYWAY_MS);
    expect(voice.encoders).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_000);
    receiver.speak("alice", packet("two"));
    await settle();

    expect(voice.encoders.map(clipAudio)).toEqual(["one", "two"]);
    expect(worker.registerAudioSegment.mock.calls[1][2].timestamp).toBe("2026-12-18T21:10:01.000Z");
  });

  it("stops at once when the session ends after a split", async () => {
    const { receiver, session } = attach();
    receiver.speak("alice", packet("one"));
    await vi.advanceTimersByTimeAsync(SPLIT_ANYWAY_MS);
    receiver.speak("alice", packet("two"));
    await settle();

    const ending = session.end();
    receiver.speak("alice", packet("too late"));
    await ending;
    await vi.advanceTimersByTimeAsync(SPLIT_ANYWAY_MS);

    expect(voice.encoders.map(clipAudio)).toEqual(["one", "two"]);
    expect(worker.completeAudioSegment).toHaveBeenCalledTimes(2);
  });
});

describe("ending a session", () => {
  it("stops listening, leaves voice and frees the guild, finishes clips, then closes the session", async () => {
    const { receiver, session, connection } = attach();
    receiver.speak("alice", packet("mid-sentence"));
    await settle();
    events.length = 0;

    await session.end();

    expect(events).toEqual([
      "stopped watching",
      "stopped supervising",
      // Speech in progress when /stop ran is kept.
      "left voice",
      "began shutdown",
      "clip input ended",
      "uploaded alice",
      "saved leftover clips",
      "finished shutdown",
      "removed saved clips",
    ]);
    expect(Buffer.concat(voice.encoders[0].input).toString()).toBe("mid-sentence");
    expect(connection.destroyCount).toBe(1);
    expect(getActiveSession(GUILD)).toBeNull();
    expect(getUnfinishedShutdown(GUILD)).toBeNull();
    expect(receiver.speaking.listenerCount("start")).toBe(0);
  });

  it("clears a clip refused after /stop only once its upload has settled", async () => {
    const { receiver, session } = attach();
    receiver.speak("alice", packet("one last thing"));
    await settle();
    const upload = deferred<string>();
    worker.completeAudioSegment.mockImplementation(async (_s, _r, clipPath: string) => {
      events.push("uploading alice");
      await upload.promise;
      // The worker deletes a refused clip's file and upload itself.
      rmSync(clipPath, { force: true });
      events.push("refused alice");
      return "refused";
    });
    events.length = 0;

    const ending = session.end();
    await settle();
    expect(events).toContain("left voice");
    expect(events).not.toContain("removed saved clips");

    upload.resolve("refused");
    await ending;

    expect(events.slice(events.indexOf("uploading alice"))).toEqual([
      "uploading alice",
      "refused alice",
      "saved leftover clips",
      "finished shutdown",
      "removed saved clips",
    ]);
    const ref = worker.registerAudioSegment.mock.calls[0][2];
    expect(existsSync(path.join(sessionDir, ref.audioFile))).toBe(false);
  });

  describe("clips a restart left unsaved", () => {
    it("are saved while it records, without touching a clip begun meanwhile", async () => {
      const saving = deferred<number>();
      clipFiles.saveUnsavedClips.mockReturnValueOnce(saving.promise);
      const { receiver, session } = attach(true);
      const [, , , { skip }] = clipFiles.saveUnsavedClips.mock.calls[0];
      expect([...skip]).toEqual([]);

      // Known to the saving before Postgres hears of it.
      worker.registerAudioSegment.mockImplementation(async (_s, _r, ref) => {
        events.push(`registered, skipped: ${skip.has(ref.segmentId)}`);
      });
      receiver.speak("alice", packet("words"));
      await settle();
      expect(events).toContain("registered, skipped: true");

      // The session doesn't close on clips still being saved.
      const ending = session.end();
      await settle();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
      saving.resolve(3);
      await settle();
      await ending;
      expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    });

    it("are listed again if the database fails, until the session ends", async () => {
      clipFiles.saveUnsavedClips.mockRejectedValue(new Error("database down"));
      const { session } = attach(true);
      await settle();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(clipFiles.saveUnsavedClips).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(clipFiles.saveUnsavedClips).toHaveBeenCalledTimes(3);
      clipFiles.saveUnsavedClips.mockResolvedValue(0);
      const ending = session.end();
      await settle();
      await ending;
      // The sweep at the end, and nothing after it.
      expect(clipFiles.saveUnsavedClips).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(clipFiles.saveUnsavedClips).toHaveBeenCalledTimes(4);
    });

    it("don't hold up a process shutdown", async () => {
      clipFiles.saveUnsavedClips.mockReturnValueOnce(new Promise<number>(() => {}));
      const { session } = attach(true);
      const suspending = session.suspend();
      await settle();
      await suspending;
      expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    });

    it("aren't looked for in a new session", async () => {
      attach();
      await settle();
      expect(clipFiles.saveUnsavedClips).not.toHaveBeenCalled();
    });
  });

  it("keeps a clip that is still finalizing out of the leftover-clip sweep", async () => {
    const skipped: string[][] = [];
    clipFiles.saveUnsavedClips.mockImplementation(async () => {
      skipped.push([...clipFiles.busyClips]);
      return 0;
    });
    const { receiver, session } = attach();
    receiver.speak("alice", packet("words"));
    receiver.speak("bob", packet("more words"));
    await settle();
    const [alice, bob] = worker.registerAudioSegment.mock.calls.map(([, , ref]) => ref);
    // Alice's encoder never exits, even when killed, so shutdown gives up on it.
    voice.encoders[0].outcome = "hang";
    voice.encoders[0].ignoresKill = true;

    const ending = session.end();
    await settle();
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    await ending;

    // Shutdown leaves her clip alone; bob's was saved before the sweep.
    expect(skipped).toEqual([[alice.segmentId]]);
    expect(worker.completeAudioSegment).toHaveBeenCalledExactlyOnceWith(
      SESSION,
      RUN,
      expect.any(String),
      expect.objectContaining({ segmentId: bob.segmentId }),
    );
  });

  it("waits for a clip's registration before closing the session", async () => {
    const registration = deferred();
    worker.registerAudioSegment.mockImplementation(() => registration.promise);
    const { receiver, session } = attach();
    receiver.speak("alice", packet("words"));
    await settle();

    const ending = session.end();
    await settle();
    expect(worker.beginSessionShutdown).not.toHaveBeenCalled();

    registration.resolve();
    await ending;
    expect(worker.beginSessionShutdown).toHaveBeenCalledOnce();
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
  });

  it("leaves clips the database never heard of on disk for the leftover-clip sweep", async () => {
    worker.registerAudioSegment.mockRejectedValue(new Error("connection refused"));
    const { receiver, session } = attach();
    receiver.speak("alice", packet("said in the outage"));
    await settle();

    vi.setSystemTime(new Date("2026-12-18T21:00:07Z"));
    await session.end();

    expect(existsSync(voice.encoders[0].outputPath)).toBe(true);
    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    // The sidecar now says when the clip ended too, and the sweep may have it.
    expect(clipFiles.writeSidecar).toHaveBeenLastCalledWith(
      voice.encoders[0].outputPath,
      RUN,
      expect.objectContaining({ userId: "alice", endedAt: "2026-12-18T21:00:07.000Z" }),
    );
    expect(clipFiles.saveUnsavedClips).toHaveBeenCalledOnce();
    expect(clipFiles.saveUnsavedClips.mock.calls[0]![3].skip.size).toBe(0);
  });

  it("leaves voice though the database never answers a clip's registration", async () => {
    worker.registerAudioSegment.mockImplementation(() => new Promise(() => {}));
    const { receiver, session, connection } = attach();
    receiver.speak("alice", packet("words"));
    await settle();

    const ending = session.end();
    await settle();
    // Nothing more is recorded meanwhile.
    receiver.speak("alice", packet(" after stop"));
    await settle();
    expect(connection.destroyCount).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    await ending;

    expect(connection.destroyCount).toBe(1);
    expect(Buffer.concat(voice.encoders[0].input).toString()).toBe("words");
    expect(existsSync(voice.encoders[0].outputPath)).toBe(true);
  });

  it("stops recording a speaker at once, though the database is slow to close the session", async () => {
    const begin = deferred();
    worker.beginSessionShutdown.mockImplementation(() => begin.promise);
    const { receiver, session } = attach();
    receiver.speak("alice", packet("before stop"));
    await settle();

    const ending = session.end();
    await settle();
    receiver.speak("alice", packet(" after stop"));
    await settle();
    begin.resolve();
    await ending;

    expect(Buffer.concat(voice.encoders[0].input).toString()).toBe("before stop");
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
  });

  it("records nobody new once shutdown has begun", async () => {
    const begin = deferred();
    worker.beginSessionShutdown.mockImplementation(() => begin.promise);
    const { receiver, session } = attach();
    // A "start" already being dispatched when shutdown begins still runs.
    const [onStart] = receiver.speaking.listeners("start") as ((userId: string) => void)[];

    const ending = session.end();
    receiver.speak("alice", packet("too late"));
    onStart("alice");
    begin.resolve();
    await ending;

    expect(worker.registerAudioSegment).not.toHaveBeenCalled();
  });

  it("aborts a clip whose encoder is stuck and saves what it wrote, long after leaving voice", async () => {
    const { receiver, session } = attach();
    receiver.speak("alice", packet("words"));
    await settle();
    voice.encoders[0].outcome = "hang";

    const ending = session.end();
    await settle();
    expect(events).toContain("left voice");
    expect(events).not.toContain("finished shutdown");
    // For a process shutdown, which must not cut it short.
    expect(getEndings()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    await ending;

    expect(voice.encoders[0].signalCode).toBe("SIGKILL");
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    expect(events).toContain("finished shutdown");
    expect(getEndings()).toEqual([]);
  });

  it("shares one shutdown between concurrent ends", async () => {
    const { session, watch } = attach();

    const [first, second] = await Promise.all([
      session.end(),
      session.end(),
      watch.options.onEmpty(),
    ]);
    await settle();

    expect(worker.beginSessionShutdown).toHaveBeenCalledOnce();
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    expect([first, second]).toEqual(["recap", "recap"]);
    expect(stopOutcome.readStopOutcome).toHaveBeenCalledOnce();
    expect(noticeNotes()).toEqual([SAVING, RECAP]);
  });

  it.each([
    STRANGERS_REASON,
    "Libby lost the connection to the voice channel for more than 6 hours",
  ])("says why, and in the notice what became of it: %s", async (reason) => {
    const { session, supervisor } = attach();
    supervisor.onLost(reason);
    await session.closed;
    await settle();
    expect(sent).toEqual([voiceLostNotice(reason)]);
    expect(noticeNotes()).toEqual([SAVING, RECAP]);
    expect(stopOutcome.outcomeTold).toHaveBeenCalledExactlyOnceWith(SESSION, "recap");
  });

  // /start reads billing between the two.
  it.each(["a stop", "losing voice"])(
    "closes a notice posted only after %s ended the recording",
    async (how) => {
      const { session, supervisor, client } = attach();
      if (how === "a stop") await session.end();
      else supervisor.onLost(REMOVED_REASON);
      await session.closed;
      await settle();
      // Those found no notice to edit.
      notice.closeRecordingNotice.mockClear();
      await postStartNotice(
        {
          commandName: "start",
          client,
          editReply: async () => {},
          followUp: async () => ({ id: "notice-1" }),
          deleteReply: async () => {},
        },
        {} as never,
        {
          guildId: GUILD,
          sessionId: SESSION,
          runId: RUN,
          channelId: "text-1",
          voiceChannelId: "voice-1",
          session,
        },
        "Libby started recording.",
      );
      await settle();
      expect(db.setRecordingNoticeMessage).toHaveBeenCalledExactlyOnceWith(
        RUN,
        "notice-1",
        undefined,
      );
      expect(noticeNotes()).toEqual([SAVING, RECAP]);
    },
  );

  it("does the same for an empty channel that nobody was checked in", async () => {
    const { session, supervisor, watch } = attach();
    supervisor.mayRecord.mockReturnValue(false);
    watch.options.onEmpty();
    await session.closed;
    await settle();
    expect(noticeNotes()).toEqual([SAVING, RECAP]);
  });

  it("says at once that recording stopped, and what became of it once the clips are in", async () => {
    stopOutcome.readStopOutcome.mockResolvedValue("failed");
    const closing = deferred<void>();
    worker.finishSessionShutdown.mockReturnValue(closing.promise);
    const { session } = attach();

    const ending = session.end();
    await session.leftVoice;
    await settle();
    expect(noticeNotes()).toEqual([SAVING]);
    expect(stopOutcome.outcomeTold).not.toHaveBeenCalled();

    closing.resolve();
    await expect(ending).resolves.toBe("failed");
    await settle();
    expect(noticeNotes()).toEqual([
      SAVING,
      "Libby couldn't transcribe this session and is looking into it.",
    ]);
    expect(stopOutcome.outcomeTold).toHaveBeenCalledExactlyOnceWith(SESSION, "failed");
  });

  it("leaves the worker's failure notice alone when its own could not be edited", async () => {
    stopOutcome.readStopOutcome.mockResolvedValue("failed");
    notice.closeRecordingNotice.mockResolvedValue(false);
    const { session } = attach();

    await session.end();
    await settle();

    expect(stopOutcome.outcomeTold).not.toHaveBeenCalled();
  });

  it("leaves voice and keeps the shutdown for /stop to retry when the database is down", async () => {
    worker.beginSessionShutdown.mockRejectedValue(new Error("database down"));
    const { session, connection } = attach();

    const ending = session.end();
    const outcome = expect(ending).rejects.toBeInstanceOf(SessionShutdownIncompleteError);
    await vi.advanceTimersByTimeAsync(15_000);
    await outcome;

    expect(worker.beginSessionShutdown).toHaveBeenCalledTimes(5);
    expect(connection.destroyCount).toBe(1);
    expect(getActiveSession(GUILD)).toBeNull();
    const retry = getUnfinishedShutdown(GUILD);
    expect(retry).not.toBeNull();
    expect(noticeNotes()).toEqual([
      SAVING,
      "Libby couldn't save the session yet and is looking into it.",
    ]);

    // /stop retries once the database is back, and the retry is forgotten.
    worker.beginSessionShutdown.mockResolvedValue(undefined);
    await retry!();
    await settle();
    expect(noticeNotes().at(-1)).toBe(RECAP);
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    expect(connection.destroyCount).toBe(1);
    expect(getUnfinishedShutdown(GUILD)).toBeNull();
  });

  it("keeps the shutdown to retry while a clip can't be registered, and then closes the session", async () => {
    clipFiles.saveUnsavedClips.mockRejectedValue(new Error("connection refused"));
    const { session } = attach();
    const ending = session.end().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await ending).toBeInstanceOf(SessionShutdownIncompleteError);
    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    expect(noticeNotes().at(-1)).toBe(
      "Libby couldn't save the session yet and is looking into it.",
    );

    clipFiles.saveUnsavedClips.mockResolvedValue(1);
    await getUnfinishedShutdown(GUILD)!();

    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    expect(getUnfinishedShutdown(GUILD)).toBeNull();
  });

  it("does not destroy a connection that is already gone", async () => {
    const { connection, supervisor } = attach();
    connection.destroy();

    supervisor.onLost("destroyed");
    await settle();

    expect(connection.destroyCount).toBe(1);
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    expect(getActiveSession(GUILD)).toBeNull();
  });

  it("ends the session and tells the channel when the voice connection is lost", async () => {
    const { supervisor, channel } = attach();

    supervisor.onLost("kicked");
    await settle();

    expect(channel.send).toHaveBeenCalledOnce();
    expect(sent).toEqual([voiceLostNotice("kicked")]);
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
  });

  it("tells the supervisor whether the gateway is up and which channel to rejoin", () => {
    const { supervisor, guild } = attach();
    expect(supervisor.gatewayUp()).toBe(true);
    expect(supervisor.rejoinable()).toEqual({ channelId: "voice-1" });

    guild.shard.status = Status.Connecting;
    expect(supervisor.gatewayUp()).toBe(false);
    guild.shard.status = Status.Ready;
    guild.available = false;
    expect(supervisor.gatewayUp()).toBe(false);

    guild.channels.cache.clear();
    expect(supervisor.rejoinable()).toEqual({ lost: REMOVED_REASON });
  });

  it("records nobody until the supervisor allows it", async () => {
    const { supervisor, receiver } = attach();
    supervisor.mayRecord.mockReturnValue(false);
    receiver.speak("alice", packet("hello"));
    await settle();
    expect(worker.registerAudioSegment).not.toHaveBeenCalled();
    expect(voice.encoders).toHaveLength(0);

    supervisor.mayRecord.mockReturnValue(true);
    receiver.pause("alice");
    receiver.speak("alice", packet("hello again"));
    await settle();
    expect(worker.registerAudioSegment).toHaveBeenCalledOnce();
  });

  it("knows everyone present during the session, but not who came while it was away", () => {
    const { supervisor, guild, client, connection } = attach();
    const present = guild.channels.cache.get("voice-1")!.members;
    const arrive = (id: string) => {
      present.set(id, { user: { bot: false }, voice: {} });
      client.emit(Events.VoiceStateUpdate, {} as never, { guild, id } as never);
    };
    arrive("bob"); // never says a word
    connection.state = { status: VoiceConnectionStatus.Disconnected };
    supervisor.mayRecord.mockClear();
    arrive("mallory");
    // Asked at once, in case mallory is the first to arrive.
    expect(supervisor.mayRecord).toHaveBeenCalled();

    present.delete("alice");
    expect(supervisor.company()).toBe("known");
    present.delete("bob");
    expect(supervisor.company()).toBe("strangers");
    present.clear();
    expect(supervisor.company()).toBe("empty");
  });

  it("asks Postgres whether the session is open, and ends its side when it was closed", async () => {
    db.isRecordingOpen.mockResolvedValue(false);
    const { supervisor } = attach();
    expect(await supervisor.stillOpen()).toBe(false);
    expect(db.isRecordingOpen).toHaveBeenCalledWith(SESSION, RUN);

    supervisor.onClosed();
    await settle();
    expect(getActiveSession(GUILD)).toBeNull();
    expect(sent).toEqual([]);
  });

  it("posts the empty-channel notices to the session's channel", async () => {
    const { watch } = attach();

    watch.options.onGraceStart!(120_000);
    watch.options.onGraceCancel!();
    await settle();

    expect(sent).toEqual([
      "Everyone left the voice channel, so Libby will stop recording **The Sunken Library** in 2 minutes unless someone from the session comes back.",
      "Someone from **The Sunken Library** is back, so Libby is still recording it.",
    ]);
  });

  it("says nothing of an empty channel that a restart found, until someone has been there", async () => {
    voice.emptyAtFirst = true;
    const { watch } = attach(true);
    // The gateway was away when the time ran out, and it starts again.
    watch.options.onGraceStart!(120_000);
    await settle();
    expect(sent).toEqual([]);
    watch.options.onGraceCancel!();
    watch.options.onGraceStart!(120_000);
    await settle();
    expect(sent.at(-1)).toMatch("Everyone left the voice channel");
  });

  it("says nothing of it either once someone she may not record has come and gone", async () => {
    voice.emptyAtFirst = true;
    const { watch, supervisor } = attach(true);
    watch.options.onGraceStart!(120_000);
    supervisor.mayRecord.mockReturnValue(false);
    watch.options.onGraceCancel!();
    watch.options.onGraceStart!(120_000);
    await settle();
    expect(sent).toEqual([]);
    // Someone from the session, whose coming is announced by itself.
    supervisor.onResumed(true);
    watch.options.onGraceStart!(120_000);
    await settle();
    expect(sent).toEqual([expect.stringMatching("^Everyone left the voice channel")]);
  });

  describe("that ends while the channel is empty", () => {
    const ended = () => worker.finishSessionShutdown.mock.calls.at(-1)![2] as Date;

    it.each(["the time runs out", "/stop"])("ended when everyone left: %s", async (how) => {
      const { watch, session } = attach();
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      const leftAt = Date.now();
      watch.emptySince = leftAt;
      watch.options.onGraceStart!(15 * MINUTE);
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(session.lastedMs()).toBe(5 * MINUTE);
      if (how === "/stop") await session.end();
      else watch.options.onEmpty();
      await settle();
      expect(ended()).toEqual(new Date(leftAt));
      expect(notice.closeRecordingNotice).toHaveBeenCalledWith(expect.anything(), RUN, SAVING, {
        durationMs: 5 * MINUTE,
      });
    });

    it("ended where the last clip ends of someone Discord didn't tell of", async () => {
      const { receiver, watch, session } = attach();
      watch.emptySince = Date.now();
      await vi.advanceTimersByTimeAsync(MINUTE);
      receiver.speak("alice", packet("hello"));
      await vi.advanceTimersByTimeAsync(20_000);
      // For as long as they talk, it isn't over.
      expect(session.lastedMs()).toBe(MINUTE + 20_000);
      const quietAt = Date.now();
      receiver.fallSilent("alice");
      await settle();
      await vi.advanceTimersByTimeAsync(MINUTE);
      await session.end();
      // The stream only ends after 2 seconds of silence, which this one didn't wait.
      expect(ended()).toEqual(new Date(quietAt - 2_000 + 1));
    });

    it("counts again once someone is back", async () => {
      const { watch, session } = attach();
      watch.emptySince = Date.now();
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      watch.emptySince = null;
      expect(session.lastedMs()).toBe(10 * MINUTE);
    });
  });

  it("ended when everyone left when it doesn't wait for anyone", async () => {
    const { watch } = attach();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    const leftAt = Date.now();
    // As the watch does when the wait is set to 0.
    watch.emptySince = leftAt;
    watch.options.onEmpty();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(worker.finishSessionShutdown.mock.calls.at(-1)![2]).toEqual(new Date(leftAt));
    expect(sent).toEqual([]);
  });

  it("saves the channel it is moved to at once", async () => {
    const { watch } = attach();
    await settle();
    db.recordRecordingHeartbeat.mockClear();
    watch.options.onMoved!("voice-2");
    expect(db.saveRecordingChannel).toHaveBeenCalledExactlyOnceWith(SESSION, RUN, "voice-2");
    // No sign of life: after a restart she may not be back in voice yet.
    expect(db.recordRecordingHeartbeat).not.toHaveBeenCalled();
  });

  it("does not say it is still recording when someone returns while it is away", async () => {
    const { watch, connection, supervisor } = attach();
    connection.state = { status: VoiceConnectionStatus.Disconnected };
    watch.options.onGraceCancel!();
    connection.state = { status: VoiceConnectionStatus.Ready };
    supervisor.mayRecord.mockReturnValue(false);
    watch.options.onGraceCancel!();
    await settle();
    expect(sent).toEqual([]);
  });

  it("posts the end of the recording again until Discord takes it", async () => {
    const { supervisor, channel } = attach();
    channel.send.mockRejectedValueOnce(new Error("network down"));

    supervisor.onLost("kicked");
    await settle();
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(sent).toEqual([voiceLostNotice("kicked")]);
  });

  it("posts in the channel it is told to use instead", async () => {
    const { watch, client } = attach();
    await settle();
    getActiveSession(GUILD)!.postTo("voice-1");
    watch.options.onGraceStart!(120_000);
    await settle();
    expect(client.channels.fetch).toHaveBeenLastCalledWith("voice-1");
    expect(sent).toHaveLength(1);
  });

  it("posts nothing when the session has no notification channel", async () => {
    db.getProcessingRun.mockResolvedValue({ notificationChannelId: null });
    const { watch, channel } = attach();

    watch.options.onGraceStart!(120_000);
    await settle();

    expect(channel.send).not.toHaveBeenCalled();
  });

  it("ends the session when the channel stays empty", async () => {
    const { watch, session } = attach();

    vi.setSystemTime(Date.now() + 60 * 60_000);
    watch.options.onEmpty();
    await settle();

    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    expect(getActiveSession(GUILD)).toBeNull();
    // The notice says it stopped.
    for (const note of [SAVING, RECAP]) {
      expect(notice.closeRecordingNotice).toHaveBeenCalledWith(
        expect.anything(),
        RUN,
        note,
        expect.objectContaining({ durationMs: 60 * 60_000 }),
      );
    }
    expect(notice.closeRecordingNotice).toHaveBeenCalledTimes(2);
    expect(session.lastedMs()).toBe(60 * 60_000);
  });
});

describe("a clip that the disk couldn't give when it ended", () => {
  let answer: () => void;
  const hang = async () => {
    vi.stubEnv("RECORDINGS_DIR", path.dirname(sessionDir));
    const disk = deferred();
    answer = disk.resolve;
    await lookAtDisks(() => disk.promise);
  };
  afterEach(() => {
    answer();
    vi.unstubAllEnvs();
  });
  const savedLater = () =>
    clipFiles.saveUnsavedClips.mock.calls.flatMap(([, , , { only }]) => (only ? [[...only]] : []));
  const ids = () => worker.registerAudioSegment.mock.calls.map(([, , ref]) => ref.segmentId);

  it("is saved, and no other, once the disk answers after the upload couldn't read it", async () => {
    worker.completeAudioSegment.mockImplementation(async () => {
      await hang();
      throw new SilentDiskError(sessionDir);
    });
    const { receiver } = attach();
    receiver.speak("alice", packet("hello"));
    receiver.speak("bob", packet("still talking"));
    await settle();
    receiver.fallSilent("alice");
    await vi.waitFor(() => expect(isSilent(sessionDir)).toBe(true), 5_000);
    await settle();
    expect(savedLater()).toEqual([]);

    answer();
    await settle();
    expect(savedLater()).toEqual([[ids()[0]]]);
  });

  it("is waited for when the session ends while it is being saved", async () => {
    const { receiver, session } = attach();
    receiver.speak("alice", packet("hello"));
    await settle();
    await hang();
    clipFiles.checkClipAudio.mockReturnValue("unreadable");
    receiver.fallSilent("alice");
    await settle();
    const saving = deferred();
    clipFiles.checkClipAudio.mockReturnValue("usable");
    clipFiles.saveUnsavedClips.mockImplementationOnce(() => saving.promise);
    answer();
    await settle();
    expect(savedLater()).toHaveLength(1);
    const ending = session.end();
    await settle();
    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    saving.resolve();
    await ending;
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
  });

  it("isn't saved when it was a stranger's", async () => {
    const { client, receiver, supervisor, session } = attach();
    client.emit(Events.ShardReconnecting, 0);
    receiver.speak("mallory", packet("who?"));
    await settle();
    await hang();
    clipFiles.checkClipAudio.mockReturnValue("unreadable");
    receiver.fallSilent("mallory");
    await settle();
    supervisor.onLost(STRANGERS_REASON);
    clipFiles.checkClipAudio.mockReturnValue("usable");
    answer();
    await session.end();
    await settle();
    expect(savedLater()).toEqual([]);
    for (const [, , , { skip }] of clipFiles.saveUnsavedClips.mock.calls) {
      expect([...skip]).toContain(ids()[0]);
    }
    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
  });
});

describe("clips of strangers, recorded while nobody saw them come", () => {
  const refs = () =>
    worker.registerAudioSegment.mock.calls.map(
      ([, , ref]) => ref as { segmentId: string; audioFile: string },
    );
  const uploaded = () => worker.completeAudioSegment.mock.calls.map(([, , , ref]) => ref.segmentId);

  it("go whether they are saved, uploading or still being recorded; others stay", async () => {
    const upload = deferred();
    const { client, receiver, supervisor, session } = attach();
    receiver.speak("alice", packet("hello"));
    await settle();
    receiver.fallSilent("alice");
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    client.emit(Events.ShardReconnecting, 0);
    for (const stranger of ["saved", "uploading", "talking"]) {
      receiver.speak(stranger, packet("who?"));
    }
    await settle();
    const [alice, saved, uploading, talking] = refs();
    worker.completeAudioSegment.mockImplementation(async (_s, _r, _p, ref) => {
      if (ref.segmentId === uploading!.segmentId) await upload.promise;
    });
    for (const speaker of ["saved", "uploading"]) receiver.fallSilent(speaker);
    await settle();
    expect(uploaded().slice(1)).toEqual([saved!.segmentId, uploading!.segmentId]);
    const files = [uploading!, talking!].map((ref) => path.join(sessionDir, ref.audioFile));
    for (const file of files) writeFileSync(file, "audio");

    supervisor.onLost(STRANGERS_REASON);
    const ending = session.end();
    await settle();
    for (const file of files) expect(existsSync(file)).toBe(false);
    upload.resolve();
    await settle();
    await ending;

    expect(worker.removeAudioSegments).toHaveBeenLastCalledWith(
      SESSION,
      [saved, uploading, talking].map((ref) => ref!.segmentId),
      expect.any(String),
    );
    expect(uploaded()).toContain(alice!.segmentId);
    expect(uploaded()).not.toContain(talking!.segmentId);
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
  });

  it("are gone from the database before the transcript is made", async () => {
    worker.removeAudioSegments
      .mockRejectedValueOnce(new Error("database down"))
      .mockRejectedValueOnce(new Error("database down"));
    const { client, receiver, supervisor, session } = attach();
    client.emit(Events.ShardReconnecting, 0);
    receiver.speak("mallory", packet("who?"));
    await settle();
    supervisor.onLost(STRANGERS_REASON);
    const ending = session.end();
    await settle();
    expect(worker.removeAudioSegments).toHaveBeenCalledTimes(2);
    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await ending;
    expect(worker.removeAudioSegments).toHaveBeenCalledTimes(3);
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
  });

  describe("when everyone has left by the time the bot can see", () => {
    async function gap(speakers: string[], people?: { people: string[]; peopleComplete: boolean }) {
      const attached = attach(!!people, people);
      // The people check of a restart has passed.
      if (people) attached.supervisor.onResumed(true);
      attached.client.emit(Events.ShardReconnecting, 0);
      for (const speaker of speakers) attached.receiver.speak(speaker, packet("hi"));
      await settle();
      for (const speaker of speakers) attached.receiver.fallSilent(speaker);
      await settle();
      attached.client.emit(Events.GuildAvailable, {
        ...attached.guild,
        client: attached.client,
      } as never);
      return attached;
    }
    const removedClips = () => worker.removeAudioSegments.mock.calls.flatMap(([, ids]) => ids);

    it("go if only strangers were heard", async () => {
      const { watch, supervisor } = await gap(["mallory"]);
      supervisor.mayRecord.mockReturnValue(false);
      watch.options.onEmpty();
      await settle();
      expect(new Set(removedClips())).toEqual(new Set([refs()[0]!.segmentId]));
      expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    });

    it.each([true, false])(
      "are noted for the next process only if everyone is known: %s",
      async (peopleComplete) => {
        await gap(["mallory"], { people: ["alice"], peopleComplete });
        const { strangers, removable } = readStrangerNote(sessionDir);
        expect([...strangers.values()]).toEqual(["mallory"]);
        expect(removable).toEqual(peopleComplete ? [refs()[0]!.segmentId] : []);
      },
    );

    it("stay if nobody had to be checked", async () => {
      const { watch } = await gap(["mallory"]);
      watch.options.onEmpty();
      await settle();
      expect(removedClips()).toEqual([]);
      expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    });

    it("stay if someone from the session was heard too", async () => {
      const { watch, supervisor } = await gap(["alice", "guest"]);
      supervisor.mayRecord.mockReturnValue(false);
      watch.options.onEmpty();
      await settle();
      expect(removedClips()).toEqual([]);
      expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    });

    it("stay if someone who spoke before a restart was heard too", async () => {
      const { watch, supervisor } = await gap(["bob", "guest"], {
        people: ["alice", "bob"],
        peopleComplete: true,
      });
      supervisor.mayRecord.mockReturnValue(false);
      watch.options.onEmpty();
      await settle();
      expect(removedClips()).toEqual([]);
    });

    it("stay if it isn't certain who spoke before a restart", async () => {
      const { watch, supervisor } = await gap(["mallory"], {
        people: ["alice"],
        peopleComplete: false,
      });
      supervisor.mayRecord.mockReturnValue(false);
      watch.options.onEmpty();
      await settle();
      expect(removedClips()).toEqual([]);
      expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    });

    it("go though the disk couldn't say at first who spoke before a restart", async () => {
      const answer = { userIds: new Set<string>(), lastClipAt: null };
      clipFiles.listSidecarSpeakers
        .mockResolvedValueOnce({ ...answer, complete: false })
        .mockResolvedValue({ ...answer, complete: true });
      const { watch, supervisor } = await gap(["mallory"], {
        people: ["alice"],
        peopleComplete: false,
      });
      const own = refs()[0]!.segmentId;
      // Asked again while she records, but not about her own clips.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(clipFiles.listSidecarSpeakers).toHaveBeenCalledTimes(2);
      expect(clipFiles.listSidecarSpeakers).toHaveBeenLastCalledWith(
        sessionDir,
        new Set([own]),
        new Map([[own, "mallory"]]),
      );
      expect(db.getSessionPeople).toHaveBeenLastCalledWith(
        SESSION,
        new Set([own]),
        new Map([[own, "mallory"]]),
      );
      supervisor.mayRecord.mockReturnValue(false);
      watch.options.onEmpty();
      await settle();
      expect(new Set(removedClips())).toEqual(new Set([own]));

      await vi.advanceTimersByTimeAsync(120_000);
      expect(clipFiles.listSidecarSpeakers).toHaveBeenCalledTimes(2);
    });

    it("go though they began while it was asked who spoke before a restart", async () => {
      const answer = { userIds: new Set<string>(), lastClipAt: null };
      clipFiles.listSidecarSpeakers
        .mockResolvedValueOnce({ ...answer, complete: false })
        .mockResolvedValue({ ...answer, complete: true });
      const { receiver } = await gap(["mallory"], { people: ["alice"], peopleComplete: false });
      const asked = deferred<{ userIds: string[]; lastClipAt: null }>();
      db.getSessionPeople.mockReturnValueOnce(asked.promise as never);
      await vi.advanceTimersByTimeAsync(60_000);
      receiver.speak("trent", packet("who?"));
      await settle();
      const [, own] = db.getSessionPeople.mock.lastCall!;
      // The database's answer is compared with these when it is there.
      expect(own).toEqual(new Set(refs().map(({ segmentId }) => segmentId)));
      expect(refs()).toHaveLength(2);
      asked.resolve({ userIds: [], lastClipAt: null });
      await settle();
    });

    it("stay if someone from the session came back in time", async () => {
      const { watch, supervisor } = await gap(["guest"]);
      supervisor.onResumed(true);
      watch.options.onEmpty();
      await settle();
      expect(removedClips()).toEqual([]);
      expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    });
  });

  it("go with their sidecars when the database never heard of them, and don't come back", async () => {
    worker.registerAudioSegment.mockRejectedValue(new Error("database down"));
    clipFiles.writeSidecar.mockImplementation((clip: string) =>
      writeFileSync(clipFiles.sidecarPath(clip), "{}"),
    );
    const { client, receiver, supervisor, session } = attach();
    client.emit(Events.ShardReconnecting, 0);
    for (const id of ["done", "talking"]) receiver.speak(id, packet("who?"));
    await settle();
    receiver.fallSilent("done");
    await settle();

    supervisor.onLost(STRANGERS_REASON);
    const ending = session.end();
    await vi.advanceTimersByTimeAsync(10_000);
    await ending;

    expect(readdirSync(path.join(sessionDir, "clips"))).toEqual([]);
    const { skip } = clipFiles.saveUnsavedClips.mock.calls[0]![3];
    for (const ref of refs()) expect(skip.has(ref.segmentId)).toBe(true);
    // Also after closing, when a registration given up on may have arrived.
    expect(worker.removeAudioSegments.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      worker.beginSessionShutdown.mock.invocationCallOrder[0]!,
    );
  });

  describe("noted on disk while they are being removed", () => {
    async function endAmongStrangers() {
      const { client, receiver, supervisor, session } = attach();
      client.emit(Events.ShardReconnecting, 0);
      receiver.speak("mallory", packet("who?"));
      await settle();
      let noted: ReturnType<typeof readRemovedClips> = null;
      clipFiles.removeClip.mockImplementationOnce(async () => {
        noted = readRemovedClips(sessionDir);
        return true;
      });
      supervisor.onLost(STRANGERS_REASON);
      const ending = session.end();
      await settle();
      return { ending, noted: () => noted };
    }

    it("from before the first is deleted until all are gone", async () => {
      const removal = deferred();
      worker.removeAudioSegments.mockResolvedValueOnce(undefined);
      worker.removeAudioSegments.mockImplementationOnce(() => removal.promise);
      const { ending, noted } = await endAmongStrangers();
      const ids = refs().map((ref) => ref.segmentId);
      expect(noted()).toEqual(ids);
      // Gone from Postgres once, but a late registration may still arrive.
      expect(readRemovedClips(sessionDir)).toEqual(ids);
      removal.resolve();
      await settle();
      await ending;
      expect(readRemovedClips(sessionDir)).toBeNull();
    });

    it("and after that if the disk won't delete one", async () => {
      clipFiles.removeStrangersClips.mockResolvedValue(false);
      const { ending } = await endAmongStrangers();
      await ending;
      expect(readRemovedClips(sessionDir)).toHaveLength(1);
    });
  });

  it("go when their clip was split or replaced one that failed", async () => {
    const { client, receiver, supervisor, session } = attach();
    client.emit(Events.ShardReconnecting, 0);
    receiver.speak("mallory", packet("a"));
    await settle();
    voice.encoders[0]!.crash();
    await settle();
    receiver.speak("mallory", packet("b"));
    await settle();
    await vi.advanceTimersByTimeAsync(SPLIT_ANYWAY_MS);
    receiver.speak("mallory", packet("c"));
    await settle();
    expect(refs()).toHaveLength(3);

    supervisor.onLost(STRANGERS_REASON);
    const ending = session.end();
    await settle();
    await ending;
    expect(worker.removeAudioSegments.mock.calls.at(-1)![1]).toEqual(
      refs().map((ref) => ref.segmentId),
    );
  });

  it("stay when the session ends for another reason", async () => {
    const { client, receiver, supervisor, session } = attach();
    client.emit(Events.ShardReconnecting, 0);
    receiver.speak("guest", packet("hello"));
    await settle();
    supervisor.onLost(REMOVED_REASON);
    await settle();
    await session.end();
    expect(worker.removeAudioSegments).not.toHaveBeenCalled();
    expect(uploaded()).toHaveLength(1);
  });
});

describe("someone already talking when the check passes", () => {
  it("is recorded at once, in one clip", async () => {
    const { receiver, supervisor } = attach();
    supervisor.mayRecord.mockReturnValue(false);
    receiver.speak("alice", packet("lost"));
    receiver.speak("music-bot", packet("song"));
    expect(receiver.history).toHaveLength(0);

    supervisor.mayRecord.mockReturnValue(true);
    supervisor.onResumed(true);
    await vi.advanceTimersByTimeAsync(300);
    // Dated by their next words, not by when the check passed.
    expect(voice.encoders).toHaveLength(0);
    receiver.speak("alice", packet("kept"));
    await settle();
    expect(receiver.history).toHaveLength(1);
    expect(voice.encoders.map(clipAudio)).toEqual(["kept"]);
    expect(worker.registerAudioSegment).toHaveBeenCalledExactlyOnceWith(
      SESSION,
      RUN,
      expect.objectContaining({ userId: "alice", timestamp: "2026-12-18T21:00:00.300Z" }),
    );
  });

  it("gets no clip if they had just finished", async () => {
    const { receiver, supervisor } = attach();
    supervisor.mayRecord.mockReturnValue(false);
    receiver.speak("alice", packet("lost"));
    supervisor.mayRecord.mockReturnValue(true);
    supervisor.onResumed(true);
    receiver.pause("alice");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(voice.encoders).toHaveLength(0);

    receiver.speak("alice", packet("hello"));
    await settle();
    expect(voice.encoders.map(clipAudio)).toEqual(["hello"]);
  });

  it("is recorded once when it is their voice that settles the check", async () => {
    const { receiver, supervisor } = attach();
    supervisor.mayRecord.mockImplementationOnce(() => {
      supervisor.onResumed(true);
      return true;
    });
    receiver.speak("alice", packet("hello"));
    await settle();
    expect(worker.registerAudioSegment).toHaveBeenCalledOnce();
  });
});

describe("a database that stays down after the stop", () => {
  it("closes the session once it is back, without a restart or another word recorded", async () => {
    worker.beginSessionShutdown.mockRejectedValue(new Error("database down"));
    const { receiver, session, connection } = attach();
    receiver.speak("alice", packet("goodnight"));
    await settle();
    const ending = expect(session.end()).rejects.toBeInstanceOf(SessionShutdownIncompleteError);
    await vi.advanceTimersByTimeAsync(15_000);
    await ending;

    // Still down at the next pass.
    await runUntilSettled(retryUnsavedClips(path.join(sessionDir, "none")));
    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    expect(getUnfinishedShutdown(GUILD)).not.toBeNull();

    worker.beginSessionShutdown.mockResolvedValue(undefined);
    receiver.speak("alice", packet("still here"));
    await runUntilSettled(retryUnsavedClips(path.join(sessionDir, "none")));

    expect(worker.finishSessionShutdown).toHaveBeenCalledExactlyOnceWith(
      SESSION,
      RUN,
      expect.any(Date),
    );
    expect(getUnfinishedShutdown(GUILD)).toBeNull();
    expect(getActiveSession(GUILD)).toBeNull();
    expect(voice.connections).toHaveLength(1);
    expect(connection.destroyCount).toBe(1);
    expect(worker.registerAudioSegment).toHaveBeenCalledOnce();
  });
});

describe("while the check of who is there has not passed", () => {
  it("records nothing more in a clip that was open, and saves what came before", async () => {
    const { receiver, supervisor } = attach();
    receiver.speak("alice", packet("before"));
    await settle();
    supervisor.mayRecord.mockReturnValue(false);
    supervisor.onUnconfirmed();
    // No pause between these.
    receiver.speak("alice", packet("secret"));
    await settle();
    receiver.speak("alice", packet("secret"));
    await settle();
    expect(voice.encoders.map(clipAudio)).toEqual(["before"]);
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
    expect(receiver.subscriptions.size).toBe(0);

    supervisor.mayRecord.mockReturnValue(true);
    supervisor.onResumed(true);
    receiver.speak("alice", packet("after"));
    await settle();
    expect(voice.encoders.map(clipAudio)).toEqual(["before", "after"]);
  });

  it("goes on in a new clip when it passes at once", async () => {
    const { receiver, supervisor } = attach();
    receiver.speak("alice", packet("before"));
    await settle();
    supervisor.onUnconfirmed();
    supervisor.onResumed(true);
    await settle();
    receiver.speak("alice", packet("after"));
    await settle();
    expect(voice.encoders.map(clipAudio)).toEqual(["before", "after"]);
  });

  it("splits no clip, at a pause or by its timer, until it does", async () => {
    const { receiver, supervisor } = attach();
    receiver.speak("alice", packet("a"));
    await settle();
    supervisor.mayRecord.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(SPLIT_AT_PAUSE_MS);
    receiver.pause("alice");
    receiver.speak("alice", packet("b"));
    await vi.advanceTimersByTimeAsync(SPLIT_ANYWAY_MS);
    expect(voice.spawns).toBe(1);

    supervisor.mayRecord.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(SPLIT_RETRY_MS);
    expect(voice.spawns).toBe(2);
  });

  it.each(["at once", "after a wait", "at their next packet"])(
    "starts no clip after a failed one %s",
    async (when) => {
      const { receiver, supervisor } = attach();
      receiver.speak("alice", packet("a"));
      await settle();
      if (when === "after a wait") {
        voice.encoders[0]!.crash();
        await settle();
        receiver.speak("alice", packet("a"));
        await settle();
      }
      const spawned = voice.spawns;
      if (when === "at once") supervisor.mayRecord.mockReturnValue(false);
      voice.encoders.at(-1)!.crash();
      await settle();
      supervisor.mayRecord.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(10_000);
      receiver.speak("alice", packet("secret"));
      await settle();
      expect(voice.spawns).toBe(spawned);
      // Nor is anyone listened to.
      expect(receiver.subscriptions.size).toBe(0);

      supervisor.mayRecord.mockReturnValue(true);
      supervisor.onResumed(true);
      receiver.speak("alice", packet("back"));
      await settle();
      expect(voice.spawns).toBe(spawned + 1);
      expect(clipAudio(voice.encoders.at(-1)!)).toBe("back");
    },
  );

  it.each(["before", "after"])(
    "ends an open clip for good when a bad packet comes just %s it",
    async (when) => {
      const { receiver, supervisor } = attach();
      receiver.speak("alice", packet("said"));
      await settle();
      if (when === "before") receiver.fail("alice");
      supervisor.mayRecord.mockReturnValue(false);
      supervisor.onUnconfirmed();
      if (when === "after") receiver.fail("alice");
      await settle();
      expect(receiver.subscriptions.size).toBe(0);
      receiver.speak("alice", packet("a stranger"));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(voice.encoders.map(clipAudio)).toEqual(["said"]);
      expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
    },
  );

  it("doesn't listen again after a bad packet, though the clip wasn't told yet", async () => {
    const { receiver, supervisor } = attach();
    receiver.speak("alice", packet("said"));
    await settle();
    supervisor.mayRecord.mockReturnValue(false);
    receiver.fail("alice");
    await settle();
    expect(receiver.subscriptions.size).toBe(0);
    expect(voice.encoders.map(clipAudio)).toEqual(["said"]);
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
  });
});

describe("a session that can't be closed for an error of its own", () => {
  // The passes of unsaved-clips.ts, five minutes apart.
  async function passes(count: number) {
    for (let pass = 0; pass < count; pass++) {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await runUntilSettled(retryUnsavedClips(path.join(sessionDir, "none")));
    }
  }

  async function failToEnd(error: Error) {
    worker.finishSessionShutdown.mockRejectedValue(error);
    const { session } = attach();
    await expect(runUntilSettled(session.end())).rejects.toThrow("could not be closed");
    return session;
  }

  it("is marked failed with what the database said", async () => {
    await failToEnd(
      new Error("Failed query: …\nparams: a secret", {
        cause: Object.assign(new Error("no such run"), { code: "23503", severity: "ERROR" }),
      }),
    );
    await passes(3);
    expect(db.failProcessingRun).toHaveBeenCalledExactlyOnceWith(
      RUN,
      "Session could not be closed: Database error: no such run (23503)",
    );
    const gaveUp = vi
      .mocked(console.error)
      .mock.calls.find(([line]) => String(line).includes("gave up on closing"))!;
    expect(gaveUp[1]).toMatch(/^Database error: no such run \(23503\)\n.*\n +at /s);
    expect(gaveUp.join()).not.toContain("a secret");
  });

  it("is marked failed after three passes, so /start works again", async () => {
    const session = await failToEnd(new Error("corrupt session"));
    await passes(2);
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    expect(getUnfinishedShutdown(GUILD)).not.toBeNull();

    await passes(1);

    expect(db.failProcessingRun).toHaveBeenCalledExactlyOnceWith(
      RUN,
      "Session could not be closed: corrupt session",
    );
    expect(getUnfinishedShutdown(GUILD)).toBeNull();
    // What /stop's own message follows.
    await expect(session.closed).resolves.toBe("failed");
    await expect(session.settled).resolves.toBeNull();
    await vi.waitFor(() =>
      expect(noticeNotes().at(-1)).toBe(
        "Libby couldn't transcribe this session and is looking into it.",
      ),
    );
  });

  it("isn't for pressing /stop three times in a row", async () => {
    await failToEnd(new Error("corrupt session"));
    for (let i = 0; i < 3; i++) {
      await expect(runUntilSettled(getUnfinishedShutdown(GUILD)!(true))).rejects.toThrow();
    }
    expect(db.failProcessingRun).not.toHaveBeenCalled();
  });

  it("never is while the database can't be reached", async () => {
    await failToEnd(new Error("database down"));
    await passes(5);
    expect(db.failProcessingRun).not.toHaveBeenCalled();
    expect(getUnfinishedShutdown(GUILD)).not.toBeNull();
  });

  it("stays to be closed when it can't be marked failed either", async () => {
    await failToEnd(new Error("corrupt session"));
    db.failProcessingRun.mockRejectedValueOnce(new Error("database down"));
    await passes(3);
    expect(getUnfinishedShutdown(GUILD)).not.toBeNull();
    await passes(1);
    expect(getUnfinishedShutdown(GUILD)).toBeNull();
  });
});

const never = () => new Promise<never>(() => {});

describe("a stop holds while the database is down", () => {
  const waysToStop = {
    "/stop or the button": ({ session }: ReturnType<typeof attach>) => session.end(),
    "an empty channel": ({ watch }: ReturnType<typeof attach>) => watch.options.onEmpty(),
    "a removal from voice": ({ supervisor }: ReturnType<typeof attach>) =>
      supervisor.onLost(REMOVED_REASON),
    "only strangers left, though nobody spoke": ({ supervisor }: ReturnType<typeof attach>) =>
      supervisor.onLost(STRANGERS_REASON),
    "people of whom she can't tell who they are": ({ supervisor }: ReturnType<typeof attach>) =>
      supervisor.onLost(NOT_RESUMED_REASON),
  };
  const stoppedAt = new Date("2026-12-18T21:00:00Z");

  it.each(Object.entries(waysToStop))(
    "leaves voice at once and notes it on disk before anyone is told: %s",
    async (_way, stop) => {
      const attached = attach();
      worker.beginSessionShutdown.mockImplementation(() => new Promise<never>(() => {}));
      const notedWhenTold: boolean[] = [];
      notice.closeRecordingNotice.mockImplementation(async () => {
        notedWhenTold.push(readStopMark(sessionDir) !== null);
        return true;
      });
      db.getProcessingRun.mockImplementation(async () => {
        notedWhenTold.push(readStopMark(sessionDir) !== null);
        return null;
      });

      void Promise.resolve(stop(attached)).catch(() => undefined);
      expect(readStopMark(sessionDir)).toEqual({ stoppedAt, unexplained: false });
      await settle();
      expect(attached.connection.destroyCount).toBe(1);
      expect(getActiveSession(GUILD)).toBeNull();
      expect(notedWhenTold.length).toBeGreaterThan(0);
      expect(notedWhenTold).not.toContain(false);
    },
  );

  it("keeps the note until the session is closed, which gets the time of the stop", async () => {
    const down = new Error("connect ECONNREFUSED: down");
    for (const step of ["beginSessionShutdown", "finishSessionShutdown"] as const) {
      worker[step].mockRejectedValue(down);
    }
    const { session } = attach();
    await expect(runUntilSettled(session.end())).rejects.toThrow("could not be closed");
    worker.beginSessionShutdown.mockResolvedValue(undefined);
    await expect(runUntilSettled(getUnfinishedShutdown(GUILD)!())).rejects.toThrow("closed");
    expect(readStopMark(sessionDir)).toEqual({ stoppedAt, unexplained: false });

    worker.finishSessionShutdown.mockResolvedValue(undefined);
    await runUntilSettled(getUnfinishedShutdown(GUILD)!());
    expect(worker.finishSessionShutdown).toHaveBeenLastCalledWith(SESSION, RUN, stoppedAt);
    expect(readStopMark(sessionDir)).toBeNull();
    // Nor does another call leave a new one.
    await session.end();
    expect(readStopMark(sessionDir)).toBeNull();
  });

  it("is noted on a later try when the disk refused it at first", async () => {
    worker.beginSessionShutdown.mockRejectedValue(new Error("connect ECONNREFUSED: down"));
    // Neither written nor read.
    mkdirSync(path.join(sessionDir, "stopped.json"));
    const { session, connection } = attach();
    await expect(runUntilSettled(session.end())).rejects.toThrow("could not be closed");
    expect(connection.destroyCount).toBe(1);

    rmSync(path.join(sessionDir, "stopped.json"), { recursive: true });
    await expect(runUntilSettled(getUnfinishedShutdown(GUILD)!())).rejects.toThrow("closed");
    // With the time of the stop, not of the try.
    expect(readStopMark(sessionDir)).toEqual({ stoppedAt, unexplained: false });
  });

  it("gives a hanging database up instead of never answering", async () => {
    worker.beginSessionShutdown.mockImplementation(never);
    const { session } = attach();
    const ending = expect(session.end()).rejects.toBeInstanceOf(SessionShutdownIncompleteError);
    await vi.advanceTimersByTimeAsync(45_000);
    await ending;
  });

  it("no longer asks who may stop it once it has ended", async () => {
    const { session } = attach();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(db.getCampaignRoleHolders).toHaveBeenCalledOnce();
    await runUntilSettled(session.end());
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(db.getCampaignRoleHolders).toHaveBeenCalledOnce();
  });

  it("tells everyone at once when it comes from an earlier request, and what becomes of it", async () => {
    worker.beginSessionShutdown.mockRejectedValue(new Error("connect ECONNREFUSED: down"));
    db.getCampaignMeta.mockResolvedValueOnce({
      name: "The Sunken Library",
      dmId: "mia",
      recordingControl: "dm",
    } as never);
    db.getCampaignRoleHolders.mockResolvedValue({ memberIds: [], adminIds: [] });
    const { session, connection } = attach();
    session.startedAt = begun;
    session.control.ask("mia");
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(connection.destroyCount).toBe(1);
    const stopped = "Recording stopped. The session lasted 1h 00m.";
    expect(sent).toEqual([`${stopped} Libby is saving the audio.`]);

    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(sent).toEqual([
      `${stopped} Libby couldn't save the session yet and is looking into it.`,
    ]);

    worker.beginSessionShutdown.mockResolvedValue(undefined);
    await runUntilSettled(getUnfinishedShutdown(GUILD)!());
    await settle();
    expect(sent).toEqual([`${stopped} The recap will be posted here when it's ready.`]);
  });

  it("doesn't tell everyone about an earlier request once another recording runs", async () => {
    db.getCampaignMeta.mockResolvedValueOnce({
      name: "The Sunken Library",
      dmId: "mia",
      recordingControl: "dm",
    } as never);
    db.getCampaignRoleHolders.mockResolvedValue({ memberIds: [], adminIds: [] });
    const { session, channel } = attach();
    expect(session.stopTold()).toBe(false);
    channel.send.mockRejectedValueOnce(new Error("Service Unavailable"));
    session.control.ask("mia");
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(session.stopTold()).toBe(true);
    expect(channel.send).toHaveBeenCalledOnce();
    attach();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(channel.send).toHaveBeenCalledOnce();
  });

  it("says when it last recorded, but never before a clip began", async () => {
    const { supervisor, session } = attach();
    const awaySince = new Date(stoppedAt.getTime() + 60_000);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    supervisor.awaySince.mockReturnValue(awaySince);
    await runUntilSettled(session.end());
    expect(worker.finishSessionShutdown).toHaveBeenLastCalledWith(SESSION, RUN, awaySince);

    const next = attach();
    next.supervisor.awaySince.mockReturnValue(awaySince);
    const spokeAt = Date.now();
    next.receiver.speak("alice", packet("words"));
    await runUntilSettled(next.session.end());
    expect(worker.finishSessionShutdown).toHaveBeenLastCalledWith(
      SESSION,
      RUN,
      new Date(spokeAt + 1),
    );
  });

  it("never ends before a clip from before the restart began, though it can't be read", async () => {
    const unread = { userIds: new Set<string>(), lastClipAt: null, complete: false };
    clipFiles.listSidecarSpeakers.mockResolvedValue(unread);
    const attachedAt = Date.now();
    const awaySince = new Date(attachedAt - MINUTE);
    const resume = () => {
      const attached = attach(true, { people: ["alice"], peopleComplete: false });
      attached.supervisor.awaySince.mockReturnValue(awaySince);
      return attached.session;
    };
    const first = resume();
    await vi.advanceTimersByTimeAsync(MINUTE);
    const ending = first.end();
    // A crash now leaves the end to recovery, which goes by the note.
    expect(readStopMark(sessionDir)?.stoppedAt).toEqual(new Date(attachedAt));
    await runUntilSettled(ending);
    expect(worker.finishSessionShutdown).toHaveBeenLastCalledWith(
      SESSION,
      RUN,
      new Date(attachedAt),
    );
    // People are told how long she recorded.
    expect(first.lastedMs()).toBe(59 * MINUTE + 1);
  });

  it("never ends before a clip that began before the clock was set back", async () => {
    const { session, receiver, supervisor } = attach();
    const lastClip = Date.now();
    receiver.speak("alice", packet("words"));
    await settle();
    supervisor.awaySince.mockReturnValue(new Date(lastClip - MINUTE));
    vi.setSystemTime(lastClip - MINUTE);
    receiver.speak("bob", packet("words"));
    await settle();
    await runUntilSettled(session.end());
    expect(worker.finishSessionShutdown).toHaveBeenLastCalledWith(
      SESSION,
      RUN,
      new Date(lastClip + 1),
    );
  });

  it("lasted until a clip from before the restart ended, once it can be read", async () => {
    const attachedAt = Date.now();
    const unread = { userIds: new Set<string>(), lastClipAt: null, complete: false };
    clipFiles.listSidecarSpeakers.mockResolvedValue(unread);
    const { supervisor, session } = attach(true, { people: ["alice"], peopleComplete: false });
    supervisor.awaySince.mockReturnValue(new Date(attachedAt - MINUTE));
    const lastClipAt = new Date(attachedAt - 20_000);
    clipFiles.listSidecarSpeakers.mockResolvedValue({ ...unread, lastClipAt, complete: true });
    await vi.advanceTimersByTimeAsync(MINUTE);
    const ending = session.end();
    const recordedUntil = new Date(lastClipAt.getTime() + 1);
    // After a crash now, recovery tells people the same.
    expect(readStopMark(sessionDir)).toMatchObject({
      stoppedAt: new Date(attachedAt),
      recordedUntil,
    });
    await runUntilSettled(ending);
    // There may be another clip that nobody here knows of.
    expect(worker.finishSessionShutdown).toHaveBeenLastCalledWith(
      SESSION,
      RUN,
      new Date(attachedAt),
    );
    expect(session.lastedMs()).toBe(60 * MINUTE - 20_000 + 1);
  });

  it("ends when Libby stopped listening for a shutdown, however late a stop comes in it", async () => {
    worker.beginSessionShutdown.mockRejectedValue(new Error("connect ECONNREFUSED"));
    const { session } = attach();
    session.startedAt = begun;
    void session.suspend();
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(session.end()).rejects.toThrow("ECONNREFUSED");
    expect(readStopMark(sessionDir)).toEqual({ stoppedAt, unexplained: false });
    expect(session.lastedMs()).toBe(60 * MINUTE);
  });

  it("isn't noted for a process shutdown, but for a stop during one", async () => {
    worker.beginSessionShutdown.mockRejectedValue(new Error("connect ECONNREFUSED"));
    const { session } = attach();
    const suspending = session.suspend();
    await settle();
    expect(readStopMark(sessionDir)).toBeNull();
    await expect(session.end()).rejects.toThrow("ECONNREFUSED");
    await suspending;
    expect(readStopMark(sessionDir)).not.toBeNull();
  });
});

// The process dies: nothing is stopped, and its timers are gone.
async function crashAfter(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  const now = Date.now();
  // Also sets the clock back.
  vi.clearAllTimers();
  vi.setSystemTime(now);
}

describe("someone nobody knows, while a clip doesn't say yet whose it is", () => {
  const UNSURE =
    "⚠️ Libby restarted and can't tell yet whether anyone in the voice channel was part of the session for **The Sunken Library**. Nothing is being recorded until she knows. If the DM or a player joins, she'll record again right away.";
  const unread = { userIds: new Set<string>(), lastClipAt: null, complete: false };
  function waiting() {
    clipFiles.listSidecarSpeakers.mockResolvedValue(unread);
    const attached = attach(true, { people: ["alice"], peopleComplete: false });
    const { members: present } = attached.guild.channels.cache.get("voice-1")!;
    present.clear();
    present.set("guest", { user: { bot: false }, voice: {} });
    attached.supervisor.mayRecord.mockReturnValue(false);
    return attached;
  }

  it("isn't taken for a stranger, and is known once the clip can be read", async () => {
    const { supervisor } = waiting();
    expect(supervisor.company()).toBe("unsure");
    clipFiles.listSidecarSpeakers.mockResolvedValue({
      userIds: new Set(["guest"]),
      lastClipAt: null,
      complete: true,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(supervisor.company()).toBe("known");
  });

  it("is a stranger once everyone is known", async () => {
    const { supervisor } = waiting();
    clipFiles.listSidecarSpeakers.mockResolvedValue({ ...unread, complete: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(supervisor.company()).toBe("strangers");
  });

  it("is told after about a minute, once, as is another one later", async () => {
    const { supervisor, guild } = waiting();
    openRestartNote(sessionDir).write();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(sent).toEqual([UNSURE]);
    // So the return is announced, also after a restart that was announced before.
    expect(openRestartNote(sessionDir).exists()).toBe(false);
    supervisor.onResumed(true);
    const { members: present } = guild.channels.cache.get("voice-1")!;
    present.clear();
    present.set("another", { user: { bot: false }, voice: {} });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([UNSURE, UNSURE]);
  });

  it("isn't told once Libby records, however late Discord takes it", async () => {
    const { supervisor, channel } = waiting();
    const removed = vi.fn(async () => undefined);
    const taken = Promise.withResolvers<Awaited<ReturnType<typeof channel.send>>>();
    channel.send.mockReturnValueOnce(taken.promise);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(channel.send).toHaveBeenCalledOnce();
    supervisor.onResumed(true);
    taken.resolve({ content: UNSURE, edit: vi.fn(), delete: removed });
    await settle();
    expect(removed).toHaveBeenCalledOnce();
  });

  it("is waited for only so long, not counting a database that is away", async () => {
    const { supervisor } = waiting();
    db.getSessionPeople.mockRejectedValue(new Error("database down"));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(supervisor.unsureForGood).not.toHaveBeenCalled();
    db.getSessionPeople.mockResolvedValue({ userIds: ["alice"], lastClipAt: null });
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(supervisor.unsureForGood).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(supervisor.unsureForGood).toHaveBeenCalledOnce();
    supervisor.onLost(NOT_RESUMED_REASON);
    await settle();
    expect(sent).toEqual([
      UNSURE,
      "⚠️ Libby restarted and couldn't get back to recording **The Sunken Library**, so that recording has ended. Nothing has been recorded since the restart. Use `/start` to record again.",
    ]);
  });
});

describe("someone from the session whom Discord doesn't show in the channel", () => {
  const LEFT = expect.stringMatching("^Everyone left the voice channel");
  const BACK = "Someone from **The Sunken Library** is back, so Libby is still recording it.";
  const spokenBy = () => worker.registerAudioSegment.mock.calls.map(([, , ref]) => ref.userId);

  // They were there, and then the last of them left.
  async function everyoneLeft() {
    voice.real = true;
    db.isRecordingOpen.mockResolvedValue(true);
    const attached = attach();
    // She is in voice.
    await settle();
    const present = attached.guild.channels.cache.get("voice-1")!.members;
    present.clear();
    attached.watch.emptySince = Date.now();
    attached.watch.options.onGraceStart!(15 * MINUTE);
    await settle();
    return { ...attached, present };
  }

  it("is recorded as soon as they are heard, and counts as back", async () => {
    const { receiver, watch } = await everyoneLeft();
    await vi.advanceTimersByTimeAsync(MINUTE);
    receiver.speak("alice", packet("hello"));
    await settle();
    expect(spokenBy()).toEqual(["alice"]);
    expect(watch.heard).toHaveBeenCalled();
    expect(sent).toEqual([LEFT, BACK]);
    // A guest who speaks along with them is recorded as usual.
    receiver.speak("guest", packet("hi"));
    await settle();
    expect(spokenBy()).toEqual(["alice", "guest"]);
  });

  it("doesn't count for what arrives just after they left", async () => {
    const { receiver } = await everyoneLeft();
    await vi.advanceTimersByTimeAsync(1_000);
    receiver.speak("alice", packet("bye"));
    await settle();
    expect(spokenBy()).toEqual([]);
    expect(sent).toEqual([LEFT]);
  });

  it("counts no longer once they have been quiet for a minute, until they are heard again", async () => {
    const { receiver } = await everyoneLeft();
    await vi.advanceTimersByTimeAsync(MINUTE);
    receiver.speak("alice", packet("hello"));
    receiver.fallSilent("alice");
    await settle();
    await vi.advanceTimersByTimeAsync(MINUTE + 10_000);
    receiver.speak("mallory", packet("who is this?"));
    await settle();
    expect(spokenBy()).toEqual(["alice"]);

    receiver.speak("alice", packet("still here"));
    await settle();
    expect(spokenBy()).toEqual(["alice", "alice"]);
    expect(sent).toEqual([LEFT, BACK]);
  });

  it("isn't recorded when the session doesn't know them", async () => {
    const { receiver } = await everyoneLeft();
    await vi.advanceTimersByTimeAsync(MINUTE);
    receiver.speak("mallory", packet("hello?"));
    await settle();
    expect(spokenBy()).toEqual([]);
    expect(receiver.subscriptions.size).toBe(0);
  });
});

describe("the message after a restart", () => {
  const back = restartedMessage("The Sunken Library");

  beforeEach(() => {
    voice.real = true;
    db.isRecordingOpen.mockResolvedValue(true);
  });

  // The bot starts again, and someone from the session is there.
  async function restart() {
    const attached = attach(true);
    attached.receiver.speak("alice", packet("words"));
    await settle();
    await vi.advanceTimersByTimeAsync(0);
    return attached;
  }
  it("is posted once in a crash loop, and again after the bot stayed up a while", async () => {
    for (let crash = 0; crash < 5; crash++) {
      const { receiver } = await restart();
      // Quiet or not, it records.
      expect(receiver.subscriptions.size).toBe(1);
      expect(sent).toEqual([back]);
      await crashAfter(2 * MINUTE);
    }
    await restart();
    await crashAfter(6 * MINUTE);
    expect(sent).toEqual([back]);

    await restart();
    expect(sent).toEqual([back, back]);
    await crashAfter(MINUTE);
    await restart();
    expect(sent).toEqual([back, back]);
  });

  it("is posted again if the last thing said was that nothing is recorded", async () => {
    await restart();
    const connection = voice.supervised!;
    connection.state = { status: VoiceConnectionStatus.Disconnected };
    connection.emit(VoiceConnectionStatus.Disconnected);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(sent).toEqual([back, VOICE_LOST_WARNING]);
    await crashAfter(1_000);
    await restart();
    expect(sent).toEqual([back, VOICE_LOST_WARNING, back]);
  });

  it("is posted by the next process if Discord never took it", async () => {
    const { channel } = attach(true);
    channel.send.mockRejectedValue(new Error("Discord is down"));
    voice.connections.at(-1)!.receiver.speak("alice", packet("words"));
    await settle();
    await crashAfter(1_000);
    expect(sent).toEqual([]);
    await restart();
    expect(sent).toEqual([back]);
  });

  it("isn't remembered once the session is ending, which clears its directory", async () => {
    voice.real = false;
    const { supervisor, session } = attach(true);
    const ending = session.end();
    supervisor.restart!.onAnnounced();
    expect(openRestartNote(sessionDir).exists()).toBe(false);
    await runUntilSettled(ending);
  });

  it("is not repeated by two deploys in a row", async () => {
    const { session } = await restart();
    const suspending = session.suspend();
    await settle();
    await suspending;
    await crashAfter(MINUTE);
    await restart();
    expect(sent).toEqual([back]);
  });

  it("still says someone is back when it isn't repeated itself", async () => {
    await restart();
    await crashAfter(MINUTE);
    const { watch } = attach(true);
    watch.options.onGraceCancel!();
    await settle();
    expect(sent).toEqual([
      back,
      "Someone from **The Sunken Library** is back, so Libby is still recording it.",
    ]);
  });
});

describe("suspending a session for a process shutdown", () => {
  it("saves the clips in progress and leaves voice without closing the session", async () => {
    const { receiver, session, connection } = attach();
    receiver.speak("alice", packet("mid-sentence"));
    await settle();
    events.length = 0;

    await session.suspend();

    expect(events).toEqual([
      "stopped watching",
      "stopped supervising",
      "clip input ended",
      "uploaded alice",
      "left voice",
    ]);
    expect(Buffer.concat(voice.encoders[0].input).toString()).toBe("mid-sentence");
    expect(connection.destroyCount).toBe(1);
    expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    expect(clipFiles.removeSavedClips).not.toHaveBeenCalled();
    // Recovery rejoins it after the restart; nothing waits for /stop.
    expect(getUnfinishedShutdown(GUILD)).toBeNull();
    // Recording carries on after the restart, so the notice keeps its button.
    expect(notice.closeRecordingNotice).not.toHaveBeenCalled();
  });

  it("records nobody new while suspending", async () => {
    const upload = deferred();
    worker.completeAudioSegment.mockImplementation(() => upload.promise);
    const { receiver, session } = attach();
    receiver.speak("alice", packet("words"));
    await settle();
    const [onStart] = receiver.speaking.listeners("start") as ((userId: string) => void)[];

    const suspending = session.suspend();
    receiver.speak("bob", packet("too late"));
    onStart("bob");
    upload.resolve();
    await suspending;

    expect(worker.registerAudioSegment).toHaveBeenCalledOnce();
  });

  it("returns the same suspension when called twice", async () => {
    const { session } = attach();

    const first = session.suspend();
    const second = session.suspend();
    expect(second).toBe(first);
    await first;
  });

  it("leaves a stuck clip on disk for recovery instead of killing it", async () => {
    const { receiver, session } = attach();
    receiver.speak("alice", packet("words"));
    await settle();
    voice.encoders[0].outcome = "hang";

    const suspending = session.suspend();
    await settle();
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    // No abort grace period, only the shortest timer before giving up on it.
    await vi.advanceTimersByTimeAsync(1);
    await suspending;

    expect(voice.encoders[0].signalCode).toBeNull();
    expect(existsSync(voice.encoders[0].outputPath)).toBe(true);
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    expect(events).toContain("left voice");
  });

  it("marks the session closing when /stop runs during the suspension, for recovery to finish", async () => {
    const upload = deferred();
    worker.completeAudioSegment.mockImplementation(() => upload.promise);
    const { receiver, session } = attach();
    receiver.speak("alice", packet("words"));
    await settle();

    const suspending = session.suspend();
    const stopping = session.end();
    await settle();
    expect(worker.beginSessionShutdown).toHaveBeenCalledWith(SESSION, RUN);

    let stopped = false;
    void stopping.then(() => (stopped = true));
    await settle();
    // /stop waits for the clips the suspension is saving.
    expect(stopped).toBe(false);
    upload.resolve();
    await Promise.all([suspending, stopping]);

    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
  });

  it("joins a shutdown that had already started instead of suspending", async () => {
    const begin = deferred();
    worker.beginSessionShutdown.mockImplementation(() => begin.promise);
    const { session } = attach();

    const ending = session.end();
    const suspending = session.suspend().then(() => events.push("suspend settled"));
    begin.resolve();
    await Promise.all([ending, suspending]);

    // The process exits only once the session is closed.
    expect(events.slice(-2)).toEqual(["removed saved clips", "suspend settled"]);
    expect(worker.beginSessionShutdown).toHaveBeenCalledOnce();
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
  });
});

describe("the recording heartbeat", () => {
  it("beats on attach and every minute while the bot is in voice", async () => {
    attach();
    await settle();
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(1);
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledWith(SESSION, RUN, {
      channelId: "voice-1",
      voiceLostAt: null,
    });

    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(4);
  });

  it("beats for an hour after losing voice, then stops until it is back", async () => {
    const { connection } = attach();
    await settle();
    db.recordRecordingHeartbeat.mockClear();

    connection.state = { status: VoiceConnectionStatus.Signalling };
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(60);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(60);

    // Reconnected: it beats again, and a later loss gets a new hour.
    connection.state = { status: VoiceConnectionStatus.Ready };
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(61);
    connection.state = { status: VoiceConnectionStatus.Signalling };
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(91);
  });

  it("beats for no less than that hour with the clock set forward", async () => {
    const { connection } = attach();
    await settle();
    connection.state = { status: VoiceConnectionStatus.Signalling };
    await vi.advanceTimersByTimeAsync(MINUTE);
    db.recordRecordingHeartbeat.mockClear();
    vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(30);
  });

  it("says at once when nothing is recorded, and when it is again, also during a beat", async () => {
    const beat = deferred<boolean>();
    db.recordRecordingHeartbeat.mockReturnValueOnce(beat.promise);
    const { supervisor } = attach();
    await settle();
    const lostAt = new Date("2026-12-18T20:30:00Z");
    supervisor.awaySince.mockReturnValue(lostAt);
    supervisor.onAway();
    beat.resolve(true);
    await settle();
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(2);
    expect(db.recordRecordingHeartbeat).toHaveBeenLastCalledWith(SESSION, RUN, {
      channelId: "voice-1",
      voiceLostAt: lostAt,
    });
    expect(notice.showRecording).toHaveBeenLastCalledWith(
      expect.anything(),
      RUN,
      false,
      expect.any(Function),
    );
    const stillAway = notice.showRecording.mock.lastCall![3];
    expect(stillAway()).toBe(true);

    supervisor.awaySince.mockReturnValue(null);
    supervisor.onResumed(true);
    await settle();
    expect(stillAway()).toBe(false);
    expect(db.recordRecordingHeartbeat).toHaveBeenLastCalledWith(SESSION, RUN, {
      channelId: "voice-1",
      voiceLostAt: null,
    });
    expect(notice.showRecording.mock.lastCall![2]).toBe(true);
  });

  it("counts the session only up to when it last recorded", async () => {
    const { supervisor, session } = attach();
    session.startedAt = begun;
    await settle();
    expect(session.lastedMs()).toBe(60 * MINUTE);
    supervisor.awaySince.mockReturnValue(new Date("2026-12-18T20:30:00Z"));
    expect(session.lastedMs()).toBe(30 * MINUTE);
    await session.end();
    await vi.waitFor(() =>
      expect(notice.closeRecordingNotice).toHaveBeenCalledWith(
        expect.anything(),
        RUN,
        "Libby is saving the audio.",
        { durationMs: 30 * MINUTE },
      ),
    );
    await vi.waitFor(() => expect(stopOutcome.outcomeTold).toHaveBeenCalled());
    expect(notice.closeRecordingNotice).toHaveBeenLastCalledWith(
      expect.anything(),
      RUN,
      expect.anything(),
      expect.objectContaining({ durationMs: 30 * MINUTE }),
    );
  });

  it("edits the notice only after an edit of recovery's that is under way", async () => {
    const edit = deferred<void>();
    const { supervisor } = attach(true, {
      people: ["alice"],
      peopleComplete: true,
      noticeUpdated: edit.promise,
    });
    supervisor.onResumed(true);
    await settle();
    expect(notice.showRecording).not.toHaveBeenCalled();
    edit.resolve();
    await settle();
    expect(notice.showRecording.mock.lastCall![2]).toBe(true);
  });

  it("closes the notice only after an edit of its title that is under way", async () => {
    const edit = deferred<void>();
    notice.showRecording.mockReturnValueOnce(edit.promise);
    const { supervisor, session } = attach();
    await settle();
    supervisor.awaySince.mockReturnValue(new Date("2026-12-18T20:30:00Z"));
    supervisor.onAway();
    await settle();
    expect(notice.showRecording).toHaveBeenCalledOnce();
    await session.end();
    expect(notice.closeRecordingNotice).not.toHaveBeenCalled();
    // Discord refused it, which doesn't hold up the closing edit.
    edit.reject(new Error("Discord is down"));
    await vi.waitFor(() => expect(notice.closeRecordingNotice).toHaveBeenCalled());
  });

  it("stops beating once the session ends or is suspended", async () => {
    const first = attach();
    await settle();
    await first.session.end();
    db.recordRecordingHeartbeat.mockClear();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(db.recordRecordingHeartbeat).not.toHaveBeenCalled();

    const second = attach();
    await settle();
    await second.session.suspend();
    db.recordRecordingHeartbeat.mockClear();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(db.recordRecordingHeartbeat).not.toHaveBeenCalled();
  });

  it("keeps recording through a failed beat and tries again after a few seconds", async () => {
    db.recordRecordingHeartbeat.mockRejectedValueOnce(new Error("database down"));
    attach();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(50_000);

    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(2);
    expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
    expect(getActiveSession(GUILD)).not.toBeNull();
  });

  it("tries as often for news late in an outage", async () => {
    db.recordRecordingHeartbeat.mockRejectedValue(new Error("database down"));
    const { supervisor } = attach();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    db.recordRecordingHeartbeat.mockClear();
    supervisor.onResumed(true);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(2);
  });

  it("gives up a beat that never settles, so the next ones are still sent", async () => {
    db.recordRecordingHeartbeat.mockImplementationOnce(() => new Promise<boolean>(() => {}));
    attach();
    await settle();
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(1);

    // The hung beat is given up after 30 seconds and sent again 5 seconds later.
    await vi.advanceTimersByTimeAsync(35_000);
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(4);
    expect(getActiveSession(GUILD)).not.toBeNull();
    expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
  });

  it("beats once more when one it gave up on lands late, with what is no longer true", async () => {
    const lost = deferred<boolean>();
    db.recordRecordingHeartbeat.mockReturnValueOnce(lost.promise);
    attach();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(2);
    lost.resolve(true);
    await settle();
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(3);
    await settle();
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(3);
  });

  it("doesn't start all the retries again for one that lands late in an outage", async () => {
    const lost = deferred<boolean>();
    db.recordRecordingHeartbeat.mockReturnValueOnce(lost.promise);
    db.recordRecordingHeartbeat.mockRejectedValue(new Error("database down"));
    attach();
    // Given up after 30 seconds. Every retry has failed by now, too.
    await vi.advanceTimersByTimeAsync(70_000);
    db.recordRecordingHeartbeat.mockClear();
    lost.resolve(true);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(db.recordRecordingHeartbeat).toHaveBeenCalledTimes(1);
  });

  it("ends its side when the session was stopped elsewhere, keeping the clip in progress", async () => {
    const { receiver, connection } = attach();
    await settle();
    receiver.speak("alice", packet("still talking"));
    await settle();
    events.length = 0;

    // Stopped from the admin failures page while the bot was away.
    db.recordRecordingHeartbeat.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await settle();

    expect(events).toEqual([
      "stopped watching",
      "stopped supervising",
      "left voice",
      "began shutdown",
      "clip input ended",
      "uploaded alice",
      "saved leftover clips",
      "finished shutdown",
      "removed saved clips",
    ]);
    expect(connection.destroyCount).toBe(1);
    expect(getActiveSession(GUILD)).toBeNull();
    expect(noticeNotes()).toEqual([SAVING, RECAP]);
    db.recordRecordingHeartbeat.mockClear();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(db.recordRecordingHeartbeat).not.toHaveBeenCalled();
  });

  it("still saves a clip that finishes after an admin stop, before clearing the session's clips", async () => {
    const { receiver } = attach();
    receiver.speak("alice", packet("as I was saying"));
    await settle();
    const upload = deferred<string>();
    worker.completeAudioSegment.mockImplementation(async () => {
      events.push("uploading alice");
      // markSegmentReady keeps a late clip as one to transcribe later.
      events.push(`alice ${await upload.promise}`);
      return upload.promise;
    });
    events.length = 0;

    db.recordRecordingHeartbeat.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await settle();
    expect(events).toContain("uploading alice");
    expect(events).not.toContain("removed saved clips");

    upload.resolve("saved");
    await settle();

    expect(worker.completeAudioSegment).toHaveBeenCalledWith(
      SESSION,
      RUN,
      expect.stringContaining(sessionDir),
      expect.objectContaining({ userId: "alice" }),
    );
    expect(events.slice(events.indexOf("uploading alice"))).toEqual([
      "uploading alice",
      "alice saved",
      "saved leftover clips",
      "finished shutdown",
      "removed saved clips",
    ]);
    expect(getActiveSession(GUILD)).toBeNull();
  });
});

it("has left voice before another recording takes over", async () => {
  const { session, watch, guild } = attach();
  guild.channels.cache.get("voice-1")!.members.clear();
  watch.emptySince = Date.now();
  await expect(session.makeWay(() => {})).resolves.toBe(true);
  expect(events).toContain("left voice");
  // Or it would still be in the way.
  expect(getActiveSession(GUILD)).toBeNull();
  // What it says of that comes a moment later.
  await runUntilSettled(session.settled);
  await settle();
  expect(sent).toHaveLength(1);
});

describe("a session before Libby is in voice", () => {
  const failure = () => ({ guildId: GUILD, sessionId: SESSION, runId: RUN, sessionDir });
  beforeEach(() => {
    voice.slowJoin = true;
    // As /start leaves it.
    noteFailedStart(failure(), "underway");
  });

  it("can be resumed after a restart, and counts its time, only from joining on", async () => {
    const { session, supervisor } = attach();
    const joined = vi.fn();
    void session.joined.then(joined);
    await settle();
    expect(joined).not.toHaveBeenCalled();
    expect(session.inVoice).toBe(false);
    expect(startWasUnderway(sessionDir)).toBe(true);

    vi.setSystemTime(Date.now() + 5 * 60_000);
    db.recordRecordingHeartbeat.mockClear();
    db.recordRecordingHeartbeat.mockRejectedValueOnce(new Error("database down"));
    supervisor.onResumed(true);
    supervisor.onJoined!();
    await settle();
    const { startedAt } = session;
    expect(joined).toHaveBeenCalledExactlyOnceWith(null);
    expect(session.inVoice).toBe(true);
    expect(session.startedAt).toEqual(new Date());
    expect(startFailed(sessionDir, RUN)).toBe(false);
    expect(existsSync(sessionDir)).toBe(true);
    // /start says it.
    expect(sent).toEqual([]);
    // Saved, for a restart, until the database has it, and only then.
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    // However late that is, it is the time she joined, which /stop goes by too.
    expect(session.startedAt).toBe(startedAt);
    expect(session.lastedMs()).toBe(3 * MINUTE);
    const saved = db.recordRecordingHeartbeat.mock.calls.map((call) => (call as unknown[])[2]);
    expect(saved.length).toBeGreaterThan(3);
    expect(saved.map((beat) => (beat as { startedAt?: Date }).startedAt)).toEqual([
      startedAt,
      startedAt,
      ...saved.slice(2).map(() => undefined),
    ]);
  });

  type Attached = ReturnType<typeof attach>;
  it.each<[string, string, (attached: Attached) => void]>([
    ["stopped", "someone uses /stop", ({ session }) => void session.end()],
    [
      "empty",
      "the channel empties",
      ({ watch }) => {
        // As the watch has it by then.
        watch.emptySince = Date.now();
        watch.options.onGraceStart!(120_000);
      },
    ],
    [
      "empty",
      "the channel empties and no time is given",
      ({ watch }) => {
        watch.emptySince = Date.now();
        watch.options.onEmpty();
      },
    ],
    ["removed", "someone disconnects her", ({ supervisor }) => supervisor.onLost(REMOVED_REASON)],
    ["denied", "she may not join", ({ supervisor }) => supervisor.onLost(DENIED_REASON)],
    [
      "gone",
      "she is out of the server",
      ({ client, supervisor }) => {
        client.guilds.cache.clear();
        supervisor.onLost(REMOVED_REASON);
      },
    ],
    [
      "unjoinable",
      "the channel is deleted",
      ({ guild, supervisor }) => {
        guild.channels.cache.clear();
        supervisor.onLost(REMOVED_REASON);
      },
    ],
    ["unjoinable", "she tried for hours", ({ supervisor }) => supervisor.onLost("too long")],
    [
      "unjoinable",
      "Discord never says whether she is let in",
      ({ supervisor }) => supervisor.onLost(NO_ANSWER_REASON),
    ],
    ["closed", "an admin closed it", ({ supervisor }) => supervisor.onClosed()],
  ])("ends as %s when %s, and leaves nothing behind", async (reason, _how, end) => {
    const attached = attach();
    end(attached);
    expect(getActiveSession(GUILD)).toBeNull();
    expect(await attached.session.joined).toBe(reason);
    await runUntilSettled(attached.session.closed);

    expect(db.removeEmptyRecording).toHaveBeenCalledExactlyOnceWith(SESSION, RUN);
    expect(worker.finishSessionShutdown).not.toHaveBeenCalled();
    expect(existsSync(sessionDir)).toBe(false);
    expect(attached.connection.destroyCount).toBe(1);
    // /start says it. There is no notice, and no lost recording.
    expect(sent).toEqual([]);
    expect(notice.closeRecordingNotice).not.toHaveBeenCalled();
    expect(getUnfinishedShutdown(GUILD)).toBeNull();
  });

  it("notes who is there for the next process only once she is in voice", async () => {
    const { session, supervisor } = attach();
    await runUntilSettled(session.control.refresh());
    expect(readStrangerNote(sessionDir).guests).toEqual([]);
    supervisor.onJoined!();
    expect(readStrangerNote(sessionDir).guests).toEqual(["alice"]);
  });

  // Only a grace period of 0 gets here: with any other the session has ended before.
  it("ends as empty when no time is given, though someone was told that she keeps trying", async () => {
    const { session, supervisor, watch } = attach();
    supervisor.mayRecord.mockReturnValue(false);
    const carried = session.carryOn("alice", "voice-1");
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await expect(carried).resolves.toEqual({ outcome: "later" });
    watch.emptySince = Date.now();
    watch.options.onEmpty();
    expect(await session.joined).toBe("empty");
    await runUntilSettled(session.closed);
    expect(sent).toEqual([]);
  });

  it("neither begins nor ends a wait when she gets into voice", async () => {
    const { session, supervisor } = attach();
    // Of a wait that isn't this one's to end.
    noteWaiting(sessionDir, Date.now(), "voice-1");
    supervisor.onResumed(true);
    supervisor.onJoined!();
    await settle();
    expect(session.inVoice).toBe(true);
    expect(readWaiting(sessionDir)).not.toBeNull();
    // The next return is one.
    supervisor.onResumed(true);
    expect(readWaiting(sessionDir)).toBeNull();
    expect(sent).toEqual([]);
  });

  it.each([
    ["someone disconnects her", REMOVED_REASON, "removed"],
    ["Discord never says whether she is let in", NO_ANSWER_REASON, "unjoinable"],
  ] as const)("takes another /start that waits along when %s", async (_why, lost, reason) => {
    const { session, supervisor, client, guild } = attach();
    const there = new Map([["alice", { user: { bot: false } }]]);
    const channel = guild.channels.cache.get("voice-1") ?? { id: "voice-1" };
    guild.channels.cache.set("voice-1", channel as never);
    const waiting = new StartAttempt(
      client as never,
      GUILD,
      { ...channel, guild, members: there } as never,
      async () => {},
    );
    try {
      expect(() => waiting.check()).not.toThrow();
      supervisor.onLost(lost);
      expect(() => waiting.check()).toThrow(new StartEndedError(reason));
    } finally {
      waiting.close();
    }
    await runUntilSettled(session.closed);
  });

  it("isn't resumed after a restart when the database is away as it ends", async () => {
    worker.beginSessionShutdown.mockRejectedValue(new Error("database down"));
    const { session } = attach();
    await expect(runUntilSettled(session.end())).rejects.toThrow();
    expect(startFailed(sessionDir, RUN)).toBe(true);
    // The person who ran /start heard of it already.
    expect(startWasUnderway(sessionDir)).toBe(false);

    worker.beginSessionShutdown.mockResolvedValue(undefined);
    const finish = getUnfinishedShutdown(GUILD)!;
    expect(finish.failedStart).toBe(true);
    // What /stop is about is a recording that has to be saved, if there is one.
    const saving = vi.fn(async () => ({ outcome: "nothing-open" as const }));
    addUnfinishedShutdown(GUILD, saving);
    expect(getUnfinishedShutdown(GUILD)).toBe(saving);
    removeUnfinishedShutdown(GUILD, saving);
    expect(await runUntilSettled(finish())).toEqual({ outcome: "nothing-open" });
    expect(db.removeEmptyRecording).toHaveBeenCalledOnce();
    expect(existsSync(sessionDir)).toBe(false);
  });

  it("can't end the bot when the next /start tries to close it", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      worker.beginSessionShutdown.mockRejectedValue(new Error("database down"));
      const { supervisor } = attach();
      supervisor.onLost(REMOVED_REASON);
      await settle();
      // During the first try, and once that is over.
      retryFailedStarts(GUILD);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      retryFailedStarts(GUILD);
      const finish = getUnfinishedShutdown(GUILD)!;
      expect(await runUntilSettled(finish())).toEqual({ outcome: "unlisted" });

      const broken = Object.assign(async () => Promise.reject(new Error("broken")), {
        failedStart: true,
      });
      addUnfinishedShutdown(GUILD, broken);
      retryFailedStarts(GUILD);
      removeUnfinishedShutdown(GUILD, broken);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();

      worker.beginSessionShutdown.mockResolvedValue(undefined);
      expect(await runUntilSettled(finish())).toEqual({ outcome: "nothing-open" });
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("isn't called a recording when it ends on a request that counts only later", async () => {
    db.getCampaignMeta.mockResolvedValueOnce({
      name: "The Sunken Library",
      dmId: "mia",
      recordingControl: "dm",
    } as never);
    db.getCampaignRoleHolders.mockResolvedValue({ memberIds: [], adminIds: [] });
    const { session } = attach();
    session.control.ask("mia");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await session.joined).toBe("stopped");
    await runUntilSettled(session.closed);
    expect(sent).toEqual([]);
  });

  it("keeps a session whose clips the disk can't list", () => {
    const clips = path.join(sessionDir, "clips");
    mkdirSync(clips, { recursive: true });
    expect(hasNoClips(sessionDir)).toBe(true);
    chmodSync(clips, 0o000);
    try {
      expect(hasNoClips(sessionDir)).toBe(false);
    } finally {
      chmodSync(clips, 0o700);
    }
  });

  it("is closed like any other when the row can't be taken away", async () => {
    db.removeEmptyRecording.mockResolvedValueOnce(false);
    const { session } = attach();
    await runUntilSettled(session.end());
    expect(db.settleNoSpeechNotice).toHaveBeenCalledWith(SESSION);
    expect(worker.finishSessionShutdown).toHaveBeenCalledOnce();
    expect(hasNoClips(sessionDir)).toBe(true);
  });
});

const refused = () => Object.assign(new Error("Missing Access"), { status: 403 });

describe("where a session posts", () => {
  it("goes to the voice channel's chat, then to whoever ran /start", async () => {
    db.getProcessingRun.mockResolvedValue({ notificationChannelId: "text-1" });
    const { client, channel, session } = attach(false, undefined, "dm");
    const dm = vi.fn(async (_id: string, _message: unknown) => ({ delete: vi.fn() }));
    Object.assign(client, { users: { send: dm } });

    channel.send.mockRejectedValueOnce(refused());
    await session.post("first");
    expect(vi.mocked(client.channels.fetch).mock.calls.slice(-2)).toEqual([
      ["text-1"],
      ["voice-1"],
    ]);
    expect(sent).toEqual(["first"]);
    expect(dm).not.toHaveBeenCalled();

    channel.send.mockRejectedValue(refused());
    await session.post("second");
    expect(dm).toHaveBeenCalledExactlyOnceWith("dm", {
      content: "second",
      allowedMentions: { parse: [] },
    });
  });

  it("doesn't go elsewhere when Discord only fails to answer", async () => {
    db.getProcessingRun.mockResolvedValue({ notificationChannelId: "text-1" });
    const { channel, session } = attach(false, undefined, "dm");
    channel.send.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(session.post("hello")).rejects.toThrow("socket hang up");
    expect(channel.send).toHaveBeenCalledOnce();
  });
});

describe("a recording that gets no audio", () => {
  beforeEach(() => {
    db.recordRecordingHeartbeat.mockResolvedValue(true);
    db.getProcessingRun.mockResolvedValue({ notificationChannelId: "text-1" });
  });

  it.each([
    ["new", false],
    ["resumed after a restart", true],
  ])("connects again by itself, then says so in the channel: %s", async (_what, resumed) => {
    const { supervisor, session } = attach(resumed);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(supervisor.reconnect).toHaveBeenCalledOnce();
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(sent).toEqual([unheardWarning(7)]);
    expect(getActiveSession(GUILD)).toBe(session);
    await runUntilSettled(session.end());
  });

  it("goes by audio that can be read, not by who seems to speak", async () => {
    const { receiver, supervisor, session } = attach();
    for (let i = 0; i < 6; i++) {
      receiver.speak("alice", packet("hello"));
      await settle();
      receiver.fallSilent("alice");
      await vi.advanceTimersByTimeAsync(4 * MINUTE);
    }
    expect(supervisor.reconnect).not.toHaveBeenCalled();
    // From now on nothing she says can be read.
    for (let i = 0; i < 12; i++) {
      receiver.speak("alice");
      receiver.fail("alice");
      await settle();
      receiver.pause("alice");
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    expect(supervisor.reconnect).toHaveBeenCalledOnce();
    await runUntilSettled(session.end());
  });

  it("doesn't connect again for audio that only the encoder doesn't take", async () => {
    const { receiver, supervisor, session } = attach();
    voice.cannotSpawn = true;
    for (let i = 0; i < 20; i++) {
      receiver.speak("alice");
      await vi.advanceTimersByTimeAsync(10_000);
      receiver.speak("alice", packet("lost"));
      await settle();
      receiver.fallSilent("alice");
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    expect(supervisor.reconnect).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    await runUntilSettled(session.end());
  });

  it("only looks: whether she may record is asked by nobody", async () => {
    const { supervisor, session } = attach();
    supervisor.isRecording.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(MINUTE);
    supervisor.mayRecord.mockClear();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(supervisor.mayRecord).not.toHaveBeenCalled();
    expect(supervisor.reconnect).not.toHaveBeenCalled();
    await runUntilSettled(session.end());
  });

  it("says when somebody server-deafened her, and nothing after the end", async () => {
    const { client, guild, session, supervisor } = attach();
    Object.assign(client, { user: { id: "libby" } });
    const libby = { serverDeaf: true, channelId: "voice-1" };
    Object.assign(guild, { voiceStates: { cache: new Map([["libby", libby]]) } });
    await vi.advanceTimersByTimeAsync(LOOK_EVERY_MS);
    expect(sent).toEqual([DEAFENED_WARNING]);
    await runUntilSettled(session.end());
    libby.serverDeaf = false;
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(sent).toEqual([DEAFENED_WARNING]);
    expect(supervisor.reconnect).not.toHaveBeenCalled();
  });
});
