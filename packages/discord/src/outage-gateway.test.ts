// The network goes away under a live session, and the gateway and the database
// with it: the real discord.js client, recorder, clip files, recovery and pass
// of unsaved-clips.ts, around a local gateway and a small database. The voice
// server is not real: a test says when the voice connection is up.
import { EventEmitter } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { getVoiceConnection, VoiceConnectionStatus } from "@discordjs/voice";
import type { Client, VoiceBasedChannel } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SharedMoment } from "./time-passed.ts";
import {
  database,
  fakeDb,
  fakeWorker,
  OTHER_CAMPAIGN,
  resetDatabase,
} from "./testing/fake-database.ts";
import { breakFolder, broken } from "./testing/broken-folder.ts";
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
import { settle } from "./testing/fake-voice.ts";

const SESSION = "session-1";
const RUN = "run-1";

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });
// While the disk is slow, a flush in the background doesn't end, and one that
// everything else would have to wait for is counted.
const disk = vi.hoisted(() => ({ slow: false, heldUp: 0, flushes: [] as (() => void)[] }));
vi.mock("node:fs", async (importOriginal) => {
  const { breakableSync } = await import("./testing/broken-folder.ts");
  const actual = breakableSync(await importOriginal<typeof import("node:fs")>());
  const waits = () => void (disk.slow && disk.heldUp++);
  return {
    ...actual,
    fsyncSync: (...args: Parameters<typeof actual.fsyncSync>) => {
      waits();
      actual.fsyncSync(...args);
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      const [, , options] = args;
      if (options && typeof options === "object" && options.flush) waits();
      actual.writeFileSync(...args);
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const { breakableAsync } = await import("./testing/broken-folder.ts");
  const actual = breakableAsync(await importOriginal<typeof import("node:fs/promises")>());
  const open = async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    const sync = handle.sync.bind(handle);
    handle.sync = () => {
      if (!disk.slow) return sync();
      return new Promise<void>((resolve) => disk.flushes.push(resolve));
    };
    return handle;
  };
  return { ...actual, open };
});
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...(await import("../../db/src/stored-error.ts")),
  ...fakeDb,
  canManageCampaign: (await importOriginal<typeof import("@rainbot/db")>()).canManageCampaign,
}));
vi.mock("@rainbot/worker", () => fakeWorker);
vi.mock("./env.ts", () => ({
  EMPTY_CHANNEL_GRACE_MS: 120_000,
  WEB_URL: "https://libby.example/",
}));
vi.mock("./recording-notice.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./recording-notice.ts")>()),
  closeRecordingNotice: async () => true,
}));
vi.mock("prism-media", async () => {
  const { FakeOpusDecoder } = await import("./testing/fake-voice.ts");
  return { default: { opus: { Decoder: FakeOpusDecoder } } };
});
vi.mock("./clip-encoder.ts", async (importOriginal) => {
  const { FakeClipEncoder } = await import("./testing/fake-voice.ts");
  return {
    ...(await importOriginal<typeof import("./clip-encoder.ts")>()),
    spawnClipEncoder: (file: string) => {
      writeFileSync(file, Buffer.alloc(2048));
      return new FakeClipEncoder(file);
    },
  };
});

const { ENDED_REPLIES, start } = await import("./commands/start.ts");
const { stop } = await import("./commands/stop.ts");
const { isGatewayUp, watchGatewayGone } = await import("./gateway.ts");
const { createProcessShutdown } = await import("./session-shutdown.ts");
const { beginRecovery, endRecovery } = await import("./pending-recovery.ts");
const { loadRecordingControl } = await import("./commands/recording-control.ts");
const { attachRecordingSession } = await import("./session.ts");
const { busyClips, forgetUnwrittenSidecars } = await import("./clip-files.ts");
const { readStopAskers, readStopMark } = await import("./stop-mark.ts");
const { readRemovedClips } = await import("./removed-clips.ts");
const { readStrangerNote } = await import("./stranger-clips.ts");
const { otherSessionDir } = await import("./recordings-dir.ts");
const { recoverSessions } = await import("./recovery.ts");
const { listEarlierPeople, listStrangersClips } = await import("./session-people.ts");
const { unsureMessage } = await import("./recovery-notice.ts");
const { forgetOwnLeaves, restartedMessage } = await import("./voice-connection.ts");
const { isSilent, lookAtDisks, untilAnswering } = await import("./disk.ts");
const { findRecordingsDir } = await import("./folder-choice.ts");
const { StartAttempt, StartEndedError } = await import("./start-attempt.ts");
const { retryUnsavedClips } = await import("./unsaved-clips.ts");
const {
  closedSessions,
  getActiveSession,
  getActiveSessions,
  getEndings,
  getUnfinishedShutdowns,
  removeUnfinishedShutdown,
  setActiveSession,
} = await import("./recording.ts");

let gateway: FakeGateway;
let client: Client<true>;
let root: string;
let sessionDir: string;

const connection = () => getVoiceConnection(GUILD);
const isInVoice = (id: string) =>
  client.guilds.cache.get(GUILD)!.voiceStates.cache.get(id)?.channelId === VOICE;

function setVoice(status: VoiceConnectionStatus.Ready | VoiceConnectionStatus.Signalling) {
  const current = connection()!;
  current.state = { ...current.state, status } as typeof current.state;
}

const realNow = performance.now.bind(performance);
// Makes the bot's measure of passed time follow its timers, set forward by `ms`.
function followTimers(ms = 0) {
  const offset = performance.now() - Date.now() + ms;
  vi.spyOn(performance, "now").mockImplementation(() => Date.now() + offset);
}

// The counters that go on whatever the clock says, `ms` further.
function countersOn(ms: number) {
  const now = process.hrtime.bigint() + BigInt(ms) * 1_000_000n;
  vi.spyOn(process.hrtime, "bigint").mockReturnValue(now);
}

// The bot's clock runs ten times as fast as the sockets and the disk, which are
// real, as is the client's wait before it reconnects.
async function until(check: () => boolean, stepMs = 50): Promise<void> {
  const deadline = realNow() + 8_000;
  while (!check() && realNow() < deadline) {
    await vi.advanceTimersByTimeAsync(stepMs);
    await sleep(5);
  }
  expect(check()).toBe(true);
}

// Waits for uploads with the bot's clock standing still, so that a gateway that
// is down doesn't come back meanwhile.
async function stored(clips: number): Promise<void> {
  const deadline = realNow() + 8_000;
  while (database.queued.length < clips && realNow() < deadline) await sleep(5);
  expect(database.queued).toHaveLength(clips);
}

async function finish<T>(work: Promise<T>, stepMs?: number): Promise<T> {
  let done = false;
  void work.then(
    () => (done = true),
    () => (done = true),
  );
  await until(() => done, stepMs);
  return work;
}

// Someone says something and falls silent, over the voice connection there is.
async function say(id: string) {
  const { receiver } = connection()!;
  const stream = new Readable({ objectMode: true, read() {} });
  vi.spyOn(receiver, "subscribe").mockReturnValue(stream as never);
  receiver.speaking.emit("start", id);
  stream.push(Buffer.alloc(4096, "speech"));
  stream.push(null);
  await settle();
  await vi.advanceTimersByTimeAsync(1_000);
}

const spoken = (status: string) =>
  [...database.rows.values()].filter((row) => row.audioStatus === status).map((row) => row.userId);

beforeEach(async () => {
  forgetOwnLeaves();
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  resetDatabase();
  root = await mkdtemp(path.join(tmpdir(), "outage-gateway-test-"));
  vi.stubEnv("RECORDINGS_DIR", root);
  sessionDir = path.join(root, GUILD, SESSION);
  gateway = new FakeGateway();
  gateway.voice.set(ALICE, { channelId: VOICE, sessionId: "a" });
  client = await gateway.connect();
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  const startedAt = new Date();
  database.members = [ALICE];
  database.session = {
    id: SESSION,
    campaignId: "campaign-1",
    campaignName: "The Sunken Library",
    channelId: VOICE,
    sessionDir,
    runId: RUN,
    status: "recording",
    startedAt,
    lastHeartbeatAt: startedAt,
    voiceLostAt: null,
  };
  const channel = client.guilds.cache.get(GUILD)!.channels.cache.get(VOICE) as VoiceBasedChannel;
  attachRecordingSession(
    client,
    channel,
    GUILD,
    VOICE,
    SESSION,
    RUN,
    sessionDir,
    "campaign-1",
    null,
    startedAt,
    await loadRecordingControl("campaign-1"),
  );
  await until(() => client.guilds.cache.get(GUILD)!.members.me?.voice.channelId === VOICE);
  setVoice(VoiceConnectionStatus.Ready);
  gateway.joins.length = 0;
});

