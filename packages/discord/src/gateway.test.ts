import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getVoiceConnection, VoiceConnectionStatus } from "@discordjs/voice";
import type { SegmentRef } from "@rainbot/worker";
import { Events, type Client, type VoiceBasedChannel } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALICE,
  BOT,
  CAROL,
  FakeGateway,
  GUILD,
  MALLORY,
  OTHER_VOICE,
  TEXT,
  VOICE,
} from "./testing/fake-gateway.ts";
import type { FakeClipEncoder } from "./testing/fake-voice.ts";

// A recording session against the real discord.js client and a local gateway.
// The voice server is not real: a test says when the voice connection is up.
const db = vi.hoisted(() => ({
  getProcessingRun: vi.fn(),
  isRecordingOpen: vi.fn(),
  saveRecordingChannel: vi.fn(async () => {}),
  recordRecordingHeartbeat: vi.fn(),
}));
const worker = vi.hoisted(() => ({
  registerAudioSegment: vi.fn(async (_session: string, _run: string, _ref: SegmentRef) => {}),
  completeAudioSegment: vi.fn(
    async (_session: string, _run: string, _file: string, _ref: SegmentRef) => {},
  ),
  removeAudioSegments: vi.fn(async (..._args: unknown[]) => {}),
  discardAudioSegment: vi.fn(async () => {}),
  beginSessionShutdown: vi.fn(async () => {}),
  finishSessionShutdown: vi.fn(async () => {}),
}));
const encoders = vi.hoisted(() => [] as FakeClipEncoder[]);
// Real reconnects and a real retry wait take seconds.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });
vi.mock("@rainbot/db", () => db);
vi.mock("@rainbot/worker", () => worker);
vi.mock("./env.ts", () => ({ EMPTY_CHANNEL_GRACE_MS: 120_000 }));
vi.mock("prism-media", async () => {
  const { FakeOpusDecoder } = await import("./testing/fake-voice.ts");
  return { default: { opus: { Decoder: FakeOpusDecoder } } };
});
vi.mock("./clip-encoder.ts", async (importOriginal) => {
  const { FakeClipEncoder } = await import("./testing/fake-voice.ts");
  return {
    ...(await importOriginal<typeof import("./clip-encoder.ts")>()),
    spawnClipEncoder: (outputPath: string) => {
      const encoder = new FakeClipEncoder(outputPath);
      encoders.push(encoder);
      return encoder;
    },
  };
});
vi.mock("./recording-notice.ts", () => ({
  closeRecordingNotice: vi.fn(async () => {}),
  showRecording: vi.fn(async () => {}),
}));
vi.mock("./clip-files.ts", () => ({
  checkClipAudio: () => "usable",
  writeSidecar: vi.fn(),
  removeSidecar: vi.fn(async () => {}),
  saveClip: (...args: Parameters<typeof worker.completeAudioSegment>) =>
    worker.completeAudioSegment(...args),
  busyClips: new Set<string>(),
  removeClip: vi.fn(async () => true),
  removeStrangersClips: vi.fn(async (sessionId: string, _dir: string, ids: string[]) => {
    await worker.removeAudioSegments(sessionId, ids, "a stranger");
    return true;
  }),
  saveUnsavedClips: vi.fn(async () => 0),
  trackUpload: vi.fn(),
  uploadsLeft: () => null,
  removeSavedClips: vi.fn(async () => {}),
}));

vi.mock("./commands/recording-control.ts", () => ({
  checkStopControl: vi.fn(async () => ({ allowed: true })),
  rememberRecordingControl: () => ({
    record: () => null,
    check: vi.fn(),
    ask: () => true,
    stop: () => {},
  }),
}));

const { stop } = await import("./commands/stop.ts");
const { attachRecordingSession } = await import("./session.ts");
const { getActiveSession, setActiveSession } = await import("./recording.ts");
const { leaveForgottenChannels } = await import("./gateway.ts");
const { DENIED_REASON, REMOVED_REASON, VOICE_LOST_WARNING, voiceLostNotice, voiceRejoinedMessage } =
  await import("./voice-connection.ts");

