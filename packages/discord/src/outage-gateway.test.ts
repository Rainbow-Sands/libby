// The network goes away under a live session, and the gateway and the database
// with it: the real discord.js client, recorder, clip files, recovery and pass
// of unsaved-clips.ts, around a local gateway and a small database. The voice
// server is not real: a test says when the voice connection is up.
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { getVoiceConnection, VoiceConnectionStatus } from "@discordjs/voice";
import type { Client, VoiceBasedChannel } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { database, fakeDb, fakeWorker, resetDatabase } from "./testing/fake-database.ts";
import { ALICE, BOT, FakeGateway, GUILD, MALLORY, VOICE } from "./testing/fake-gateway.ts";
import { settle } from "./testing/fake-voice.ts";

const SESSION = "session-1";
const RUN = "run-1";

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });
vi.mock("@rainbot/db", () => fakeDb);
vi.mock("@rainbot/worker", () => fakeWorker);
vi.mock("./env.ts", () => ({ EMPTY_CHANNEL_GRACE_MS: 120_000 }));
vi.mock("./recording-notice.ts", () => ({ closeRecordingNotice: async () => true }));
vi.mock("./commands/recording-control.ts", () => ({
  checkRecordingControl: async () => ({ allowed: true }),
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

const { stop } = await import("./commands/stop.ts");
const { endRecovery } = await import("./pending-recovery.ts");
const { attachRecordingSession } = await import("./session.ts");
const { busyClips } = await import("./clip-files.ts");
const { readRemovedClips } = await import("./removed-clips.ts");
const { recoverSessions } = await import("./recovery.ts");
const { restartedMessage, STRANGERS_REASON, voiceLostNotice } =
  await import("./voice-connection.ts");
const { retryUnsavedClips } = await import("./unsaved-clips.ts");
const { getActiveSession, getUnfinishedShutdowns, removeUnfinishedShutdown, setActiveSession } =
  await import("./recording.ts");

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

// The bot's clock runs ten times as fast as the sockets and the disk, which are
// real, as is the client's wait before it reconnects.
async function until(check: () => boolean): Promise<void> {
  const deadline = performance.now() + 8_000;
  while (!check() && performance.now() < deadline) {
    await vi.advanceTimersByTimeAsync(50);
    await sleep(5);
  }
  expect(check()).toBe(true);
}

// Waits for uploads with the bot's clock standing still, so that a gateway that
// is down doesn't come back meanwhile.
async function stored(clips: number): Promise<void> {
  const deadline = performance.now() + 8_000;
  while (database.queued.length < clips && performance.now() < deadline) await sleep(5);
  expect(database.queued).toHaveLength(clips);
}

async function finish<T>(work: Promise<T>): Promise<T> {
  let done = false;
  void work.then(
    () => (done = true),
    () => (done = true),
  );
  await until(() => done);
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
  };
  const channel = client.guilds.cache.get(GUILD)!.channels.cache.get(VOICE) as VoiceBasedChannel;
  attachRecordingSession(client, channel, GUILD, VOICE, SESSION, RUN, sessionDir, "campaign-1");
  await until(() => client.guilds.cache.get(GUILD)!.members.me?.voice.channelId === VOICE);
  setVoice(VoiceConnectionStatus.Ready);
  gateway.joins.length = 0;
});

afterEach(async () => {
  database.down = false;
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

const clearedAway = async () => (await readdir(path.join(root, GUILD))).length === 0;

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

  // Fails to answer, as it isn't a real Discord.
  async function runStop() {
    const handled = new Promise<void>((resolve, reject) => {
      client.once("interactionCreate", (interaction) => {
        if (interaction.isChatInputCommand()) stop.handler(interaction).then(resolve, reject);
      });
    });
    gateway.command("stop", ALICE);
    await finish(handled);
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
    await finish(
      getActiveSession(GUILD)!
        .end()
        .catch(() => undefined),
    );
    expect(isInVoice(ALICE)).toBe(true);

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
    ["nobody had spoken", false],
    ["the list of removed clips could not be written", true],
  ])("doesn't go back to the strangers it ended among, when %s", async (_case, spoke) => {
    if (spoke) await mkdir(path.join(sessionDir, "removed-clips.json.tmp"), { recursive: true });
    database.down = true;
    gateway.drop(false);
    gateway.voice.clear();
    gateway.voice.set(MALLORY, { channelId: VOICE, sessionId: "m" });
    setVoice(VoiceConnectionStatus.Signalling);
    setVoice(VoiceConnectionStatus.Ready);
    if (spoke) await say(MALLORY);
    await until(() => getUnfinishedShutdowns().length > 0);
    expect(readRemovedClips(sessionDir)).toBeNull();
    await until(() => isInVoice(MALLORY));

    if (spoke) await rm(path.join(sessionDir, "removed-clips.json.tmp"), { recursive: true });
    await restartInOutage();
    await staysClosed();
    expect(database.queued).toEqual([]);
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

    it("records nobody when a stranger comes, and ends", async () => {
      gateway.move(MALLORY, VOICE, "m");
      await until(() => isInVoice(MALLORY));
      if (connection()) await say(MALLORY);
      await until(() => database.status === "transcribing");
      expect([...database.rows.values()].map((row) => row.userId)).toEqual([ALICE]);
      await until(() => gateway.posts.length > 0);
      expect(gateway.posts).toEqual([voiceLostNotice(STRANGERS_REASON)]);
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