afterEach(async () => {
  database.down = false;
  database.slowMs = 0;
  const session = getActiveSession(GUILD);
  if (session) await finish(session.end());
  restartProcess();
  vi.useRealTimers();
  client.removeAllListeners();
  await gateway.close();
  await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// What a process that dies forgets.
function restartProcess() {
  for (const shutdown of getUnfinishedShutdowns()) removeUnfinishedShutdown(GUILD, shutdown);
  setActiveSession(GUILD, null);
  busyClips.clear();
  closedSessions.clear();
  forgetUnwrittenSidecars(sessionDir);
}

// Voice is back before the gateway, so whoever is there gets recorded.
async function cutTheNetwork(meanwhile: () => void) {
  await say(ALICE);
  await until(() => database.queued.length === 1);
  database.down = true;
  await say(ALICE);
  gateway.drop(false);
  setVoice(VoiceConnectionStatus.Signalling);
  setVoice(VoiceConnectionStatus.Ready);
  meanwhile();
}

// Fails to answer, as it isn't a real Discord.
async function runStop(userId = ALICE, stepMs?: number) {
  const handled = new Promise<void>((resolve, reject) => {
    client.once("interactionCreate", (interaction) => {
      if (interaction.isChatInputCommand()) stop.handler(interaction).then(resolve, reject);
    });
  });
  gateway.command("stop", userId);
  await finish(handled, stepMs);
}

function startCommand(userId: string, campaignId: string | null, channelId = TEXT) {
  return {
    guildId: GUILD,
    channelId,
    client,
    guild: client.guilds.cache.get(GUILD),
    user: { id: userId },
    options: { getString: () => campaignId },
    commandName: "start",
    reply: vi.fn(async () => {}),
    deferReply: vi.fn(async () => {}),
    editReply: vi.fn(async (_: unknown) => {}),
    followUp: vi.fn(async (_: { content?: string }) => ({ id: "public" })),
    deleteReply: vi.fn(async () => {}),
  };
}
type Command = ReturnType<typeof startCommand>;
const reply = (one: Command) => {
  const said = one.editReply.mock.lastCall![0];
  return (said as { content?: string }).content ?? said;
};
const publicly = (one: Command) => one.followUp.mock.calls.map(([{ content }]) => content);

// Long enough for every retry of a post.
async function wait() {
  for (let i = 0; i < 40; i++) {
    await vi.advanceTimersByTimeAsync(5_000);
    await sleep(2);
  }
}

const clearedAway = async () => (await readdir(path.join(root, GUILD))).length === 0;

describe("a /start that still waits when someone disconnects Libby from another one's recording", () => {
  // discord.js tells the voice adapter first, which ends the recording, and only
  // then everyone else.
  it.each([
    ["with nothing to recover", false],
    ["while recovery still has something to do", true],
  ])("ends too, %s, and a later one doesn't", async (_when, recovering) => {
    gateway.move(BOT, VOICE, "a-voice-session");
    await until(() => isInVoice(BOT));
    if (recovering) beginRecovery(client);
    const channel = client.guilds.cache.get(GUILD)!.channels.cache.get(VOICE) as VoiceBasedChannel;
    const waiting = new StartAttempt(client, GUILD, channel, async () => {});
    try {
      expect(() => waiting.check()).not.toThrow();
      gateway.move(BOT, null, "a-voice-session");
      await until(() => !isInVoice(BOT));
      expect(getActiveSession(GUILD)).toBeNull();
      expect(() => waiting.check()).toThrow(new StartEndedError("removed"));
      const later = new StartAttempt(client, GUILD, channel, async () => {});
      expect(() => later.check()).not.toThrow();
      later.close();
    } finally {
      waiting.close();
      endRecovery(GUILD);
    }
  });
});

it("lets a /start that waits go on when the recording of another ends without a removal", async () => {
  const channel = client.guilds.cache.get(GUILD)!.channels.cache.get(VOICE) as VoiceBasedChannel;
  const waiting = new StartAttempt(client, GUILD, channel, async () => {});
  try {
    connection()!.destroy();
    expect(getActiveSession(GUILD)).toBeNull();
    expect(() => waiting.check()).not.toThrow();
  } finally {
    waiting.close();
  }
});

describe("a recording that ended while the database was down, and a restart before it is back", () => {
  // Every try to close the session fails, and then the process dies.
  async function restartInOutage() {
    await until(() => getUnfinishedShutdowns().length > 0);
    await finish(Promise.allSettled(getUnfinishedShutdowns().map((close) => close())));
    expect(database.status).toBe("recording");
    restartProcess();
    gateway.joins.length = 0;
    const { retries } = await finish(
      recoverSessions(client, { recordingsDir: root, retryDelaysMs: [1_000, 1_000] }),
    );
    database.down = false;
    await finish(retries);
  }

  async function staysClosed() {
    expect(getActiveSession(GUILD)).toBeNull();
    expect(gateway.joins).not.toContain(VOICE);
    expect(database.status).toBe("transcribing");
    expect(await clearedAway()).toBe(true);
  }

  it("isn't resumed after /stop, though the players are still there", async () => {
    await say(ALICE);
    await until(() => database.queued.length === 1);
    database.down = true;
    await runStop();
    expect(isInVoice(ALICE)).toBe(true);

    await restartInOutage();
    await staysClosed();
    expect(database.queued).toEqual([ALICE]);
  });

  // Clips are kept whatever their time says, so none may begin after a stop.
  it("keeps what was said before /stop, and nothing from after it, though the clock was set back", async () => {
    database.down = true;
    await say(ALICE);
    const { receiver } = connection()!;
    await runStop();
    const clips = await readdir(path.join(sessionDir, "clips"));
    expect(clips.filter((file) => file.endsWith(".ogg"))).toHaveLength(1);

    vi.setSystemTime(Date.now() - 60 * 60_000);
    receiver.speaking.emit("start", CAROL);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await readdir(path.join(sessionDir, "clips"))).toEqual(clips);
    await restartInOutage();
    await staysClosed();
    expect(database.queued).toEqual([ALICE]);
  });

  it.each([
    ["/stop", () => runStop()],
    [
      "a removal from voice",
      async () => {
        // Discord still shows her in voice, as after a crash.
        gateway.move(BOT, VOICE, "a-voice-session");
        await until(() => isInVoice(BOT));
        // Later than Discord may still clear away her place from before.
        await vi.advanceTimersByTimeAsync(120_000);
        gateway.move(BOT, null, "a-voice-session");
        await until(() => !isInVoice(BOT));
      },
    ],
  ])("isn't resumed after %s while recovery waits for the database", async (_way, stopIt) => {
    // The bot restarts in the middle of the recording.
    await finish(getActiveSession(GUILD)!.suspend());
    restartProcess();
    expect(await readdir(sessionDir)).not.toContain("stopped.json");
    expect(database.status).toBe("recording");
    gateway.joins.length = 0;
    database.down = true;
    const waiting = await finish(
      recoverSessions(client, { recordingsDir: root, retryDelaysMs: [3_600_000] }),
    );
    await stopIt();
    expect(getActiveSession(GUILD)).toBeNull();

    // And another one, before the database is back.
    endRecovery(GUILD);
    void waiting.retries;
    database.down = false;
    const { retries } = await finish(recoverSessions(client, { recordingsDir: root }));
    await finish(retries);
    await staysClosed();
  });

  it.each([
    ["nobody had spoken", false, () => []],
    [
      "the list of removed clips could not be written",
      true,
      () => [sessionDir, otherSessionDir(sessionDir)!],
    ],
    ["only the other recordings folder took that list", true, () => [sessionDir]],
  ])("doesn't go back to the strangers it ended among, when %s", async (_case, spoke, refusing) => {
    const inTheWay = refusing().map((dir) => path.join(dir, "removed-clips.json.tmp"));
    for (const directory of inTheWay) await mkdir(directory, { recursive: true });
    database.down = true;
    gateway.drop(false);
    gateway.voice.clear();
    gateway.voice.set(MALLORY, { channelId: VOICE, sessionId: "m" });
    setVoice(VoiceConnectionStatus.Signalling);
    setVoice(VoiceConnectionStatus.Ready);
    if (spoke) await say(MALLORY);
    await until(() => getUnfinishedShutdowns().length > 0);
    if (inTheWay.length === 1) expect(readRemovedClips(sessionDir)).toHaveLength(1);
    else expect(readRemovedClips(sessionDir)).toBeNull();
    await until(() => isInVoice(MALLORY));

    for (const directory of inTheWay) await rm(directory, { recursive: true });
    await restartInOutage();
    await staysClosed();
    expect(database.queued).toEqual([]);
  });
});

describe("a /stop during a recording from someone Libby can't check", () => {
  const STOPPED = expect.stringMatching(
    /^Recording stopped\. The session lasted \d+[sm]\. The recap will be posted here when it's ready\.$/,
  );
  const isRecording = () => getActiveSession(GUILD)?.sessionId === SESSION;

  // Carol joined the campaign after Libby last asked.
  async function askInOutage() {
    await say(ALICE);
    await until(() => database.queued.length === 1);
    database.down = true;
    await runStop(CAROL);
    expect(isRecording()).toBe(true);
  }

  async function restart() {
    await finish(getActiveSession(GUILD)!.suspend());
    restartProcess();
    endRecovery(GUILD);
    gateway.joins.length = 0;
  }
  const recover = async (retryDelaysMs = [1_000, 1_000]) =>
    finish(recoverSessions(client, { recordingsDir: root, retryDelaysMs }));

  it.each([
    ["at once", () => {}],
    ["on the third try", () => (gateway.failPosts = 2)],
    ["at once, but its answer is lost", () => (gateway.loseAnswers = 1)],
  ])(
    "stops it once the database is back, and says so once: Discord takes it %s",
    async (_, set) => {
      await askInOutage();
      await say(ALICE);
      database.members = [ALICE, CAROL];
      set();
      database.down = false;
      await until(() => !isRecording());
      await until(() => database.status === "transcribing");
      // The disk is real, and wait() alone could outrun the bot's reading of it.
      await until(() => /recap/.test(gateway.posts[0] ?? ""));
      await wait();
      expect(gateway.posts).toEqual([STOPPED]);
      expect(database.queued).toEqual([ALICE, ALICE]);
      expect(await clearedAway()).toBe(true);
    },
  );

  it("records on when they may not, whatever they become later", async () => {
    await askInOutage();
    expect(await readdir(sessionDir)).toContain("stop-asked.json");
    database.down = false;
    await wait();
    expect(await readdir(sessionDir)).not.toContain("stop-asked.json");
    database.members = [ALICE, CAROL];
    await wait();
    expect(isRecording()).toBe(true);
    expect(gateway.posts).toEqual([]);
  });

  it.each([
    ["before", false],
    ["after", true],
  ])("doesn't resume it when the database is back only %s a restart", async (_order, after) => {
    await askInOutage();
    await restart();
    database.members = [ALICE, CAROL];
    if (!after) database.down = false;
    const { retries } = await recover();
    expect(isRecording()).toBe(false);
    database.down = false;
    await finish(retries);
    await wait();
    expect(isRecording()).toBe(false);
    expect(gateway.joins).not.toContain(VOICE);
    expect(database.status).toBe("transcribing");
    expect(gateway.posts).toEqual([
      "Recording stopped. The recap will be posted here when it's ready.",
    ]);
    expect(await clearedAway()).toBe(true);
  });

  it("resumes it after a restart when they may not stop it", async () => {
    await askInOutage();
    await restart();
    database.down = false;
    await finish((await recover()).retries);
    expect(isRecording()).toBe(true);
    expect(await readdir(sessionDir)).not.toContain("stop-asked.json");
    expect(gateway.posts).toEqual([]);
  });
});

describe("a /stop while the disk is slow", () => {
  afterEach(() => {
    disk.slow = false;
    for (const end of disk.flushes) end();
  });

  it("doesn't wait for it, and neither does anybody else", async () => {
    await say(ALICE);
    await stored(1);
    Object.assign(disk, { slow: true, heldUp: 0, flushes: [] });
    for (let i = 0; i < 4; i++) await runStop(MALLORY);
    expect(getActiveSession(GUILD)?.sessionId).toBe(SESSION);
    expect(readStopAskers(sessionDir)).toEqual([]);
    await runStop(ALICE);
    expect(getActiveSession(GUILD)).toBeNull();
    expect(connection()).toBeUndefined();
    expect(disk.flushes).not.toEqual([]);
    expect(disk.heldUp).toBe(0);
  });
});

describe("a /stop that is still being checked when the process ends", () => {
  const isRecording = () => getActiveSession(GUILD)?.sessionId === SESSION;

  // The database is silent, and less than 3 seconds pass.
  async function askJustBefore(userId: string) {
    await say(ALICE);
    await stored(1);
    database.slowMs = 60 * 60_000;
    const received = new Promise<void>((resolve) => {
      client.once("interactionCreate", (interaction) => {
        if (interaction.isChatInputCommand()) void stop.handler(interaction).catch(() => {});
        resolve();
      });
    });
    gateway.command("stop", userId);
    await received;
  }

  it("isn't forgotten by a deploy, nor by a crash", async () => {
    database.members = [ALICE, CAROL];
    await askJustBefore(CAROL);
    // All that a crash now would leave.
    expect(readStopAskers(sessionDir)).toEqual([CAROL]);
    await finish(getActiveSession(GUILD)!.suspend());
    expect(readStopAskers(sessionDir)).toEqual([CAROL]);
    expect(readStopMark(sessionDir)).toBeNull();

    restartProcess();
    gateway.joins.length = 0;
    database.slowMs = 0;
    await finish((await finish(recoverSessions(client, { recordingsDir: root }))).retries);
    expect(isRecording()).toBe(false);
    expect(gateway.joins).not.toContain(VOICE);
    expect(database.status).toBe("transcribing");
    await wait();
    expect(gateway.joins).not.toContain(VOICE);
    expect(database.queued).toEqual([ALICE]);
  });

  it("doesn't keep her out of voice when they may not stop it", async () => {
    await askJustBefore(MALLORY);
    expect(readStopAskers(sessionDir)).toEqual([MALLORY]);
    await finish(getActiveSession(GUILD)!.suspend());
    restartProcess();
    gateway.joins.length = 0;
    database.slowMs = 0;
    await finish((await finish(recoverSessions(client, { recordingsDir: root }))).retries);
    expect(isRecording()).toBe(true);
    await until(() => gateway.joins.includes(VOICE));
    expect(readStopAskers(sessionDir)).toEqual([]);
  });
});

// Every query gets its answer, only later than someone waits for it.
describe.each([4_000, 6_000, 10_000])("a database that takes %i ms to answer", (ms) => {
  // Many answers in a row take their time.
  const STEP = 500;
  const isRecording = () => getActiveSession(GUILD)?.sessionId === SESSION;

  // Records on for minutes, with nobody asking for anything.
  async function longer() {
    for (let i = 0; i < 3; i++) await wait();
  }

  async function restartSlowly() {
    await say(ALICE);
    await until(() => database.queued.length === 1);
    await finish(getActiveSession(GUILD)!.suspend());
    restartProcess();
    endRecovery(GUILD);
    gateway.joins.length = 0;
    database.slowMs = ms;
  }

  it("stops for a player it hadn't read yet after a restart", async () => {
    await restartSlowly();
    const { retries } = await finish(recoverSessions(client, { recordingsDir: root }), STEP);
    await finish(retries, STEP);
    expect(isRecording()).toBe(true);
    await runStop(ALICE, STEP);
    await until(() => !isRecording(), STEP);
    await until(() => database.status === "transcribing", STEP);
    await longer();
    expect(getUnfinishedShutdowns()).toEqual([]);
    expect(await clearedAway()).toBe(true);
  });

  it("stops for a player who joined after the last answer", async () => {
    database.members = [ALICE, CAROL];
    database.slowMs = ms;
    await runStop(CAROL, STEP);
    await until(() => !isRecording(), STEP);
    await until(() => database.status === "transcribing", STEP);
  });

  it("goes back to recording though an outsider used /stop meanwhile", async () => {
    await restartSlowly();
    database.down = true;
    const { retries } = await finish(
      recoverSessions(client, { recordingsDir: root, retryDelaysMs: [5_000, 30_000, 30_000] }),
      STEP,
    );
    await runStop(MALLORY, STEP);
    database.down = false;
    await finish(retries, STEP);
    expect(isRecording()).toBe(true);
    setVoice(VoiceConnectionStatus.Ready);
    await longer();
    expect(isRecording()).toBe(true);
    expect(database.status).toBe("recording");
    expect(gateway.posts).toEqual([
      expect.stringMatching(/is back and recording \*\*The Sunken Library\*\* again/),
    ]);
  });
});

describe("the gateway and the database gone together, voice back first", () => {
  describe("with only a stranger there by then", () => {
    beforeEach(async () => {
      await cutTheNetwork(() => {
        gateway.voice.clear();
        gateway.voice.set(MALLORY, { channelId: VOICE, sessionId: "m" });
      });
      await say(MALLORY);
      const clips = (await readdir(path.join(sessionDir, "clips"))).filter((f) =>
        f.endsWith(".ogg"),
      );
      expect(clips).toHaveLength(2);
      await until(() => getUnfinishedShutdowns().length > 0);
      // Every try while the database is down fails.
      await finish(Promise.allSettled(getUnfinishedShutdowns().map((close) => close())));
      expect(database.status).toBe("recording");
    });

    async function onlyAliceIsLeft() {
      expect(database.queued).toEqual([ALICE, ALICE]);
      expect(spoken("ready")).toEqual([ALICE, ALICE]);
      expect(spoken("recording")).toEqual([]);
      expect(database.status).toBe("transcribing");
      expect(await clearedAway()).toBe(true);
      expect(getActiveSession(GUILD)).toBeNull();
      expect(gateway.joins).not.toContain(VOICE);
    }

    it("saves the session's own clips in the next pass, and not the stranger's", async () => {
      await finish(retryUnsavedClips(root));
      expect(database.queued).toEqual([ALICE]);
      database.down = false;
      await finish(retryUnsavedClips(root));
      await onlyAliceIsLeft();
      await finish(retryUnsavedClips(root));
      await onlyAliceIsLeft();
    });

    it("does the same after a restart, without going back to the stranger", async () => {
      restartProcess();
      database.down = false;
      await until(() => isInVoice(MALLORY));
      const { retries } = await finish(recoverSessions(client, { recordingsDir: root }));
      await finish(retries);
      await onlyAliceIsLeft();
      await finish(retryUnsavedClips(root));
      await onlyAliceIsLeft();
    });

    it("does the same after a restart that finds the list of them empty", async () => {
      await writeFile(path.join(sessionDir, "removed-clips.json"), "");
      restartProcess();
      database.down = false;
      await until(() => isInVoice(MALLORY));
      const { retries } = await finish(recoverSessions(client, { recordingsDir: root }));
      await finish(retries);
      expect(database.queued).toEqual([ALICE, ALICE]);
      expect(database.status).toBe("transcribing");
      expect(getActiveSession(GUILD)).toBeNull();
      expect(gateway.joins).not.toContain(VOICE);
      expect(await clearedAway()).toBe(true);
    });

    it("does the same when the restart comes before the database", async () => {
      restartProcess();
      await until(() => isInVoice(MALLORY));
      const { retries } = await finish(
        recoverSessions(client, { recordingsDir: root, retryDelaysMs: [1_000] }),
      );
      await vi.advanceTimersByTimeAsync(3_000);
      expect(database.queued).toEqual([ALICE]);
      database.down = false;
      await finish(retries);
      await onlyAliceIsLeft();
    });
  });

  it("removes a stranger's clip that was stored already, though the process died before", async () => {
    await say(ALICE);
    await stored(1);
    gateway.drop(false);
    gateway.voice.clear();
    gateway.voice.set(MALLORY, { channelId: VOICE, sessionId: "m" });
    setVoice(VoiceConnectionStatus.Signalling);
    setVoice(VoiceConnectionStatus.Ready);
    await say(MALLORY);
    await stored(2);
    expect(spoken("ready")).toEqual([ALICE, MALLORY]);
    database.down = true;
    await until(() => getUnfinishedShutdowns().length > 0);
    await finish(Promise.allSettled(getUnfinishedShutdowns().map((close) => close())));

    restartProcess();
    database.down = false;
    await until(() => isInVoice(MALLORY));
    const { retries } = await finish(recoverSessions(client, { recordingsDir: root }));
    await finish(retries);
    expect(spoken("ready")).toEqual([ALICE]);
    expect(spoken("discarded")).toEqual([MALLORY]);
    expect(database.status).toBe("transcribing");
    expect(getActiveSession(GUILD)).toBeNull();
    expect(await clearedAway()).toBe(true);
  });

  describe("a process that ended before it could check who was heard", () => {
    const NOTE = "stranger-clips.json";

    // Voice is back before the gateway, and the process dies before that is.
    async function hearMallory(databaseDown = false) {
      await say(ALICE);
      await stored(1);
      database.down = databaseDown;
      gateway.down = true;
      gateway.drop(false);
      await until(() => !isGatewayUp(client.guilds.cache.get(GUILD)));
      setVoice(VoiceConnectionStatus.Signalling);
      setVoice(VoiceConnectionStatus.Ready);
      await say(MALLORY);
    }
    async function restartWith(...there: string[]) {
      return restartTrying([1_000, 1_000, 1_000], there);
    }
    async function restartTrying(retryDelaysMs: number[], there: string[]) {
      await finish(getActiveSession(GUILD)!.suspend(), 1_000);
      restartProcess();
      client.removeAllListeners();
      await client.destroy();
      gateway.voice.clear();
      for (const id of there) gateway.voice.set(id, { channelId: VOICE, sessionId: id });
      gateway.down = false;
      database.down = false;
      client = await gateway.connect();
      gateway.joins.length = 0;
      await until(() => there.every(isInVoice));
      return finish(recoverSessions(client, { recordingsDir: root, retryDelaysMs }));
    }

    it.each([
      ["in the database", false],
      ["only on disk", true],
    ])("doesn't go back to a stranger whose clip is %s", async (_where, databaseDown) => {
      await hearMallory(databaseDown);
      if (!databaseDown) await stored(2);
      expect(database.rows.size).toBe(databaseDown ? 1 : 2);
      const { retries } = await restartWith(MALLORY);
      await finish(retries);
      expect(gateway.joins).not.toContain(VOICE);
      expect(getActiveSession(GUILD)).toBeNull();
      expect(database.status).toBe("transcribing");
      expect(await clearedAway()).toBe(true);
      // As without a restart.
      expect(spoken("ready")).toEqual([ALICE]);
      expect(database.queued.slice(databaseDown ? 0 : 2)).not.toContain(MALLORY);
    });

    async function endsWithout(...there: string[]) {
      const { retries } = await restartWith(...there);
      await finish(retries);
      expect(gateway.joins).not.toContain(VOICE);
      expect(database.status).toBe("transcribing");
    }

    it("keeps the clips when somebody of the session talked after them", async () => {
      await hearMallory();
      await say(ALICE);
      await stored(3);
      await endsWithout(MALLORY);
      expect(spoken("ready")).toEqual([ALICE, MALLORY, ALICE]);
    });

    it.each([
      [
        "was gone for more than two minutes",
        (at: SharedMoment) => ({ ...at, awake: at.awake - 121_000 }),
      ],
      ["ran before the computer started again", (at: SharedMoment) => ({ ...at, boot: "another" })],
    ])("keeps the clips when the process %s", async (_how, change) => {
      await hearMallory();
      await stored(2);
      const suspend = getActiveSession(GUILD)!.suspend;
      getActiveSession(GUILD)!.suspend = async () => {
        await suspend();
        const file = path.join(sessionDir, NOTE);
        const note = JSON.parse(await readFile(file, "utf8"));
        await writeFile(file, JSON.stringify({ ...note, seenAt: change(note.seenAt) }));
      };
      await endsWithout(MALLORY);
      expect(spoken("ready")).toEqual([ALICE, MALLORY]);
    });

    it("removes the clips when it ended less than two minutes ago, however long ago they began", async () => {
      await hearMallory();
      await stored(2);
      countersOn(100_000);
      await finish(getActiveSession(GUILD)!.suspend(), 1_000);
      countersOn(100_000);
      await endsWithout(MALLORY);
      expect(spoken("ready")).toEqual([ALICE]);
    });

    it("says every minute that it is still there", async () => {
      await hearMallory();
      await stored(2);
      const before = readStrangerNote(sessionDir).seenAt!.awake;
      countersOn(100_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(readStrangerNote(sessionDir).seenAt!.awake).toBeGreaterThanOrEqual(before + 100_000);
    });

    it("notes the clips that began before the loss of the gateway was noticed", async () => {
      await say(MALLORY);
      expect(readStrangerNote(sessionDir).removable).toEqual([]);
      gateway.down = true;
      gateway.drop(false);
      await until(() => !isGatewayUp(client.guilds.cache.get(GUILD)));
      const { strangers, removable } = readStrangerNote(sessionDir);
      expect(removable).toEqual([...strangers.keys()]);
      expect(removable).toHaveLength(1);
    });

    it("leaves the clips alone once the next process is back in voice", async () => {
      await hearMallory();
      await stored(2);
      expect(readStrangerNote(sessionDir).removable).toHaveLength(1);
      await restartWith();
      await until(() => gateway.joins.includes(VOICE));
      expect(readStrangerNote(sessionDir)).toMatchObject({ strangers: { size: 1 }, removable: [] });
    });

    it("goes back to a guest who was there without a word, and keeps the clips", async () => {
      gateway.move(CAROL, VOICE);
      await until(() => isInVoice(CAROL));
      await hearMallory();
      await stored(2);
      // Not Mallory, though recorded.
      expect(readStrangerNote(sessionDir).guests).toEqual([CAROL]);
      await restartWith(CAROL, MALLORY);
      await until(() => gateway.joins.includes(VOICE));
      expect(spoken("ready")).toEqual([ALICE, MALLORY]);
    });

    it("still does when the process between couldn't read the campaign's members", async () => {
      gateway.move(CAROL, VOICE);
      await until(() => isInVoice(CAROL));
      await say(ALICE);
      await stored(1);
      database.membersFail = true;
      await restartWith(CAROL);
      await until(() => gateway.joins.includes(VOICE));
      setVoice(VoiceConnectionStatus.Ready);
      gateway.down = true;
      gateway.drop(false);
      await until(() => !isGatewayUp(client.guilds.cache.get(GUILD)));
      setVoice(VoiceConnectionStatus.Signalling);
      setVoice(VoiceConnectionStatus.Ready);
      await say(MALLORY);
      await stored(2);
      const { strangers, guests, removable } = readStrangerNote(sessionDir);
      expect([...strangers.values()]).toEqual([MALLORY]);
      expect({ guests, removable }).toEqual({ guests: [CAROL], removable: [] });

      database.membersFail = false;
      await restartWith(CAROL, MALLORY);
      await until(() => gateway.joins.includes(VOICE));
      expect(spoken("ready")).toEqual([ALICE, MALLORY]);
    });

    it("keeps the clips when the disk took no newer note", async () => {
      await hearMallory();
      await stored(2);
      expect(readStrangerNote(sessionDir).removable).toHaveLength(1);
      await mkdir(path.join(sessionDir, `${NOTE}.tmp`));
      await say(ALICE);
      await stored(3);
      expect(await readdir(sessionDir)).not.toContain(NOTE);
      await restartWith(MALLORY);
      expect(spoken("ready")).toEqual([ALICE, MALLORY, ALICE]);
    });

    // Bot dead before the next try, or a folder that was away and came back.
    it.each([
      ["in the database", false],
      ["only on disk", true],
    ])("keeps the clips when an old note names one, and the later clip is %s", async (_w, away) => {
      await hearMallory();
      await stored(2);
      const file = path.join(sessionDir, NOTE);
      const old = await readFile(file, "utf8");
      expect(readStrangerNote(sessionDir).removable).toHaveLength(1);
      database.down = away;
      await say(ALICE);
      if (!away) await stored(3);
      expect(readStrangerNote(sessionDir).removable).toEqual([]);
      expect(database.rows.size).toBe(away ? 2 : 3);
      const suspend = getActiveSession(GUILD)!.suspend;
      getActiveSession(GUILD)!.suspend = async () => {
        await suspend();
        await writeFile(file, old);
        expect(readStrangerNote(sessionDir).removable).toHaveLength(1);
      };
      await endsWithout(MALLORY);
      expect(spoken("ready")).toEqual([ALICE, MALLORY, ALICE]);
    });

    it("keeps them too when it can't be told which clip began later", async () => {
      await hearMallory();
      await stored(2);
      const note = readStrangerNote(sessionDir);
      const people = new Set([ALICE]);
      const list = () => listStrangersClips(SESSION, sessionDir, note, people);
      expect(await list()).toEqual(note.removable);
      const theirs = database.rows.get(note.removable[0]!)!;
      const later = { ...theirs, segmentId: "later", userId: ALICE };
      // In the same millisecond, too.
      database.rows.set("later", later);
      expect(await list()).toEqual([]);
      database.rows.delete("later");
      // One that reaches the database, and leaves the disk, while this looks.
      const sidecar = path.join(sessionDir, "clips", "later.json");
      await writeFile(sidecar, JSON.stringify({ ...later, runId: RUN }));
      expect(await list()).toEqual([]);
      const read = vi.spyOn(database.rows, "values").mockImplementationOnce(() => {
        const before = [...database.rows].map(([, row]) => row);
        database.rows.set("later", later);
        rmSync(sidecar);
        return before.values();
      });
      expect(await list()).toEqual([]);
      expect(read).toHaveBeenCalledOnce();
      database.rows.delete("later");
      const damaged = path.join(sessionDir, "clips", "damaged.json");
      await writeFile(damaged, "{");
      expect(await list()).toEqual([]);
      await rm(damaged);
      // Nor does a clip go that nothing is known about.
      database.rows.delete(note.removable[0]!);
      expect(await list()).toEqual([]);
    });

    it("doesn't go back to someone who was taken out of the campaign", async () => {
      const session = getActiveSession(GUILD)!;
      database.members = [ALICE, CAROL];
      await finish(session.control.refresh());
      gateway.move(CAROL, VOICE);
      await until(() => isInVoice(CAROL));
      database.members = [ALICE];
      await finish(session.control.refresh());
      expect(readStrangerNote(sessionDir).guests).toEqual([]);
      await endsWithout(CAROL);
    });

    it("goes back to the session's people, and then everyone there is one of them", async () => {
      await hearMallory();
      await stored(2);
      expect(await readdir(sessionDir)).toContain(NOTE);
      await restartWith(ALICE, MALLORY);
      await until(() => gateway.joins.includes(VOICE));
      setVoice(VoiceConnectionStatus.Ready);
      await until(() => readStrangerNote(sessionDir).strangers.size === 0);
      expect(readStrangerNote(sessionDir).guests).toEqual([MALLORY]);
      expect(database.status).toBe("recording");
    });

    // Her voice connection stays up, so nobody is checked.
    it.each([
      ["Discord says that they came", true],
      ["a while after a new gateway session", false],
    ])("counts someone heard meanwhile once %s", async (_when, resumable) => {
      gateway.resumable = resumable;
      gateway.down = true;
      gateway.drop();
      await until(() => !isGatewayUp(client.guilds.cache.get(GUILD)));
      gateway.move(MALLORY, VOICE);
      if (!resumable) gateway.move(ALICE, null);
      await say(MALLORY);
      expect(await readdir(sessionDir)).toContain(NOTE);
      gateway.down = false;
      await until(() => isInVoice(MALLORY) && isGatewayUp(client.guilds.cache.get(GUILD)));
      if (!resumable) await vi.advanceTimersByTimeAsync(125_000);
      await until(() => readStrangerNote(sessionDir).strangers.size === 0);
      expect(readStrangerNote(sessionDir).guests).toEqual([MALLORY]);
      expect(getActiveSession(GUILD)?.sessionId).toBe(SESSION);
    });

    it("waits while the disk can't say whose clips they are", async () => {
      await hearMallory();
      await stored(2);
      const file = path.join(sessionDir, NOTE);
      const note = await readFile(file);
      await rm(file);
      await mkdir(file);
      // Nobody counts for having a clip, and somebody may be missing.
      expect(await listEarlierPeople(SESSION, sessionDir)).toMatchObject({
        people: new Set([ALICE]),
        complete: false,
        noteError: expect.any(Error),
      });
      const { retries } = await restartWith(MALLORY);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(gateway.joins).not.toContain(VOICE);
      expect(database.status).toBe("recording");
      await rm(file, { recursive: true });
      await writeFile(file, note);
      await finish(retries);
      expect(gateway.joins).not.toContain(VOICE);
      expect(database.status).toBe("transcribing");
    });

    it("records at once all the same with one of the campaign's members there", async () => {
      await hearMallory();
      await stored(2);
      const file = path.join(sessionDir, NOTE);
      await rm(file);
      await mkdir(file);
      await restartWith(ALICE, MALLORY);
      await until(() => gateway.joins.includes(VOICE));
      setVoice(VoiceConnectionStatus.Ready);
      await say(ALICE);
      await stored(3);
      await rm(file, { recursive: true });
    });

    it("tells them so, and records at once when one of the session's people comes", async () => {
      await hearMallory();
      await stored(2);
      const file = path.join(sessionDir, NOTE);
      await rm(file);
      await mkdir(file);
      gateway.posts.length = 0;
      await restartTrying([61_000, 3_600_000], [MALLORY]);
      expect(gateway.posts).toEqual([]);
      await vi.advanceTimersByTimeAsync(61_000);
      await until(() => gateway.posts.includes(unsureMessage("The Sunken Library")));
      expect(gateway.joins).not.toContain(VOICE);
      gateway.move(ALICE, VOICE);
      await until(() => gateway.joins.includes(VOICE));
      expect(database.status).toBe("recording");
      await rm(file, { recursive: true });
    });

    it("ends the session after six hours of that", async () => {
      await hearMallory();
      await stored(2);
      const file = path.join(sessionDir, NOTE);
      await rm(file);
      await mkdir(file);
      const { retries } = await restartWith(MALLORY);
      vi.setSystemTime(Date.now() + 6 * 60 * 60_000);
      await finish(retries);
      expect(gateway.joins).not.toContain(VOICE);
      expect(database.status).toBe("transcribing");
      await rm(file, { recursive: true });
    });
  });

  describe("a restart while nobody is in the channel", () => {
    beforeEach(async () => {
      await say(ALICE);
      await until(() => database.queued.length === 1);
      await finish(getActiveSession(GUILD)!.suspend());
      restartProcess();
      gateway.move(ALICE, null, "a");
      await until(() => !isInVoice(ALICE));
      gateway.posts.length = 0;
      await finish(recoverSessions(client, { recordingsDir: root }));
      setVoice(VoiceConnectionStatus.Ready);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(getActiveSession(GUILD)).not.toBeNull();
      expect(gateway.posts).toEqual([]);
    });

    it("records nobody when a stranger comes, tells them, and ends once the time is up", async () => {
      gateway.move(MALLORY, VOICE, "m");
      await until(() => isInVoice(MALLORY));
      await say(MALLORY);
      expect(getActiveSession(GUILD)).not.toBeNull();
      await until(() => gateway.posts.length > 0);
      await until(() => database.status === "transcribing", 1_000);
      expect([...database.rows.values()].map((row) => row.userId)).toEqual([ALICE]);
      expect(gateway.posts).toEqual([expect.stringMatching("^Libby isn't recording you")]);
    });

    it("goes on when someone from the session comes back", async () => {
      gateway.move(ALICE, VOICE, "a");
      await until(() => isInVoice(ALICE));
      await say(ALICE);
      await until(() => database.queued.length === 2);
      await until(() => gateway.posts.length > 0);
      expect(gateway.posts).toEqual([restartedMessage("The Sunken Library")]);
    });
  });

  describe("a restart, and hours without the database", () => {
    const HOUR = 60 * 60_000;
    let recovering: Promise<void>;

    // The last process died that long ago, and its successor can't ask anything.
    async function restartWithoutDatabase(hours: number) {
      await say(ALICE);
      await until(() => database.queued.length === 1);
      await finish(getActiveSession(GUILD)!.suspend());
      restartProcess();
      database.down = true;
      const diedAt = new Date(Date.now() - hours * HOUR);
      Object.assign(database.session!, { startedAt: diedAt, lastHeartbeatAt: diedAt });
      gateway.joins.length = 0;
      const options = { recordingsDir: root, retryDelaysMs: [1_000] };
      const { retries } = await finish(recoverSessions(client, options));
      recovering = retries;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(getActiveSession(GUILD)).toBeNull();
      expect(gateway.joins).toEqual([]);
    }

    it("goes on with the session, and says that nothing was recorded meanwhile", async () => {
      await restartWithoutDatabase(5);
      database.down = false;
      await finish(recovering);
      await until(() => gateway.joins.includes(VOICE));
      setVoice(VoiceConnectionStatus.Ready);
      await say(ALICE);
      await until(() => database.queued.length === 2);
      await until(() => gateway.posts.includes(restartedMessage("The Sunken Library")));
    });

    it("ends the session when only other people are there", async () => {
      await restartWithoutDatabase(5);
      gateway.voice.delete(ALICE);
      gateway.move(ALICE, null, "a");
      gateway.move(MALLORY, VOICE, "m");
      await until(() => isInVoice(MALLORY) && !isInVoice(ALICE));
      database.down = false;
      await finish(recovering);
      expect(gateway.joins).toEqual([]);
      expect(database.status).toBe("transcribing");
    });
  });

  it("records on, and keeps everything, when the session's people are still there", async () => {
    await cutTheNetwork(() => {});
    await say(ALICE);
    await until(() => gateway.identified === 2 && isInVoice(ALICE));
    await until(() => connection()?.state.status === VoiceConnectionStatus.Ready);
    database.down = false;
    await say(ALICE);
    await finish(retryUnsavedClips(root));
    expect(getActiveSession(GUILD)?.sessionId).toBe(SESSION);

    await finish(getActiveSession(GUILD)!.end());
    expect(database.queued).toEqual([ALICE, ALICE, ALICE, ALICE]);
    expect(await clearedAway()).toBe(true);
  });
});

// Only the bot's clock, in the steps of its timers.
async function pass(ms: number) {
  for (let i = 0; i < ms / 5_000; i++) await vi.advanceTimersByTimeAsync(5_000);
}

describe("a connection that Discord closes", () => {
  const exit = vi.fn();
  // At once, while the exit waits for the clips.
  const gone = vi.fn();
  let stopping: AbortController;

  // As index.ts does.
  beforeEach(() => {
    exit.mockReset();
    gone.mockReset();
    stopping = new AbortController();
    const shutdown = createProcessShutdown({
      sessions: getActiveSessions,
      endings: getEndings,
      disconnect: () => client.destroy(),
      exit,
    });
    watchGatewayGone(client, {
      onGone: (failure) => {
        gone(failure);
        void shutdown({ failure });
      },
      signal: stopping.signal,
    });
  });

  async function restart() {
    restartProcess();
    endRecovery(GUILD);
    client.removeAllListeners();
    client = await gateway.connect();
    gateway.joins.length = 0;
    const { retries } = await finish(recoverSessions(client, { recordingsDir: root }));
    await finish(retries);
  }

  it.each([4004, 4010, 4011, 4012, 4013, 4014])(
    "for good, with %i: the process exits, and the next one goes on recording",
    async (code) => {
      await say(ALICE);
      gateway.refuse(code);
      await until(() => exit.mock.calls.length > 0);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`code ${code}`));
      // Neither ended nor marked as ended, and nothing said was lost.
      expect(database.status).toBe("recording");
      expect(await readdir(sessionDir)).not.toContain("stopped.json");
      await stored(1);

      await restart();
      expect(getActiveSession(GUILD)?.sessionId).toBe(SESSION);
      await until(() => gateway.joins.includes(VOICE));
      expect(database.status).toBe("recording");
    },
  );

  it("for good, after somebody stopped the recording: it stays closed", async () => {
    await say(ALICE);
    await stored(1);
    database.down = true;
    void getActiveSession(GUILD)!
      .end()
      .catch(() => {});
    gateway.refuse(4014);
    await until(() => exit.mock.calls.length > 0);
    database.down = false;
    await restart();
    expect(getActiveSession(GUILD)).toBeNull();
    expect(gateway.joins).not.toContain(VOICE);
    expect(database.status).toBe("transcribing");
  });

  it.each([1000, 4000, 4007, 4008, 4009])(
    "with %i, which it recovers from: the process stays, and so does the session",
    async (code) => {
      const ready = new Promise<void>((resolve) => {
        for (const event of ["shardReady", "shardResume"] as const)
          client.once(event, () => resolve());
      });
      gateway.refuse(code);
      await finish(ready);
      expect(gone).not.toHaveBeenCalled();
      expect(getActiveSession(GUILD)?.sessionId).toBe(SESSION);
    },
  );

  describe("and never answers the request to resume", () => {
    // With voice as it was, so the recording goes on meanwhile.
    async function getStuck() {
      gateway.answerResumes = false;
      gateway.drop();
      await until(() => gateway.resumes === 1);
      await pass(5_000);
    }

    it("exits after three minutes, and the next process logs in anew and goes on", async () => {
      await say(ALICE);
      await stored(1);
      await getStuck();
      await pass(170_000);
      expect(gone).not.toHaveBeenCalled();
      expect(getActiveSession(GUILD)?.sessionId).toBe(SESSION);
      await pass(5_000);
      await until(() => exit.mock.calls.length > 0);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(database.status).toBe("recording");
      expect(await readdir(sessionDir)).not.toContain("stopped.json");

      // Still as silent about resuming, which nobody asks for again.
      await restart();
      expect(gateway.identified).toBe(2);
      expect(gateway.resumes).toBe(1);
      expect(getActiveSession(GUILD)?.sessionId).toBe(SESSION);
      await until(() => gateway.joins.includes(VOICE));
    });

    it("doesn't exit when the process wakes from a pause, or the clock is set", async () => {
      await getStuck();
      vi.setSystemTime(Date.now() + 60 * 60_000);
      await pass(10_000);
      expect(gone).not.toHaveBeenCalled();
    });

    it("counts anew for a new connection", async () => {
      await getStuck();
      await pass(150_000);
      // Too short for a poll to find it away.
      gateway.drop();
      const deadline = realNow() + 8_000;
      while (gateway.resumes < 2 && realNow() < deadline) await sleep(5);
      expect(gateway.resumes).toBe(2);
      await sleep(50);
      await pass(150_000);
      expect(gone).not.toHaveBeenCalled();
      await pass(30_000);
      await until(() => exit.mock.calls.length > 0);
    });

    it("counts from the last missed event, and not once it is resumed", async () => {
      await getStuck();
      for (let i = 0; i < 4; i++) {
        await pass(150_000);
        const heard = new Promise((resolve) => client.once("raw", resolve));
        gateway.dispatch("TYPING_START", {});
        await heard;
      }
      expect(gone).not.toHaveBeenCalled();
      const resumed = new Promise((resolve) => client.once("shardResume", resolve));
      gateway.dispatch("RESUMED", {});
      await resumed;
      await pass(300_000);
      expect(gone).not.toHaveBeenCalled();
    });

    it("isn't watched for while there is no connection, nor in a shutdown", async () => {
      gateway.down = true;
      gateway.drop();
      await pass(600_000);
      expect(gone).not.toHaveBeenCalled();
      gateway.down = false;
      gateway.answerResumes = false;
      await until(() => gateway.resumes === 1);
      stopping.abort();
      await pass(600_000);
      expect(gone).not.toHaveBeenCalled();
    });
  });
});