let gateway: FakeGateway;
let client: Client<true>;
let sessionDir: string;

const connection = () => getVoiceConnection(GUILD);
const until = (check: () => void) => vi.waitFor(check, { timeout: 8_000, interval: 10 });
const ended = () => until(() => expect(worker.finishSessionShutdown).toHaveBeenCalledOnce());

function voiceUp() {
  const current = connection()!;
  current.state = {
    ...current.state,
    status: VoiceConnectionStatus.Ready,
  } as typeof current.state;
}

// The voice connection notices that it is gone.
function voiceDown() {
  const current = connection()!;
  current.state = {
    ...current.state,
    status: VoiceConnectionStatus.Signalling,
  } as typeof current.state;
}

const speakIfThere = (id: string) => connection()?.receiver.speaking.emit("start", id);

beforeEach(async () => {
  vi.clearAllMocks();
  encoders.length = 0;
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  db.getProcessingRun.mockResolvedValue({ notificationChannelId: TEXT });
  db.isRecordingOpen.mockResolvedValue(true);
  db.recordRecordingHeartbeat.mockResolvedValue(true);
  sessionDir = mkdtempSync(path.join(tmpdir(), "libby-gateway-test-"));

  gateway = new FakeGateway();
  gateway.voice.set(ALICE, { channelId: VOICE, sessionId: "a" });
  client = await gateway.connect();
  const channel = client.guilds.cache.get(GUILD)!.channels.cache.get(VOICE) as VoiceBasedChannel;
  attachRecordingSession(client, channel, GUILD, VOICE, "s1", "r1", sessionDir, "c1");
  await until(() =>
    expect(client.guilds.cache.get(GUILD)!.members.me?.voice.channelId).toBe(VOICE),
  );
  voiceUp();
  gateway.joins.length = 0;
});