const storm = () => [...database.others.values()];
const heard = () => [...database.rows.values()].map((row) => row.userId);

const goTo = async (id: string, channelId: string) => {
  gateway.move(id, channelId);
  await until(
    () => client.guilds.cache.get(GUILD)!.voiceStates.cache.get(id)?.channelId === channelId,
  );
};

// Someone is talking without a pause, so the receiver won't announce them again.
function talks(id: string) {
  const { receiver } = connection()!;
  receiver.speaking.users.set(id, Date.now());
  const stream = new Readable({ objectMode: true, read() {} });
  vi.spyOn(receiver, "subscribe").mockReturnValue(stream as never);
  return stream;
}

// Discord says that Libby is in another channel before her voice connection
// changes: until then she still hears the one she left.
describe("Libby changing voice channels", () => {
  it("ends the clips of those who stay behind, and goes on with those who come along", async () => {
    // So that nobody has to be waited for there.
    await goTo(CAROL, OTHER_VOICE);
    const stream = talks(ALICE);
    connection()!.receiver.speaking.emit("start", ALICE);
    stream.push(Buffer.alloc(4096, "speech"));
    await settle();
    await goTo(BOT, OTHER_VOICE);
    await stored(1);
    expect(stream.destroyed).toBe(true);
    connection()!.receiver.speaking.users.clear();
    await say(ALICE);
    expect(heard()).toEqual([ALICE]);
    await say(CAROL);
    await stored(2);

    // Heard in the new channel just before Discord says that she came.
    const next = talks(ALICE);
    connection()!.receiver.speaking.emit("start", ALICE);
    expect(heard()).toEqual([ALICE, CAROL]);
    await goTo(ALICE, OTHER_VOICE);
    next.push(Buffer.alloc(4096, "speech"));
    await settle();
    next.push(null);
    await stored(3);
    expect(heard()).toEqual([ALICE, CAROL, ALICE]);
  });

  // The connection to another voice server.
  function changeVoice() {
    const current = connection()!;
    const networking = Object.assign(new EventEmitter(), { state: {}, destroy: () => {} });
    current.state = { ...current.state, networking } as never;
  }
  async function loseGateway() {
    gateway.down = true;
    gateway.drop();
    await until(() => !isGatewayUp(client.guilds.cache.get(GUILD)));
  }

  it("hears only the old one until her voice connection changes, though the gateway drops", async () => {
    await goTo(CAROL, VOICE);
    await goTo(ALICE, OTHER_VOICE);
    await goTo(BOT, OTHER_VOICE);
    await loseGateway();
    await say(CAROL);
    // Nor someone who came there unseen.
    await say(MALLORY);
    expect(heard()).toEqual([]);
    changeVoice();
    await say(ALICE);
    // Followed her, which Discord couldn't say.
    await say(CAROL);
    await stored(2);
    expect(heard()).toEqual([ALICE, CAROL]);
    gateway.down = false;
  });

  it("records whoever follows her unseen when her voice connection changed first", async () => {
    followTimers(10_000);
    await goTo(CAROL, OTHER_VOICE);
    changeVoice();
    await goTo(BOT, OTHER_VOICE);
    await loseGateway();
    await say(ALICE);
    await stored(1);
    expect(heard()).toEqual([ALICE]);
    gateway.down = false;
  });

  const staysUnheard = async (id = ALICE) => {
    await loseGateway();
    await say(id);
    expect(heard()).toEqual([]);
    gateway.down = false;
  };

  it("takes a change for another one's when it came more than a second before the move", async () => {
    followTimers(10_000);
    await goTo(CAROL, OTHER_VOICE);
    changeVoice();
    followTimers(12_000);
    await goTo(BOT, OTHER_VOICE);
    await staysUnheard();
  });

  it("goes by a change for one move only", async () => {
    vi.spyOn(performance, "now").mockReturnValue(realNow());
    await goTo(CAROL, OTHER_VOICE);
    changeVoice();
    await goTo(BOT, OTHER_VOICE);
    await goTo(BOT, VOICE);
    await goTo(BOT, OTHER_VOICE);
    await staysUnheard();
  });

  it("doesn't take the change of one move for that of the next", async () => {
    vi.spyOn(performance, "now").mockReturnValue(realNow());
    await goTo(CAROL, OTHER_VOICE);
    await goTo(BOT, OTHER_VOICE);
    changeVoice();
    await goTo(BOT, VOICE);
    await staysUnheard(CAROL);
  });

  // The second one is for the second move, though Discord hasn't said so yet.
  it("takes another change after that of the first move for the next one's", async () => {
    vi.spyOn(performance, "now").mockReturnValue(realNow());
    await goTo(CAROL, OTHER_VOICE);
    await goTo(BOT, OTHER_VOICE);
    changeVoice();
    changeVoice();
    await goTo(BOT, VOICE);
    await loseGateway();
    // Followed her unseen.
    await say(CAROL);
    await stored(1);
    expect(heard()).toEqual([CAROL]);
    gateway.down = false;
  });

  it("doesn't take a connection that mends itself for a change", async () => {
    followTimers(10_000);
    await goTo(CAROL, OTHER_VOICE);
    changeVoice();
    followTimers(12_000);
    setVoice(VoiceConnectionStatus.Signalling);
    setVoice(VoiceConnectionStatus.Ready);
    await goTo(BOT, OTHER_VOICE);
    await staysUnheard();
  });

  it("leaves nobody out for good when her voice connection never changes, nor the gateway comes back", async () => {
    followTimers(10_000);
    await goTo(CAROL, OTHER_VOICE);
    await goTo(BOT, OTHER_VOICE);
    await loseGateway();
    await say(ALICE);
    expect(heard()).toEqual([]);
    followTimers(70_000);
    await say(ALICE);
    await stored(1);
    expect(heard()).toEqual([ALICE]);
    gateway.down = false;
  });

  it("leaves nobody out for good when her voice connection never changes", async () => {
    await goTo(ALICE, OTHER_VOICE);
    await goTo(BOT, OTHER_VOICE);
    // Whom Discord shows with her, at once.
    await say(ALICE);
    await say(CAROL);
    expect(heard()).toEqual([ALICE]);
    followTimers(60_000);
    await say(CAROL);
    await stored(2);
    expect(heard()).toEqual([ALICE, CAROL]);
  });

  it("goes by who is heard while the gateway is down", async () => {
    await goTo(CAROL, OTHER_VOICE);
    gateway.down = true;
    gateway.drop();
    await until(() => !isGatewayUp(client.guilds.cache.get(GUILD)));
    // She may have come meanwhile.
    await say(CAROL);
    expect(heard()).toEqual([CAROL]);
    gateway.down = false;
  });
});