afterEach(async () => {
  if (connection()) await getActiveSession(GUILD)?.end();
  setActiveSession(GUILD, null);
  client.removeAllListeners();
  await gateway.close();
  rmSync(sessionDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// Moves the clock and the time gone by as a test asks, on top of what passes.
function skewTime() {
  const skew = { clock: 0, passed: 0 };
  const [date, monotonic] = [Date.now, performance.now.bind(performance)];
  vi.spyOn(Date, "now").mockImplementation(() => date() + skew.passed + skew.clock);
  vi.spyOn(performance, "now").mockImplementation(() => monotonic() + skew.passed);
  return skew;
}

// The gateway drops and comes back with a new session, `meanwhile` unseen.
async function newSession(meanwhile: () => void) {
  gateway.drop(false);
  meanwhile();
  await until(() => expect(gateway.identified).toBe(2));
}

describe("a gateway drop that starts a new session", () => {
  it("rejoins for the people of the session, records nothing before, and says what it may have missed", async () => {
    await newSession(() => gateway.voice.delete(BOT));
    await until(() => expect(gateway.joins).toEqual([VOICE]));
    expect(connection()!.state.status).not.toBe(VoiceConnectionStatus.Ready);
    voiceUp();
    await until(() => expect(gateway.posts).toContain(voiceRejoinedMessage(true)));
    expect(getActiveSession(GUILD)?.sessionId).toBe("s1");
  });

  it("keeps trying to post the return message while it records", async () => {
    await newSession(() => gateway.voice.delete(BOT));
    await until(() => expect(gateway.joins).toEqual([VOICE]));
    // The warning is out, so the next message is the return.
    await until(() => expect(gateway.posts).toEqual([VOICE_LOST_WARNING]));
    gateway.failPosts = 1;
    voiceUp();
    await until(() => expect(gateway.failPosts).toBe(0));
    expect(gateway.posts).toEqual([VOICE_LOST_WARNING]);
    expect(connection()!.state.status).toBe(VoiceConnectionStatus.Ready);
    await until(() => expect(gateway.posts).toContain(voiceRejoinedMessage(true)));
  });

  it("ends the session when only someone else is there", async () => {
    await newSession(() => {
      gateway.voice.clear();
      gateway.voice.set(MALLORY, { channelId: VOICE, sessionId: "m" });
    });
    await ended();
    expect(gateway.joins).not.toContain(VOICE);
  });

  it("carries on without a word when Discord still has it in voice", async () => {
    await newSession(() => {});
    await until(() => expect(client.guilds.cache.get(GUILD)!.available).toBe(true));
    // Asks for the same channel once, to be there under the new session.
    await until(() => expect(gateway.joins).toEqual([VOICE]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(connection()!.state.status).toBe(VoiceConnectionStatus.Ready);
    expect(gateway.joins).toEqual([VOICE]);
    expect(gateway.posts).toEqual([]);
  });

  it("says so when voice dropped too, even if it came back before the gateway", async () => {
    await newSession(() => {
      voiceDown();
      voiceUp();
    });
    await until(() => expect(gateway.posts).toEqual([voiceRejoinedMessage(true)]));
    expect(connection()!.state.status).toBe(VoiceConnectionStatus.Ready);
  });

  it("rejoins and says so when Discord has it in another channel", async () => {
    await newSession(() => {
      for (const id of [BOT, ALICE]) {
        gateway.voice.set(id, { channelId: OTHER_VOICE, sessionId: "x" });
      }
    });
    await until(() => expect(gateway.joins).toEqual([OTHER_VOICE]));
    voiceUp();
    await until(() => expect(gateway.posts).toContain(voiceRejoinedMessage(true)));
    expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
  });

  it.each([
    ["while its voice stayed up", () => {}],
    ["after its voice dropped", () => voiceDown()],
  ])("ends the session in another channel with only someone else, %s", async (_how, before) => {
    await newSession(() => {
      before();
      gateway.voice.set(BOT, { channelId: OTHER_VOICE, sessionId: "x" });
      gateway.voice.set(MALLORY, { channelId: OTHER_VOICE, sessionId: "m" });
    });
    await ended();
    expect(gateway.joins).not.toContain(OTHER_VOICE);
  });

  it("ends the session in the same channel with only someone else after voice dropped", async () => {
    await newSession(() => {
      voiceDown();
      voiceUp();
      gateway.voice.delete(ALICE);
      gateway.voice.set(MALLORY, { channelId: VOICE, sessionId: "m" });
    });
    await ended();
  });

  describe("with only someone else there after voice dropped, and the clock set", () => {
    const strangerOnly = () => {
      gateway.voice.delete(ALICE);
      gateway.voice.set(MALLORY, { channelId: VOICE, sessionId: "m" });
    };

    it("back between the loss of the gateway and the return of voice, ends the session", async () => {
      const skew = skewTime();
      const lost = new Promise((resolve) => client.once(Events.ShardReconnecting, resolve));
      gateway.down = true;
      gateway.drop(false);
      await lost;
      skew.clock = -5 * 60_000;
      voiceDown();
      voiceUp();
      strangerOnly();
      gateway.down = false;
      await ended();
    });

    it("forward after voice came back, before the gateway's loss is noticed, ends the session", async () => {
      const skew = skewTime();
      voiceDown();
      voiceUp();
      skew.clock = 5 * 60_000;
      await newSession(strangerOnly);
      await ended();
    });
  });

  describe("with a stranger there, and Libby still listed in voice", () => {
    const speak = (id: string) => connection()!.receiver.speaking.emit("start", id);
    const clipsOf = (id: string) =>
      worker.registerAudioSegment.mock.calls.filter(([, , ref]) => ref.userId === id);
    const alone = () => {
      gateway.voice.delete(ALICE);
      gateway.voice.set(MALLORY, { channelId: VOICE, sessionId: "m" });
    };
    // The bot has handled everything sent so far.
    const heard = async (id: string) =>
      until(() =>
        expect(client.guilds.cache.get(GUILD)!.voiceStates.cache.get(id)?.channelId).toBe(VOICE),
      );
    const renewed = () =>
      new Promise<void>((resolve) => {
        client.on("voiceStateUpdate", (_old, state) => {
          if (state.id === BOT) resolve();
        });
      });

    it.each([
      [
        "a drop noticed after the answer to its request to join again",
        async () => {
          const answered = renewed();
          await newSession(alone);
          await answered;
          voiceDown();
        },
      ],
      [
        "that answer making voice reconnect",
        async () => {
          const answered = renewed().then(voiceDown);
          await newSession(alone);
          await answered;
          await until(() =>
            expect(connection()?.state.status).not.toBe(VoiceConnectionStatus.Ready),
          );
        },
      ],
      [
        "a drop noticed after someone else came, with no answer",
        async () => {
          gateway.answerJoins = false;
          await newSession(alone);
          await heard(MALLORY);
          gateway.move(CAROL, VOICE);
          await heard(CAROL);
          voiceDown();
        },
      ],
      [
        "a drop noticed before any of that",
        async () => {
          gateway.answerJoins = false;
          await newSession(alone);
          await heard(MALLORY);
          voiceDown();
        },
      ],
    ])("records nobody after %s", async (_case, drop) => {
      await drop();
      if (connection()) voiceUp();
      speakIfThere(MALLORY);
      await ended();
      expect(clipsOf(MALLORY)).toEqual([]);
      expect(gateway.posts).not.toContain(voiceRejoinedMessage(true));
    });

    it("keeps their clips if the session ends normally before there was a check", async () => {
      const answered = renewed();
      await newSession(alone);
      await answered;
      speak(MALLORY);
      await getActiveSession(GUILD)!.end();
      expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
      expect(worker.removeAudioSegments).not.toHaveBeenCalled();
    });

    it("records and keeps a new player who joins the group", async () => {
      const answered = renewed();
      await newSession(() => {});
      await answered;
      gateway.move(CAROL, VOICE);
      await heard(CAROL);
      speak(CAROL);
      gateway.move(ALICE, null);
      await until(() =>
        expect(client.guilds.cache.get(GUILD)!.voiceStates.cache.get(ALICE)?.channelId).toBeFalsy(),
      );
      voiceDown();
      voiceUp();
      await until(() => expect(gateway.posts).toContain(voiceRejoinedMessage(true)));
      speak(CAROL);
      await until(() => expect(clipsOf(CAROL)).toHaveLength(2));
      await getActiveSession(GUILD)!.end();
      expect(worker.completeAudioSegment).toHaveBeenCalledTimes(2);
      expect(worker.removeAudioSegments).not.toHaveBeenCalled();
    });
  });

  describe("while someone talks without a pause", () => {
    let talking: ReturnType<typeof setInterval>;
    let says = "before";
    const heard = () => encoders.map((encoder) => Buffer.concat(encoder.input).toString("latin1"));

    beforeEach(async () => {
      says = "before";
      talking = setInterval(() => {
        const { receiver } = connection()!;
        receiver.speaking.onPacket(ALICE);
        receiver.subscriptions.get(ALICE)?.push(Buffer.from(says));
      }, 20);
      await until(() => expect(heard().join()).toContain("before"));
    });
    afterEach(() => clearInterval(talking));

    it("records nothing until one of the session's people is there", async () => {
      await newSession(() => {
        voiceDown();
        voiceUp();
        gateway.voice.delete(ALICE);
      });
      await until(() => expect(worker.completeAudioSegment).toHaveBeenCalledOnce());
      says = "secret";
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(encoders).toHaveLength(1);

      says = "after";
      await new Promise((resolve) => setTimeout(resolve, 50));
      gateway.move(ALICE, VOICE, "a2");
      await until(() => expect(heard()[1]).toContain("after"));
      expect(heard().join()).not.toContain("secret");
    });

    it("goes on in the same clip through a move to another voice server", async () => {
      voiceDown();
      voiceUp();
      says = "after";
      await until(() => expect(heard()[0]).toContain("after"));
      expect(encoders).toHaveLength(1);
    });
  });

  it("keeps no clip of a stranger heard after voice came back before the gateway did", async () => {
    const speak = (id: string) => connection()!.receiver.speaking.emit("start", id);
    const clipOf = (id: string) =>
      worker.registerAudioSegment.mock.calls.find(([, , ref]) => ref.userId === id)![2].segmentId;
    const saved = () => worker.completeAudioSegment.mock.calls.map(([, , , ref]) => ref.segmentId);
    speak(ALICE);
    connection()!.receiver.subscriptions.get(ALICE)!.destroy();
    await until(() => expect(saved()).toEqual([clipOf(ALICE)]));
    gateway.down = true;
    await newSession(() => {
      voiceDown();
      voiceUp();
      gateway.voice.delete(ALICE);
      gateway.voice.set(MALLORY, { channelId: VOICE, sessionId: "m" });
      speak(MALLORY);
      gateway.down = false;
    });
    await ended();
    expect(saved()).toEqual([clipOf(ALICE)]);
    expect(worker.removeAudioSegments).toHaveBeenCalledWith(
      "s1",
      [clipOf(MALLORY)],
      expect.any(String),
    );
  });

  it("takes the old session's late leave for an outage though someone muted the bot first", async () => {
    const old = gateway.sessionId;
    gateway.answerJoins = false;
    await newSession(() => {});
    await until(() => expect(gateway.joins).toEqual([VOICE]));
    gateway.move(BOT, VOICE, old);
    gateway.answerJoins = true;
    gateway.move(BOT, null, old);
    await until(() => expect(gateway.joins).toEqual([VOICE, VOICE]));
    voiceUp();
    await until(() => expect(gateway.posts).toContain(voiceRejoinedMessage(true)));
    expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
  });

  it("gives the old session one minute in all, however many new ones begin", async () => {
    const old = gateway.sessionId;
    gateway.answerJoins = false;
    const skew = skewTime();
    await newSession(() => {});
    await until(() => expect(gateway.joins).toEqual([VOICE]));
    skew.passed = 40_000;
    gateway.drop(false);
    await until(() => expect(gateway.identified).toBe(3));
    await until(() => expect(gateway.joins).toEqual([VOICE, VOICE]));
    skew.passed = 60_000;
    gateway.move(BOT, null, old);
    await ended();
  });

  it("ends the session when someone disconnects it after it was still listed", async () => {
    await newSession(() => {});
    await until(() => expect(gateway.joins).toEqual([VOICE]));
    gateway.move(BOT, null, gateway.sessionId);
    await ended();
    // Left, and not back.
    await until(() => expect(gateway.joins).toEqual([VOICE, null]));
    await until(() => expect(gateway.posts).toContain(voiceLostNotice(REMOVED_REASON)));
  });

  it("takes a leave from the old session for a removal once a minute has passed", async () => {
    const old = gateway.sessionId;
    gateway.answerJoins = false;
    await newSession(() => {});
    await until(() => expect(gateway.joins).toEqual([VOICE]));
    skewTime().passed = 60_000;
    gateway.move(BOT, null, old);
    await ended();
    // Left, and not back.
    await until(() => expect(gateway.joins).toEqual([VOICE, null]));
  });

  it("ends the session when it was removed from the server", async () => {
    await newSession(() => (gateway.member = false));
    await ended();
    expect(gateway.joins).not.toContain(VOICE);
    expect(connection()).toBeUndefined();
  });

  it("ends the session when it may no longer join the channel", async () => {
    await newSession(() => {
      gateway.voice.delete(BOT);
      gateway.permissions = String(1n << 10n); // View Channel only
    });
    await ended();
    expect(gateway.joins).not.toContain(VOICE);
    await until(() => expect(gateway.posts).toContain(voiceLostNotice(DENIED_REASON)));
  });

  it("takes the old session's late leave for an outage, not a removal", async () => {
    const old = gateway.sessionId;
    gateway.answerJoins = false;
    await newSession(() => {});
    await until(() => expect(gateway.joins).toEqual([VOICE]));
    gateway.answerJoins = true;
    gateway.move(BOT, null, old);
    await until(() => expect(gateway.joins).toEqual([VOICE, VOICE]));
    voiceUp();
    await until(() => expect(gateway.posts).toContain(voiceRejoinedMessage(true)));
    expect(worker.beginSessionShutdown).not.toHaveBeenCalled();
  });

  it("ends the session on a removal after it joined again with the same voice session", async () => {
    const old = gateway.sessionId;
    gateway.answerJoins = false;
    await newSession(() => {});
    await until(() => expect(gateway.joins).toEqual([VOICE]));
    gateway.move(BOT, null, old);
    await until(() => expect(gateway.joins).toEqual([VOICE, VOICE]));
    gateway.move(BOT, VOICE, old);
    voiceUp();
    await until(() => expect(gateway.posts).toContain(voiceRejoinedMessage(true)));
    gateway.move(BOT, null, old);
    await ended();
    await until(() => expect(gateway.posts).toContain(voiceLostNotice(REMOVED_REASON)));
  });
});

describe("a gateway drop that resumes", () => {
  it("ends the session when someone disconnected it meanwhile", async () => {
    gateway.drop();
    voiceDown();
    gateway.move(BOT, null, gateway.sessionId);
    await ended();
    expect(gateway.identified).toBe(1);
    expect(gateway.joins).not.toContain(VOICE);
    await until(() => expect(gateway.posts).toContain(voiceLostNotice(REMOVED_REASON)));
  });

  it("carries out a /stop sent meanwhile, though it can't be answered", async () => {
    const handled = new Promise<void>((resolve, reject) => {
      client.on("interactionCreate", (interaction) => {
        if (interaction.isChatInputCommand()) stop.handler(interaction).then(resolve, reject);
      });
    });
    gateway.drop();
    gateway.command("stop", ALICE);
    await handled;
    await ended();
    expect(gateway.identified).toBe(1);
  });

  it("ends the session on a disconnect that names some other session, without a gateway drop", async () => {
    gateway.move(BOT, VOICE, "a-voice-session");
    gateway.move(BOT, null, "a-voice-session");
    await ended();
    expect(gateway.joins).not.toContain(VOICE);
  });

  it("ends the session when someone disconnects it while nothing is wrong", async () => {
    gateway.move(BOT, null, gateway.sessionId);
    await ended();
    expect(gateway.posts).not.toContain(VOICE_LOST_WARNING);
  });
});

describe("leaving voice for a session that ended while the gateway was down", () => {
  it.each([
    ["resumes", true],
    ["starts a new session", false],
  ])("leaves once the gateway %s", async (_how, resumable) => {
    leaveForgottenChannels(client);
    gateway.resumable = resumable;
    gateway.down = true;
    gateway.drop();
    await until(() => expect(client.ws.shards.get(0)!.status).not.toBe(0));
    await getActiveSession(GUILD)!.end();
    expect(gateway.joins).toEqual([]);
    gateway.down = false;
    await until(() => expect(gateway.joins).toEqual([null]));
  });

  it("stays where a session is recording", async () => {
    leaveForgottenChannels(client);
    gateway.drop();
    const resumed = new Promise((resolve) => client.once("shardResume", resolve));
    await resumed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(gateway.joins).toEqual([]);
  });
});