describe("a voice channel that the session's people have left", () => {
  const LEFT =
    "Everyone left the voice channel, so Libby will stop recording **The Sunken Library** in 2 minutes unless someone from the session comes back.";
  const NOT_YOU =
    "Libby isn't recording you. She's still here for **The Sunken Library**, in case its players come back. To record your own session, use `/start`.";
  const NOT_YOU_NOW = NOT_YOU.replace("isn't recording", "has stopped recording");
  const BACK = "Someone from **The Sunken Library** is back, so Libby is still recording it.";
  const EVERYONE =
    "Someone from **The Sunken Library** is back, so Libby is recording again. That includes everyone in the voice channel.";
  const said = () => gateway.posts.map((post, i) => [gateway.postedIn[i], post]);

  async function come(id: string) {
    gateway.move(id, VOICE);
    await until(() => isInVoice(id));
  }
  async function leave(id: string) {
    gateway.move(id, null);
    await until(() => !isInVoice(id));
  }
  async function posted(count: number) {
    await until(() => gateway.posts.length >= count);
    // And nothing more.
    await until(() => true);
    await sleep(50);
    expect(gateway.posts).toHaveLength(count);
  }
  const restart = async () => {
    await finish(getActiveSession(GUILD)!.suspend());
    restartProcess();
    await finish(recoverSessions(client, { recordingsDir: root }));
    if (connection()) setVoice(VoiceConnectionStatus.Ready);
  };
  let leftAt = 0;

  beforeEach(async () => {
    await say(ALICE);
    await stored(1);
    await leave(ALICE);
    leftAt = Date.now();
    await posted(1);
    expect(said()).toEqual([[TEXT, LEFT]]);
  });

  it("isn't recorded for others, who are told once where they can see it", async () => {
    await come(MALLORY);
    await say(MALLORY);
    await posted(2);
    expect(said()[1]).toEqual([VOICE, NOT_YOU]);
    await come(CAROL);
    await say(CAROL);
    await leave(MALLORY);
    await come(MALLORY);
    await say(MALLORY);
    await posted(2);
    expect(getActiveSession(GUILD)).not.toBeNull();
    await until(() => database.status === "transcribing", 1_000);
    expect(heard()).toEqual([ALICE]);
    // The two minutes don't start over, and don't count.
    expect(Date.now() - leftAt).toBeLessThan(130_000);
    expect(database.endedAt!.getTime() - leftAt).toBeLessThan(100);
    expect(await clearedAway()).toBe(true);
  });

  it("records everyone again once somebody of the session is back, and says so in both places", async () => {
    await come(MALLORY);
    await posted(2);
    await come(ALICE);
    await posted(4);
    expect(said().slice(2)).toEqual(
      expect.arrayContaining([
        [VOICE, EVERYONE],
        [TEXT, BACK],
      ]),
    );
    await say(MALLORY);
    await say(ALICE);
    await stored(3);
    expect(heard()).toEqual([ALICE, MALLORY, ALICE]);
    expect(await readdir(sessionDir)).not.toContain("waiting.json");
  });

  it("only says that it goes on when nobody else was told anything", async () => {
    await come(ALICE);
    await posted(2);
    expect(said()[1]).toEqual([TEXT, BACK]);
    await say(ALICE);
    await stored(2);
  });

  it("tells others in the campaign's channel when the voice channel takes no messages", async () => {
    gateway.closedTo.add(VOICE);
    await come(MALLORY);
    await posted(2);
    await come(ALICE);
    await posted(3);
    expect(said().slice(1)).toEqual([
      [TEXT, NOT_YOU],
      [TEXT, EVERYONE],
    ]);
  });

  it("goes on for a member of the campaign who wasn't there before", async () => {
    // Added while she waits, a moment before joining.
    database.members = [ALICE, CAROL];
    await come(CAROL);
    await posted(2);
    expect(said()[1]).toEqual([TEXT, BACK]);
    await say(CAROL);
    await stored(2);
  });

  it("goes by the last known members without the database, and by the new ones once it is back", async () => {
    database.down = true;
    database.members = [ALICE, CAROL];
    await come(CAROL);
    await posted(2);
    expect(said()[1]).toEqual([VOICE, NOT_YOU]);
    await say(CAROL);
    database.down = false;
    // She doesn't have to join again.
    await until(() => gateway.posts.includes(EVERYONE), 1_000);
    await say(CAROL);
    await stored(2);
    expect(heard()).toEqual([ALICE, CAROL]);
  });

  it("waits again when only those are left who came while she waited and weren't recorded since", async () => {
    await come(MALLORY);
    await posted(2);
    await come(ALICE);
    await posted(4);
    await leave(ALICE);
    leftAt = Date.now();
    await say(MALLORY);
    await posted(6);
    // Two messages in two channels, which may arrive in either order.
    const again = said().slice(4);
    expect(again).toContainEqual([VOICE, NOT_YOU_NOW]);
    expect(again).toContainEqual([
      TEXT,
      "Everyone from **The Sunken Library** has left the voice channel, so Libby will stop recording it in 2 minutes unless someone from the session comes back.",
    ]);
    await until(() => database.status === "transcribing", 1_000);
    expect(heard()).toEqual([ALICE]);
    expect(database.endedAt!.getTime() - leftAt).toBeLessThan(100);
  });

  it.each([
    ["to others who come once those are gone", false],
    ["when a restart leaves that unknown", true],
  ])("doesn't say that she has stopped recording them %s", async (_when, restarts) => {
    await come(MALLORY);
    await posted(2);
    await come(ALICE);
    await posted(4);
    // Discord takes no message until then.
    gateway.failPosts = Infinity;
    await leave(ALICE);
    if (restarts) {
      await restart();
    } else {
      await leave(MALLORY);
      await come(CAROL);
    }
    gateway.failPosts = 0;
    const inVoice = () => said().filter(([channel]) => channel === VOICE);
    await until(() => inVoice().length === 3, 500);
    expect(inVoice()[2]).toEqual([VOICE, NOT_YOU]);
  });

  it("goes on for a guest who was recorded since", async () => {
    await come(MALLORY);
    await posted(2);
    await come(ALICE);
    await posted(4);
    await say(MALLORY);
    await leave(ALICE);
    await say(MALLORY);
    await stored(3);
    await vi.advanceTimersByTimeAsync(130_000);
    expect(database.status).toBe("recording");
    await posted(4);
  });

  it("ends for somebody who comes at the last moment, unless they are of the session", async () => {
    await vi.advanceTimersByTimeAsync(119_000 - (Date.now() - leftAt));
    gateway.move(MALLORY, VOICE);
    while (!isInVoice(MALLORY)) await sleep(1);
    await until(() => database.status === "transcribing");
    expect(heard()).toEqual([ALICE]);
  });

  it("goes on for somebody of the session who comes at the last moment", async () => {
    await vi.advanceTimersByTimeAsync(119_000 - (Date.now() - leftAt));
    gateway.move(ALICE, VOICE);
    while (!isInVoice(ALICE)) await sleep(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(database.status).toBe("recording");
    await say(ALICE);
    await stored(2);
  });

  it("ends at once on /stop, at the time everyone left", async () => {
    await come(MALLORY);
    await posted(2);
    await vi.advanceTimersByTimeAsync(30_000);
    await runStop(ALICE);
    await until(() => database.status === "transcribing");
    expect(database.endedAt!.getTime() - leftAt).toBeLessThan(100);
    expect(heard()).toEqual([ALICE]);
  });

  it("takes no /stop from the others", async () => {
    await come(MALLORY);
    await posted(2);
    await runStop(MALLORY);
    expect(getActiveSession(GUILD)).not.toBeNull();
    expect(database.status).toBe("recording");
  });

  it("keeps waiting through restarts with only others there, without telling them again", async () => {
    await come(MALLORY);
    await posted(2);
    for (let i = 0; i < 2; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      await restart();
      expect(getActiveSession(GUILD)).not.toBeNull();
      await say(MALLORY);
    }
    await posted(2);
    const lasted = leftAt - database.session!.startedAt.getTime();
    expect(Math.abs(getActiveSession(GUILD)!.lastedMs() - lasted)).toBeLessThan(100);
    await come(ALICE);
    await until(() => gateway.posts.length === 4);
    expect(said().slice(2)).toEqual(
      expect.arrayContaining([
        [VOICE, EVERYONE],
        [TEXT, restartedMessage("The Sunken Library")],
      ]),
    );
    await say(MALLORY);
    await stored(2);
    expect(heard()).toEqual([ALICE, MALLORY]);
  });

  it("ends after a restart too once the time is up", async () => {
    await come(MALLORY);
    await posted(2);
    await restart();
    await until(() => database.status === "transcribing", 1_000);
    expect(heard()).toEqual([ALICE]);
  });

  it("tells them after a restart when it hadn't been said, or nobody knows", async () => {
    await restart();
    await come(MALLORY);
    await posted(2);
    expect(said()[1]).toEqual([VOICE, NOT_YOU]);
    await writeFile(path.join(sessionDir, "waiting.json"), "{");
    await restart();
    await posted(3);
    expect(said()[2]).toEqual([VOICE, NOT_YOU]);
  });

  it("keeps waiting for them when voice drops meanwhile", async () => {
    await come(MALLORY);
    await posted(2);
    gateway.joins.length = 0;
    setVoice(VoiceConnectionStatus.Signalling);
    await vi.advanceTimersByTimeAsync(1_000);
    setVoice(VoiceConnectionStatus.Ready);
    await say(MALLORY);
    expect(heard()).toEqual([ALICE]);
    await come(ALICE);
    await say(ALICE);
    await stored(2);
    expect(database.status).toBe("recording");
  });

  it("keeps waiting through a new gateway session with only others there", async () => {
    gateway.drop(false);
    gateway.voice.set(MALLORY, { channelId: VOICE, sessionId: "m" });
    await until(() => gateway.identified === 2 && isInVoice(MALLORY));
    await say(MALLORY);
    expect(database.status).toBe("recording");
    expect(heard()).toEqual([ALICE]);
    await come(ALICE);
    await until(() => gateway.posts.some((post) => post === EVERYONE || post === BACK));
    await say(ALICE);
    await stored(2);
  });

  // Only an outsider is with Libby, and somebody from the session is elsewhere.
  describe.each<[string, () => Promise<unknown>]>([
    ["is dragged to them", () => goTo(BOT, OTHER_VOICE)],
    [
      "comes to them after a /start",
      () => finish(start.handler(startCommand(ALICE, "campaign-1") as never)),
    ],
  ])("and Libby %s", (_how, move) => {
    it.each([false, true])(
      "records nobody from the channel she left (talking then: %s)",
      async (talking) => {
        await come(MALLORY);
        await posted(2);
        await goTo(ALICE, OTHER_VOICE);
        const stream = talking ? talks(MALLORY) : null;
        await move();
        expect(getActiveSession(GUILD)!.voiceChannelId()).toBe(OTHER_VOICE);
        stream?.push(Buffer.alloc(4096, "speech"));
        await settle();
        connection()!.receiver.speaking.users.clear();
        await say(MALLORY);
        expect(heard()).toEqual([ALICE]);

        // The session's own people lose nothing.
        await say(ALICE);
        await stored(2);
        expect(heard()).toEqual([ALICE, ALICE]);

        // Nor did that make the outsider one of them.
        await leave(ALICE);
        const posts = gateway.posts.length;
        await goTo(MALLORY, OTHER_VOICE);
        await until(() => gateway.posts.slice(posts).some((post) => post.startsWith(NOT_YOU)));
        await say(MALLORY);
        expect(heard()).toEqual([ALICE, ALICE]);
      },
    );
  });

  describe("and someone uses /start", () => {
    const TALE = "campaign-1";
    const CARRIES_ON =
      "Libby was waiting for **The Sunken Library**, so she's carrying on with the same session.";
    const AND_EVERYONE = " Everyone in the voice channel is being recorded.";
    const NO_ENTRY = `Libby can't get into your voice channel, so she's still waiting for **The Sunken Library** in <#${VOICE}>. Make sure she's allowed to join yours and that it isn't full, then use \`/start\` again.`;
    const MADE_WAY =
      "Everyone from the session had left and another recording is starting, so Libby stopped recording **The Sunken Library**. The session lasted";

    // She gets into voice soon after she begins another recording.
    const run = (one: Command) => {
      const joins = setInterval(() => {
        if (getActiveSession(GUILD)?.inVoice === false) setVoice(VoiceConnectionStatus.Ready);
      }, 10);
      return start.handler(one as never).finally(() => clearInterval(joins));
    };
    const live = () => getActiveSession(GUILD)!;

    beforeEach(() => {
      database.otherMembers = [MALLORY, CAROL];
    });

    describe("for another campaign", () => {
      it("saves the waiting one, says why, and records the new one", async () => {
        await come(MALLORY);
        await posted(2);
        const old = live();
        const one = startCommand(MALLORY, OTHER_CAMPAIGN);
        await finish(run(one));
        expect(live().campaignId).toBe(OTHER_CAMPAIGN);
        expect([...database.others.values()]).toEqual(["recording"]);
        // The usual public notice.
        expect(one.followUp).toHaveBeenCalledOnce();
        await until(() => database.status === "transcribing");
        expect(old.lastedMs()).toBe(
          database.endedAt!.getTime() - database.session!.startedAt.getTime(),
        );
        expect(database.endedAt!.getTime() - leftAt).toBeLessThan(100);
        await until(() => gateway.posts.length === 3);
        expect(gateway.postedIn[2]).toBe(TEXT);
        await until(() => /recap/.test(gateway.posts[2]!));
        expect(gateway.posts[2]).toContain(MADE_WAY);

        setVoice(VoiceConnectionStatus.Ready);
        await say(MALLORY);
        await stored(2);
        expect(heard()).toEqual([ALICE, MALLORY]);
      });

      it("says why the old one stopped, also when Discord takes that only later", async () => {
        await come(MALLORY);
        await posted(2);
        gateway.failPosts = 1;
        await finish(run(startCommand(MALLORY, OTHER_CAMPAIGN)));
        await until(() => gateway.posts.some((post) => post.includes(MADE_WAY)));
        expect(gateway.failPosts).toBe(0);
        expect(live().campaignId).toBe(OTHER_CAMPAIGN);
      });

      it("doesn't wait for the old one to be saved", async () => {
        const saving = Promise.withResolvers<undefined>();
        const finishing = vi
          .spyOn(fakeWorker, "finishSessionShutdown")
          .mockImplementation(() => saving.promise);
        await come(MALLORY);
        await posted(2);
        const old = live();
        await finish(run(startCommand(MALLORY, OTHER_CAMPAIGN)));
        expect(live()).not.toBe(old);
        await until(() => finishing.mock.calls.length > 0);
        expect(database.status).not.toBe("transcribing");
        finishing.mockRestore();
        saving.resolve(undefined);
      });

      it("ends the old one with all its audio when the new one can't start", async () => {
        await come(MALLORY);
        await posted(2);
        database.opensNone = true;
        const failed = run(startCommand(MALLORY, OTHER_CAMPAIGN));
        await expect(finish(failed)).rejects.toThrow("no");
        await until(() => database.status === "transcribing");
        expect(spoken("ready")).toEqual([ALICE]);
        expect(getActiveSession(GUILD)).toBeNull();
      });

      it("goes on waiting when that person may not start it, or is in no voice channel", async () => {
        database.otherMembers = [CAROL];
        await come(MALLORY);
        await posted(2);
        const refused = startCommand(MALLORY, OTHER_CAMPAIGN);
        await finish(run(refused));
        expect(reply(refused)).toBe(
          "Libby only lets the DM and players of **Storm** start recording.",
        );
        const nowhere = startCommand(CAROL, OTHER_CAMPAIGN);
        await finish(run(nowhere));
        expect(reply(nowhere)).toBe("You must be in a voice channel to use this command.");
        expect(live().sessionId).toBe(SESSION);
        expect(database.status).toBe("recording");
      });

      it("goes on with the old one when somebody of it is back just before", async () => {
        await come(MALLORY);
        await posted(2);
        // Added to the campaign meanwhile: that is read again right before she stops.
        database.members = [ALICE, MALLORY];
        const one = startCommand(MALLORY, OTHER_CAMPAIGN);
        await finish(run(one));
        expect(reply(one)).toBe(
          "Libby is already recording **The Sunken Library** in this server. To record **Storm**, use `/stop` first.",
        );
        expect(live().sessionId).toBe(SESSION);
        await until(() => gateway.posts.includes(EVERYONE));
        await say(MALLORY);
        await stored(2);
      });

      it("records the new one when somebody of the old one comes just after", async () => {
        await come(MALLORY);
        await posted(2);
        const started = run(startCommand(MALLORY, OTHER_CAMPAIGN));
        await until(() => live()?.sessionId !== SESSION);
        await come(ALICE);
        await finish(started);
        setVoice(VoiceConnectionStatus.Ready);
        await say(ALICE);
        await stored(2);
        expect(live().campaignId).toBe(OTHER_CAMPAIGN);
        await until(() => database.status === "transcribing");
        expect(gateway.posts).not.toContain(BACK);
        expect(gateway.posts).not.toContain(EVERYONE);
      });

      it("begins only one of two at once, and tells the other which", async () => {
        await come(MALLORY);
        await come(CAROL);
        await posted(2);
        const both = [startCommand(MALLORY, OTHER_CAMPAIGN), startCommand(CAROL, OTHER_CAMPAIGN)];
        await finish(Promise.all(both.map(run)));
        expect(database.others.size).toBe(1);
        expect(both.map((one) => one.followUp.mock.calls.length)).toEqual([1, 0]);
        // At that moment she isn't in voice yet.
        expect(reply(both[1]!)).toContain(
          "Libby is still trying to get into the voice channel, so she isn't recording yet.",
        );
      });

      it("lets one for the old campaign at the same moment win when it was first", async () => {
        await come(MALLORY);
        await goTo(ALICE, OTHER_VOICE);
        await posted(2);
        const [tale, other] = [startCommand(ALICE, TALE), startCommand(MALLORY, OTHER_CAMPAIGN)];
        await finish(Promise.all([run(tale), run(other)]));
        expect(live().sessionId).toBe(SESSION);
        expect(database.others.size).toBe(0);
        expect(reply(other)).toBe(
          "Libby is already recording **The Sunken Library** in this server. To record **Storm**, ask the DM or a player of **The Sunken Library** to use `/stop` first.",
        );
      });

      it("records neither when somebody of the new campaign used /stop first", async () => {
        await come(MALLORY);
        await posted(2);
        database.slowMs = 500;
        const one = startCommand(MALLORY, OTHER_CAMPAIGN);
        const started = run(one);
        await runStop(ALICE);
        await runStop(MALLORY);
        await finish(started);
        await until(() => database.status === "transcribing");
        expect([...database.others.values()]).not.toContain("recording");
        expect(getActiveSession(GUILD)).toBeNull();
      });
    });

    // She had just asked to join when the new recording took over. Discord then
    // answers that, her leave, and the request to join for the new one.
    describe("before Discord answered her last request to join", () => {
      const answer = async (channelId: string | null) => {
        const told = new Promise((resolve) => client.once("voiceStateUpdate", resolve));
        gateway.move(BOT, channelId, gateway.sessionId);
        await told;
      };
      async function takeOver(asks = true) {
        await come(MALLORY);
        await posted(2);
        gateway.answerJoins = false;
        gateway.joins.length = 0;
        if (asks) connection()!.rejoin();
        await finish(run(startCommand(MALLORY, OTHER_CAMPAIGN)));
        const asked = [...(asks ? [VOICE] : []), null, VOICE];
        await until(() => gateway.joins.length === asked.length);
        expect(gateway.joins).toEqual(asked);
        setVoice(VoiceConnectionStatus.Ready);
      }
      const removed = () => gateway.posts.some((post) => post.includes("was disconnected"));

      it("goes on with the new recording, and still ends it when she is removed", async () => {
        await takeOver();
        await answer(VOICE);
        await answer(null);
        // Nothing until it is known that this was her own leave.
        await say(MALLORY);
        expect(heard()).toEqual([ALICE]);
        await answer(VOICE);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(live().campaignId).toBe(OTHER_CAMPAIGN);
        await say(MALLORY);
        await stored(2);

        await answer(null);
        expect(getActiveSession(GUILD)).toBeNull();
        await until(removed);
      });

      it("ends what is said meanwhile there, and takes it up again", async () => {
        await takeOver();
        await answer(VOICE);
        const first = talks(MALLORY);
        connection()!.receiver.speaking.emit("start", MALLORY);
        first.push(Buffer.alloc(4096, "speech"));
        await settle();
        await answer(null);
        await stored(2);
        expect(first.destroyed).toBe(true);
        const next = talks(MALLORY);
        await answer(VOICE);
        next.push(Buffer.alloc(4096, "speech"));
        await settle();
        next.push(null);
        await stored(3);
        expect(heard()).toEqual([ALICE, MALLORY, MALLORY]);
      });

      it("ends it when no answer to the new request follows", async () => {
        await takeOver();
        await answer(VOICE);
        await answer(null);
        gateway.joins.length = 0;
        connection()!.rejoin();
        await until(() => getActiveSession(GUILD) === null, 500);
        await until(removed);
        // Not asked to come back meanwhile: that would hide a removal.
        expect(gateway.joins).not.toContain(VOICE);
      });

      it("goes on after another leave, once Discord answered", async () => {
        await takeOver();
        await answer(VOICE);
        await answer(null);
        await answer(null);
        await answer(VOICE);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(live().campaignId).toBe(OTHER_CAMPAIGN);
      });

      it("takes a leave that comes later than her own for a removal", async () => {
        followTimers();
        await takeOver();
        followTimers(5_000);
        await answer(VOICE);
        await answer(null);
        expect(getActiveSession(GUILD)).toBeNull();
        await until(removed);
      });

      it("takes it for a removal when the new recording has asked twice", async () => {
        await takeOver();
        connection()!.rejoin();
        await answer(VOICE);
        await answer(null);
        expect(getActiveSession(GUILD)).toBeNull();
        await until(removed);
      });

      describe("and before the new recording is in voice", () => {
        async function takeOverSlowly() {
          await come(MALLORY);
          await posted(2);
          gateway.answerJoins = false;
          gateway.joins.length = 0;
          connection()!.rejoin();
          const one = startCommand(MALLORY, OTHER_CAMPAIGN);
          const started = start.handler(one as never);
          await until(() => gateway.joins.length === 3);
          expect(live().campaignId).toBe(OTHER_CAMPAIGN);
          return { one, started };
        }

        it("says that she records only once it is known that nobody removed her", async () => {
          const { one, started } = await takeOverSlowly();
          await answer(VOICE);
          await answer(null);
          setVoice(VoiceConnectionStatus.Ready);
          await say(MALLORY);
          await vi.advanceTimersByTimeAsync(1_000);
          expect(live().inVoice).toBe(false);
          expect(one.followUp).not.toHaveBeenCalled();
          expect(await readdir(path.join(root, GUILD, live().sessionId))).toContain(
            "failed-start.json",
          );
          await answer(VOICE);
          expect(live().inVoice).toBe(true);
          await finish(started);
          expect(one.followUp).toHaveBeenCalledOnce();
          await say(MALLORY);
          await stored(2);
          expect(heard()).toEqual([ALICE, MALLORY]);
        });

        it("doesn't say that she was disconnected when Discord may just not have answered", async () => {
          const { one, started } = await takeOverSlowly();
          await answer(VOICE);
          await answer(null);
          setVoice(VoiceConnectionStatus.Ready);
          await finish(started);
          expect(reply(one)).toBe(ENDED_REPLIES.unjoinable);
          expect(getActiveSession(GUILD)).toBeNull();
          expect(gateway.posts.some((post) => post.includes("was disconnected"))).toBe(false);
        });

        it("says so when somebody did it for certain", async () => {
          const { one, started } = await takeOverSlowly();
          await answer(VOICE);
          await answer(null);
          await answer(VOICE);
          await answer(null);
          await finish(started);
          expect(reply(one)).toBe(ENDED_REPLIES.removed);
          expect(getActiveSession(GUILD)).toBeNull();
        });

        it("asks again only once the old answers are in or overdue, so they end nothing", async () => {
          const { one, started } = await takeOverSlowly();
          // As when voice fails at once.
          connection()!.rejoin();
          await sleep(20);
          expect(gateway.joins).toHaveLength(3);
          await answer(VOICE);
          await answer(null);
          await answer(VOICE);
          expect(live().campaignId).toBe(OTHER_CAMPAIGN);
          connection()!.rejoin();
          await until(() => gateway.joins.length >= 4);
          setVoice(VoiceConnectionStatus.Ready);
          await finish(started);
          expect(one.followUp).toHaveBeenCalledOnce();
        });

        it("goes on asking when no old answer comes", async () => {
          const { started } = await takeOverSlowly();
          followTimers(6_000);
          connection()!.rejoin();
          await until(() => gateway.joins.length > 3);
          setVoice(VoiceConnectionStatus.Ready);
          await finish(started);
          expect(live().inVoice).toBe(true);
        });
      });

      it("takes any leave for a removal when she hadn't asked", async () => {
        await takeOver(false);
        await answer(VOICE);
        await answer(null);
        expect(getActiveSession(GUILD)).toBeNull();
        await until(removed);
      });
    });

    describe("while the database is away", () => {
      const WAITING =
        "Libby can't reach her records right now, so she isn't recording yet. She'll keep trying for 2 minutes, and will post here once she's recording.";
      const ALREADY =
        "A recording has already started in this server. To record something else, use `/stop` first.";

      // Uses /start for a name that only the database knows, and waits for it.
      async function startInOutage(asked: string) {
        await come(MALLORY);
        await posted(2);
        followTimers();
        database.down = true;
        const one = startCommand(MALLORY, asked);
        const started = run(one);
        await until(() => one.editReply.mock.calls.length > 0);
        expect(reply(one)).toBe(WAITING);
        expect(live().sessionId).toBe(SESSION);
        return { one, started };
      }

      it("goes on with the one she waits for, without the database", async () => {
        await come(MALLORY);
        await posted(2);
        await goTo(ALICE, OTHER_VOICE);
        database.down = true;
        const one = startCommand(ALICE, TALE);
        await finish(run(one));
        expect(publicly(one)).toEqual([
          `${CARRIES_ON} Everyone in <#${OTHER_VOICE}> is being recorded.`,
        ]);
        database.down = false;
        await say(ALICE);
        await stored(2);
        expect(live().sessionId).toBe(SESSION);
      });

      it("ends the waiting one only once the new one can be saved", async () => {
        const { started } = await startInOutage(OTHER_CAMPAIGN);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(live().sessionId).toBe(SESSION);
        database.down = false;
        await finish(started);
        expect(live().campaignId).toBe(OTHER_CAMPAIGN);
        await until(() => database.status === "transcribing");
        await until(() => gateway.posts.some((post) => post.includes(MADE_WAY)));
      });

      it("records the new one also when the time ran out meanwhile", async () => {
        await vi.advanceTimersByTimeAsync(60_000);
        const { started } = await startInOutage(OTHER_CAMPAIGN);
        await until(() => getActiveSession(GUILD) === null, 1_000);
        database.down = false;
        await finish(started);
        expect(live().campaignId).toBe(OTHER_CAMPAIGN);
        await until(() => database.status === "transcribing", 1_000);
        expect(spoken("ready")).toEqual([ALICE]);
      });

      it("begins a new session of the same campaign when the time ran out meanwhile", async () => {
        await vi.advanceTimersByTimeAsync(60_000);
        database.admins = [MALLORY];
        const { started } = await startInOutage("The Sunken Library");
        await until(() => getActiveSession(GUILD) === null, 1_000);
        database.down = false;
        await finish(started);
        expect(live().campaignId).toBe(TALE);
        expect(live().sessionId).not.toBe(SESSION);
      });

      it("goes on with it for a typed name once the database is back", async () => {
        database.admins = [MALLORY];
        const { one, started } = await startInOutage("The Sunken Library");
        database.down = false;
        await finish(started);
        expect(publicly(one)).toEqual([CARRIES_ON + AND_EVERYONE]);
        expect(live().sessionId).toBe(SESSION);
        expect(storm()).toEqual([]);
      });

      it("keeps the old one when somebody of it comes back meanwhile", async () => {
        const { one, started } = await startInOutage(OTHER_CAMPAIGN);
        await come(ALICE);
        await finish(started);
        expect(reply(one)).toBe(ALREADY);
        database.down = false;
        await say(ALICE);
        await stored(2);
        expect(live().sessionId).toBe(SESSION);
        expect(storm()).toEqual([]);
      });

      it("says so too when the database never answers", async () => {
        await come(MALLORY);
        await posted(2);
        followTimers();
        database.slowMs = 60 * 60_000;
        const one = startCommand(MALLORY, OTHER_CAMPAIGN);
        const started = run(one);
        await until(() => one.editReply.mock.calls.length > 0, 500);
        await come(ALICE);
        await finish(started, 1_000);
        expect(one.followUp.mock.lastCall![0]).toMatchObject({ content: ALREADY });
        expect(live().sessionId).toBe(SESSION);
        database.slowMs = 0;
      });

      it.each<[string, () => Promise<unknown>]>([
        ["a /stop", () => runStop(ALICE, 500)],
        ["her removal", async () => gateway.move(BOT, null)],
      ])("ends both by %s", async (_how, end) => {
        const { one, started } = await startInOutage(OTHER_CAMPAIGN);
        await end();
        await finish(started);
        expect(one.followUp.mock.lastCall![0].content).toMatch(/Nothing was recorded\.$/);
        expect(getActiveSession(GUILD)).toBeNull();
        database.down = false;
        // As every 5 minutes.
        await finish(Promise.allSettled(getUnfinishedShutdowns().map((close) => close())));
        gateway.joins.length = 0;
        await until(() => database.status === "transcribing", 1_000);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(storm()).toEqual([]);
        expect(gateway.joins).toEqual([]);
      });
    });

    describe("for the same one", () => {
      it("goes on where someone from the campaign's staff is, who doesn't play", async () => {
        await come(MALLORY);
        await posted(2);
        // An admin may start it, and isn't one of its members.
        database.admins = [CAROL];
        await come(CAROL);
        const one = startCommand(CAROL, TALE);
        await finish(run(one));
        expect(publicly(one)).toEqual([CARRIES_ON + AND_EVERYONE]);
        await posted(3);
        // Where the others had been told that they aren't.
        expect(said()[2]).toEqual([VOICE, CARRIES_ON + AND_EVERYONE]);
        await say(MALLORY);
        await stored(2);
        expect(live().sessionId).toBe(SESSION);
      });

      it("goes on for a typed name, and asks which one is meant for none", async () => {
        await come(CAROL);
        await posted(2);
        const none = startCommand(CAROL, null);
        await finish(run(none));
        expect(reply(none)).toContain("This server has more than one campaign.");
        expect(database.status).toBe("recording");
        database.admins = [CAROL];
        const typed = startCommand(CAROL, "the sunken  library");
        await finish(run(typed));
        expect(publicly(typed)).toEqual([CARRIES_ON + AND_EVERYONE]);
        expect(live().sessionId).toBe(SESSION);
      });

      it("comes to the channel they are in, and says who is recorded", async () => {
        await come(MALLORY);
        await posted(2);
        await goTo(ALICE, OTHER_VOICE);
        gateway.joins.length = 0;
        const one = startCommand(ALICE, TALE, "text-elsewhere");
        await finish(run(one));
        expect(gateway.joins).toEqual([OTHER_VOICE]);
        const message = `${CARRIES_ON} Everyone in <#${OTHER_VOICE}> is being recorded.`;
        expect(publicly(one)).toEqual([message]);
        await posted(4);
        expect(new Set(said().slice(2).map(String))).toEqual(
          new Set([String([VOICE, message]), String([TEXT, message])]),
        );
        await say(ALICE);
        await stored(2);
        expect(live().voiceChannelId()).toBe(OTHER_VOICE);
      });

      it("goes on waiting where she is when she can't get into their channel", async () => {
        await goTo(ALICE, OTHER_VOICE);
        gateway.answerJoins = false;
        const one = startCommand(ALICE, TALE);
        await finish(run(one), 500);
        expect(reply(one)).toBe(NO_ENTRY);
        expect(one.followUp).not.toHaveBeenCalled();
        // She asks for her own channel again, so nothing takes her there later.
        expect(gateway.joins.at(-1)).toBe(VOICE);
        gateway.answerJoins = true;
        await come(ALICE);
        await say(ALICE);
        await stored(2);
      });

      it("records nobody else while Discord doesn't show them, and goes on once it does", async () => {
        await come(MALLORY);
        await posted(2);
        const one = startCommand(ALICE, TALE);
        await finish(run(one), 500);
        expect(reply(one)).toBe("You must be in a voice channel to use this command.");
        await say(MALLORY);
        expect(heard()).toEqual([ALICE]);
        await come(ALICE);
        await posted(4);
        expect(gateway.posts).toContain(EVERYONE);
        await say(MALLORY);
        await stored(2);
      });

      it("goes on once she hears them, though Discord doesn't show them", async () => {
        await come(MALLORY);
        await posted(2);
        database.members = [];
        database.admins = [CAROL];
        await finish(run(startCommand(CAROL, TALE)), 500);
        // What someone said right before they left doesn't bring them back.
        followTimers(10_000);
        await say(CAROL);
        await stored(2);
        expect(heard()).toEqual([ALICE, CAROL]);
      });

      it("waits again once they fall silent, whatever the others do meanwhile", async () => {
        await come(MALLORY);
        await posted(2);
        database.members = [];
        database.admins = [CAROL];
        await finish(run(startCommand(CAROL, TALE)), 500);
        followTimers(10_000);
        await say(CAROL);
        await stored(2);
        // Mutes, for one.
        const heardIt = new Promise((resolve) => client.once("voiceStateUpdate", resolve));
        gateway.move(MALLORY, VOICE);
        await heardIt;
        await vi.advanceTimersByTimeAsync(70_000);
        await say(MALLORY);
        expect(heard()).toEqual([ALICE, CAROL]);
        await until(() => database.status === "transcribing", 1_000);
        expect(heard()).toEqual([ALICE, CAROL]);
      });

      it("waits again in another channel, where they weren't heard", async () => {
        await goTo(MALLORY, OTHER_VOICE);
        database.members = [];
        database.admins = [CAROL];
        await finish(run(startCommand(CAROL, TALE)), 500);
        followTimers(10_000);
        await say(CAROL);
        await stored(2);
        await goTo(BOT, OTHER_VOICE);
        await say(MALLORY);
        expect(heard()).toEqual([ALICE, CAROL]);
      });

      it("starts the time again, but not when everyone left", async () => {
        await vi.advanceTimersByTimeAsync(100_000);
        await finish(run(startCommand(ALICE, TALE)), 500);
        await vi.advanceTimersByTimeAsync(100_000);
        expect(database.status).toBe("recording");
        await until(() => database.status === "transcribing", 1_000);
        expect(database.endedAt!.getTime() - leftAt).toBeLessThan(100);
      });

      it.each([
        ["a /stop", () => runStop(ALICE)],
        ["her removal", async () => gateway.move(BOT, null)],
      ])("still ends by %s meanwhile", async (_how, end) => {
        await come(MALLORY);
        await posted(2);
        const one = startCommand(ALICE, TALE);
        const started = run(one);
        await vi.advanceTimersByTimeAsync(500);
        await end();
        await finish(started, 500);
        expect(reply(one)).toBe("This recording has already stopped.");
        await until(() => database.status === "transcribing");
        gateway.joins.length = 0;
        await come(ALICE);
        await say(MALLORY).catch(() => {});
        await vi.advanceTimersByTimeAsync(60_000);
        expect(gateway.joins).toEqual([]);
        expect(heard()).toEqual([ALICE]);
      });

      it("keeps trying to get into voice, and tells everyone when she gives up", async () => {
        await goTo(ALICE, OTHER_VOICE);
        followTimers();
        setVoice(VoiceConnectionStatus.Signalling);
        gateway.answerJoins = false;
        const one = startCommand(ALICE, TALE);
        await finish(run(one), 1_000);
        expect(reply(one)).toBe(
          "Libby can't get into your voice channel yet, so nothing is being recorded. She keeps trying, and will say so once she's recording **The Sunken Library** again.",
        );
        // Their channel, not the one she waited in.
        gateway.joins.length = 0;
        await until(() => gateway.joins.length > 0, 500);
        expect(new Set(gateway.joins)).toEqual(new Set([OTHER_VOICE]));
        await until(() => database.status === "transcribing", 1_000);
        expect(spoken("ready")).toEqual([ALICE]);
        await until(() => gateway.posts.some((post) => post.startsWith("Recording stopped.")));
      });

      it("keeps trying however long she is away", async () => {
        await goTo(ALICE, OTHER_VOICE);
        followTimers();
        setVoice(VoiceConnectionStatus.Signalling);
        gateway.answerJoins = false;
        await finish(run(startCommand(ALICE, TALE)), 1_000);
        // From then on she joins only where someone from the session is.
        followTimers(3 * 60_000);
        await vi.advanceTimersByTimeAsync(1_000);
        gateway.joins.length = 0;
        await until(() => gateway.joins.length > 0, 500);
        expect(new Set(gateway.joins)).toEqual(new Set([OTHER_VOICE]));
        expect(database.status).toBe("recording");
      });

      it("says so once she is in voice after all", async () => {
        await goTo(ALICE, OTHER_VOICE);
        followTimers();
        setVoice(VoiceConnectionStatus.Signalling);
        gateway.answerJoins = false;
        await finish(run(startCommand(ALICE, TALE)), 1_000);
        gateway.answerJoins = true;
        const before = gateway.posts.length;
        await until(() => live().voiceChannelId() === OTHER_VOICE, 1_000);
        setVoice(VoiceConnectionStatus.Ready);
        await until(() =>
          gateway.posts.slice(before).some((post) => post.includes("is back and recording again")),
        );
        await say(ALICE);
        await stored(2);
      });
    });
  });
});

describe.each([
  ["RECORDINGS_DIR", "RECORDINGS_FALLBACK_DIR"],
  ["RECORDINGS_FALLBACK_DIR", "RECORDINGS_DIR"],
])("a session in %s while %s is broken", (own, setting) => {
  let other: string;
  let otherSession: string;

  beforeEach(async () => {
    other = await mkdtemp(path.join(tmpdir(), "broken-folder-"));
    otherSession = path.join(other, GUILD, SESSION);
    await mkdir(otherSession, { recursive: true });
    vi.stubEnv(own, root);
    vi.stubEnv(setting, other);
  });
  afterEach(async () => {
    breakFolder(null);
    await chmod(otherSession, 0o700).catch(() => {});
    await rm(other, { recursive: true, force: true });
  });

  const kinds: [string, () => Promise<void>][] = [
    [
      "can't be read (EACCES)",
      async () => {
        await mkdir(otherSession, { recursive: true });
        await chmod(otherSession, 0o000);
      },
    ],
    [
      "is a file (ENOTDIR)",
      async () => {
        await rm(other, { recursive: true });
        await writeFile(other, "");
      },
    ],
    ["gives I/O errors", async () => breakFolder(other)],
    [
      "never answers",
      async () => {
        breakFolder(other, "hangs");
        await lookAtDisks();
      },
    ],
  ];

  describe.each(kinds)("because it %s", (_kind, breakIt) => {
    // Without holding up anything, and with one thread at most that waits.
    afterEach(() => {
      expect(broken.heldUp).toBe(0);
      expect(broken.waiting.length).toBeLessThanOrEqual(1);
    });

    it("is closed by /stop", async () => {
      await say(ALICE);
      await breakIt();
      await runStop();
      await until(() => database.status === "transcribing");
      expect(database.queued).toEqual([ALICE]);
      expect(await clearedAway()).toBe(true);
    });

    it("goes on after a restart", async () => {
      await say(ALICE);
      await finish(getActiveSession(GUILD)!.suspend());
      restartProcess();
      await breakIt();
      const { retries } = await finish(recoverSessions(client));
      await until(() => getActiveSession(GUILD) !== null);
      await finish(retries);
      expect(database.status).toBe("recording");
    });

    it("has its clips saved by the pass once it is closed", async () => {
      database.uploadsFail = true;
      await say(ALICE);
      await runStop();
      await until(() => database.status !== "recording" && !getActiveSession(GUILD));
      database.uploadsFail = false;
      await breakIt();
      await finish(retryUnsavedClips([other, root]));
      expect(database.queued).toEqual([ALICE]);
      expect(await clearedAway()).toBe(true);
    });
  });

  it("waits rather than record on when its own folder takes no notes", async () => {
    await say(ALICE);
    database.down = true;
    breakFolder(null);
    await mkdir(path.join(sessionDir, "stopped.json"));
    await runStop();
    expect(await readdir(otherSession)).toContain("stopped.json");
    // This process knows where the note went, though the own folder is fine again.
    await rm(path.join(sessionDir, "stopped.json"), { recursive: true });
    breakFolder(other);
    expect(() => readStopMark(sessionDir)).toThrow("EIO");
    breakFolder(null);
    expect(readStopMark(sessionDir)).not.toBeNull();
    database.down = false;
  });
});

const filesIn = async (folder: string) =>
  (await readdir(path.join(sessionDir, folder)).catch(() => []))
    .map((file) => path.extname(file))
    .toSorted();

// It works, as a full journal or a busy network disk does: only what is written out waits.
describe("a disk that takes long to flush a file", () => {
  afterEach(() => {
    disk.slow = false;
    for (const flushed of disk.flushes.splice(0)) flushed();
  });

  it.each([
    [8, "there"],
    [8, "away"],
    [20, "away"],
  ])(
    "costs no clip and holds up no /stop when that takes %s seconds, with the database %s",
    async (seconds, where) => {
      const end = realNow() + seconds * 1_000;
      disk.slow = true;
      const away = where === "away";
      database.down = away;
      // As at a /start, and every 5 minutes.
      const testing = findRecordingsDir(GUILD);
      let clips = 0;
      while (realNow() < end) {
        await say(ALICE);
        clips++;
        await lookAtDisks();
        expect(isSilent(root)).toBe(false);
        // Saved at once, or noted whose it is.
        if (away) {
          const kinds = [".json", ".ogg"].flatMap((kind) =>
            Array.from({ length: clips }, () => kind),
          );
          expect(await filesIn("clips")).toEqual(kinds);
        } else await stored(clips);
        await sleep(400);
      }
      expect(clips).toBeGreaterThan(seconds);
      database.down = false;
      const stopping = realNow();
      await runStop();
      await finishClosing();
      expect(realNow() - stopping).toBeLessThan(5_000);
      // Which the disk has still not flushed.
      expect(disk.flushes.length).toBeGreaterThan(0);
      expect(database.queued).toHaveLength(clips);
      expect(await filesIn("unusable")).toEqual([]);
      disk.slow = false;
      for (const flushed of disk.flushes.splice(0)) flushed();
      expect(await testing).not.toBeNull();
    },
    60_000,
  );
});

const finishClosing = () => until(() => database.status === "transcribing");

describe("a clip on a disk that doesn't answer for a while", () => {
  let answer: () => void;
  const hang = async () => {
    const answering = Promise.withResolvers<void>();
    answer = answering.resolve;
    await lookAtDisks(() => answering.promise);
  };
  afterEach(() => answer());

  it("is the session's after a crash, though the database never heard of it", async () => {
    await hang();
    database.down = true;
    await say(ALICE);
    expect(await filesIn("clips")).toEqual([".ogg"]);
    answer();
    await untilAnswering(root);
    await vi.waitFor(async () => expect(await filesIn("clips")).toEqual([".json", ".ogg"]));
    // Dies here.
    getActiveSession(GUILD)!
      .suspend()
      .catch(() => {});
    restartProcess();
    database.down = false;
    const { retries } = await finish(recoverSessions(client));
    await until(() => database.queued.length === 1);
    await finish(retries);
    expect(await filesIn("unusable")).toEqual([]);
  });

  it("is saved once the disk answers, while the session goes on", async () => {
    await hang();
    await say(ALICE);
    await say(ALICE);
    expect(database.queued).toEqual([]);
    answer();
    await stored(2);
    expect(database.status).toBe("recording");
    expect(getActiveSession(GUILD)).not.toBeNull();
  });

  it("is saved at the end of the session when that comes first", async () => {
    await hang();
    await say(ALICE);
    const stopped = runStop();
    await sleep(100);
    answer();
    await stopped;
    await finishClosing();
    expect(database.queued).toEqual([ALICE]);
  });
});
