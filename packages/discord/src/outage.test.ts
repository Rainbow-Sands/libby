// A whole outage, with the real recorder, clip files, shutdown and passes of
// unsaved-clips.ts around a small database that can be unreachable.
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Client, VoiceBasedChannel } from "discord.js";
import type { ResumedSession } from "./session.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { database, fakeDb, fakeWorker, resetDatabase } from "./testing/fake-database.ts";
import {
  type FakeClipEncoder,
  FakeOpusDecoder,
  FakeVoiceConnection,
  runUntilSettled,
  settle,
} from "./testing/fake-voice.ts";

const SESSION = "session-1";
const RUN = "run-1";

vi.mock("@rainbot/worker", () => fakeWorker);
vi.mock("@rainbot/db", () => fakeDb);
vi.mock("./recording-notice.ts", () => ({ closeRecordingNotice: async () => {} }));
vi.mock("./env.ts", () => ({ EMPTY_CHANNEL_GRACE_MS: 120_000 }));
vi.mock("prism-media", () => ({ default: { opus: { Decoder: FakeOpusDecoder } } }));
vi.mock("./clip-encoder.ts", async (importOriginal) => {
  const { FakeClipEncoder } = await import("./testing/fake-voice.ts");
  return {
    ...(await importOriginal<typeof import("./clip-encoder.ts")>()),
    // Like ffmpeg, it has written part of the clip long before it is done.
    spawnClipEncoder: (file: string) => {
      const encoder = new FakeClipEncoder(file);
      writeFileSync(file, Buffer.alloc(2048));
      encoders.push(encoder);
      return encoder;
    },
  };
});
const encoders = vi.hoisted(() => [] as FakeClipEncoder[]);
// Since when she is out of voice.
const away = vi.hoisted(() => ({ since: null as Date | null }));
const connection = vi.hoisted(() => ({ current: null as FakeVoiceConnection | null }));
vi.mock("./voice-connection.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./voice-connection.ts")>()),
  joinRecordingVoiceChannel: () => (connection.current = new FakeVoiceConnection()),
  superviseVoiceConnection: (
    _connection: unknown,
    _label: string,
    on: { onJoined?: () => void },
  ) => {
    on.onJoined?.();
    return { mayRecord: () => true, awaySince: () => away.since, stop: () => {} };
  },
}));
vi.mock("./voice-channel-watch.ts", () => ({
  watchVoiceChannel: () => ({ stop: () => {}, checkNow: () => {} }),
}));

const { attachRecordingSession, SPLIT_ANYWAY_MS } = await import("./session.ts");
const { nameRecordingsDisk } = await import("./clip-folder.ts");
const { busyClips, removeSavedClips, removeStrangersClips, saveUnsavedClips } =
  await import("./clip-files.ts");
const { listEarlierPeople } = await import("./session-people.ts");
const { retryUnsavedClips } = await import("./unsaved-clips.ts");
const { getActiveSession, getUnfinishedShutdowns, setActiveSession } =
  await import("./recording.ts");

let root: string;
// Every recorder a test attached. One it counts as killed still runs, and must
// not reach the next test's database.
const recorders: { end: () => Promise<unknown> }[] = [];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  resetDatabase();
  encoders.length = 0;
  away.since = null;
  root = await mkdtemp(path.join(tmpdir(), "outage-test-"));
});

afterEach(async () => {
  database.down = false;
  await runUntilSettled(Promise.allSettled(recorders.splice(0).map(({ end }) => end())));
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function attach(resumed: ResumedSession | null = null) {
  const sessionDir = path.join(root, "guild-1", SESSION);
  attachRecordingSession(
    Object.assign(new EventEmitter(), { guilds: { cache: new Map() } }) as unknown as Client,
    {
      guild: { voiceAdapterCreator: {}, members: { cache: new Map() } },
    } as unknown as VoiceBasedChannel,
    "guild-1",
    "voice-1",
    SESSION,
    RUN,
    sessionDir,
    "campaign-1",
    resumed,
  );
  recorders.push(getActiveSession("guild-1")!);
  return { receiver: connection.current!.receiver, sessionDir };
}

describe("a database that is down past the end of a session", () => {
  it("costs no clip: the next pass once it is back saves and transcribes them", async () => {
    const { receiver, sessionDir } = attach();
    const audio = Buffer.alloc(4096, "speech");

    database.down = true;
    receiver.speak("alice", audio);
    receiver.fallSilent("alice");
    receiver.speak("bob", audio);
    await expect(runUntilSettled(getActiveSession("guild-1")!.end())).rejects.toThrow(
      "could not be closed",
    );

    // Another pass while it is still down loses nothing either.
    await runUntilSettled(retryUnsavedClips(root));
    expect(await readdir(path.join(sessionDir, "clips"))).toHaveLength(4);
    expect(database).toMatchObject({ status: "recording", queued: [] });

    database.down = false;
    await runUntilSettled(retryUnsavedClips(root));

    expect(database.queued.toSorted()).toEqual(["alice", "bob"]);
    expect(database.status).toBe("transcribing");
    expect(getUnfinishedShutdowns()).toEqual([]);
    expect(await readdir(path.join(root, "guild-1"))).toEqual([]);
  });
});

const statuses = () => [...database.rows.values()].map((row) => row.audioStatus);

async function until(check: () => Promise<boolean> | boolean) {
  for (let i = 0; i < 500 && !(await check()); i++) {
    await runUntilSettled(settle());
    await sleep(2);
  }
  expect(await check()).toBe(true);
}

describe("a disk with the recordings that goes away", () => {
  const elsewhere = () => `${root}-elsewhere`;
  afterEach(() => rm(elsewhere(), { recursive: true, force: true }));
  const audio = Buffer.alloc(4096, "speech");
  const pass = () => runUntilSettled(retryUnsavedClips(root));
  const end = () => runUntilSettled(getActiveSession("guild-1")!.end());

  function start() {
    database.recordingsDisk = nameRecordingsDisk(root);
    const attached = attach();
    database.session = {
      id: SESSION,
      campaignId: "campaign-1",
      campaignName: "The Sunken Library",
      channelId: "voice-1",
      sessionDir: attached.sessionDir,
      runId: RUN,
      status: "recording",
      startedAt: new Date(),
      lastHeartbeatAt: null,
      voiceLostAt: null,
    };
    return attached;
  }

  // Alice's clip can't be saved, so its file stays.
  async function leaveClip({ receiver, sessionDir }: ReturnType<typeof attach>) {
    receiver.speak("alice", audio);
    // Until its sidecar is gone, once the database has the clip.
    const files = () => readdir(path.join(sessionDir, "clips"));
    await until(async () => (await files()).length === 1);
    expect(statuses()).toEqual(["recording"]);
    database.down = true;
    receiver.fallSilent("alice");
    await runUntilSettled(settle());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await files()).toHaveLength(1);
  }

  async function unmount(mountPoint = true) {
    await rename(root, elsewhere());
    if (mountPoint) await mkdir(root);
  }

  // What was written to the mount point is hidden by the disk, not deleted.
  async function mount() {
    const hidden = `${root}-hidden`;
    await rename(root, hidden).catch(() => undefined);
    await rename(elsewhere(), root);
    return hidden;
  }

  it.each([
    ["with its mount point", false],
    ["leaving an empty folder", true],
  ])("costs no clip once it is back, however long that takes: %s", async (_how, mountPoint) => {
    await leaveClip(start());
    await unmount(mountPoint);
    database.down = false;
    // The note of the stop makes the folders of the server and the session.
    await end();
    expect(await readdir(root)).toContain("guild-1");
    await pass();
    database.closedLongAgo = true;
    await pass();
    expect(database.status).toBe("transcribing");
    expect(statuses()).toEqual(["recording"]);

    await rm(await mount(), { recursive: true, force: true });
    await pass();
    expect(database.queued).toEqual(["alice"]);
    expect(await readdir(path.join(root, "guild-1"))).toEqual([]);
  });

  it.each([
    ["made again there when it was missing before", { at: "2026-01-01T00:00:00Z" }],
    ["left there empty", null],
  ])("takes no clip for lost by a folder on the mount point: %s", async (_how, madeAgain) => {
    const attached = start();
    await leaveClip(attached);
    await unmount();
    await mkdir(path.join(attached.sessionDir, "clips"), { recursive: true });
    if (madeAgain) {
      const note = path.join(attached.sessionDir, "folder-made-again.json");
      writeFileSync(note, JSON.stringify(madeAgain));
    }
    database.down = false;
    await end();
    await pass();
    database.closedLongAgo = true;
    await pass();
    expect(statuses()).toEqual(["recording"]);
    const said = vi.mocked(console.error).mock.calls.filter(([text]) => /isn't in/.test(text));
    expect(said).toHaveLength(1);

    await rm(await mount(), { recursive: true, force: true });
    await pass();
    expect(database.queued).toEqual(["alice"]);
  });

  it("costs no clip when the session goes on without it, before or after that", async () => {
    await leaveClip(start());
    setActiveSession("guild-1", null);
    busyClips.clear();
    await unmount();
    database.down = false;
    const { receiver } = attach({
      people: ["alice", "bob"],
      peopleComplete: true,
      awaySince: new Date(),
      campaignName: "The Sunken Library",
    });
    receiver.speak("bob", audio);
    receiver.fallSilent("bob");
    await until(() => database.queued.length === 1);
    await end();
    database.closedLongAgo = true;
    await pass();
    expect(database.queued).toEqual(["bob"]);
    expect(statuses().toSorted()).toEqual(["ready", "recording"]);

    await rm(await mount(), { recursive: true, force: true });
    await pass();
    expect(database.queued).toEqual(["bob", "alice"]);
  });

  it.each([
    ["without a folder", { folder: false, id: "the disk's", complete: false }],
    ["with an empty folder", { folder: true, id: "the disk's", complete: false }],
    ["with one, not knowing which disk", { folder: true, id: null, complete: true }],
    ["started on the mount point", { folder: true, id: "the mount point's", complete: true }],
  ])("ends a session no earlier than a clip the database never had: %s", async (_how, left) => {
    const { receiver, sessionDir } = start();
    const lastBeat = new Date();
    await sleep(5);
    database.down = true;
    receiver.speak("alice", audio);
    receiver.fallSilent("alice");
    await runUntilSettled(settle());
    const [sidecar] = (await readdir(path.join(sessionDir, "clips"))).filter((file) =>
      file.endsWith(".json"),
    );
    const { timestamp } = JSON.parse(
      await readFile(path.join(sessionDir, "clips", sidecar!), "utf8"),
    ) as { timestamp: string };
    // A restart is never over within the millisecond the clip began in.
    await sleep(5);
    setActiveSession("guild-1", null);
    busyClips.clear();
    // Else its next try to register the clip would save it, maybe halfway
    // through the pass below.
    vi.clearAllTimers();
    await unmount();
    if (left.folder) await mkdir(path.join(sessionDir, "clips"), { recursive: true });
    if (left.id === null) database.recordingsDisk = null;
    else if (left.id === "the mount point's") database.recordingsDisk = nameRecordingsDisk(root);
    database.down = false;

    // The last she recorded, as far as the database knows.
    away.since = lastBeat;
    const { people, complete } = await listEarlierPeople(SESSION, sessionDir);
    // Else Alice would count as a stranger.
    expect(complete).toBe(left.complete);
    attach({
      people,
      peopleComplete: complete,
      awaySince: lastBeat,
      campaignName: "The Sunken Library",
    });
    await end();
    // The session doesn't end before one of its clips began.
    expect(database.endedAt!.getTime()).toBeGreaterThan(Date.parse(timestamp));

    await rm(await mount(), { recursive: true, force: true });
    // While the killed recorder is still saving the clip, a pass leaves it alone.
    await until(async () => {
      await pass();
      return database.queued.length > 0;
    });
    expect(database.queued).toEqual(["alice"]);
  });

  it("still saves a clip an admin went on without, once it is back", async () => {
    await leaveClip(start());
    await unmount();
    database.down = false;
    await end();
    // "Go on without it" on the failures page, and the session finished.
    for (const row of database.rows.values()) row.audioStatus = "failed";
    database.status = "done";
    await pass();
    expect(statuses()).toEqual(["failed"]);
    await rm(await mount(), { recursive: true, force: true });
    await pass();
    expect(statuses()).toEqual(["ready"]);
    expect(await readdir(path.join(root, "guild-1"))).toEqual([]);
  });

  it("keeps a clip that was begun without it when it is back before the clip ends", async () => {
    const { receiver, sessionDir } = start();
    await unmount();
    receiver.speak("alice", audio);
    await until(() => statuses().length === 1);
    // Its sidecar goes once the database has it, and must not be left behind.
    const files = () => readdir(path.join(sessionDir, "clips"));
    await until(async () => (await files()).length === 1);
    const hidden = await mount();
    // The encoder still has the file on the mount point.
    const [clip] = encoders;
    Object.assign(clip!, { outputPath: clip!.outputPath.replace(root, hidden) });
    receiver.fallSilent("alice");
    await runUntilSettled(settle());
    await end();
    expect(statuses()).toEqual(["failed"]);
    await pass();

    // Unmounted again, it is saved.
    await rename(root, elsewhere());
    await rename(hidden, root);
    expect(await files()).toHaveLength(1);
    await pass();
    expect(database.queued).toEqual(["alice"]);
  });

  it("records on in a new folder", async () => {
    const attached = start();
    await leaveClip(attached);
    database.down = false;
    await unmount();
    attached.receiver.speak("bob", audio);
    attached.receiver.fallSilent("bob");
    await until(() => database.queued.length === 1);
    expect(statuses()).toEqual(["recording", "ready"]);
    await end();
    await rm(await mount(), { recursive: true, force: true });
    await pass();
    expect(database.queued).toEqual(["bob", "alice"]);
  });

  it("never brings back a stranger's clip that was taken out meanwhile", async () => {
    const { receiver, sessionDir } = start();
    database.down = true;
    receiver.speak("mallory", audio);
    receiver.fallSilent("mallory");
    await runUntilSettled(settle());
    const names = (await readdir(path.join(sessionDir, "clips"))).map((file) => path.parse(file));
    expect(names.map(({ ext }) => ext).toSorted()).toEqual([".json", ".ogg"]);
    await unmount();
    database.down = false;
    await removeStrangersClips(SESSION, sessionDir, [names[0]!.name]);
    await end();
    await rm(await mount(), { recursive: true, force: true });
    await pass();
    expect(database.queued).toEqual([]);
    expect(await readdir(path.join(root, "guild-1"))).toEqual([]);
  });
});

describe("a pass that runs while a long clip is split", () => {
  it.each([
    ["with the database up", false],
    ["with the database just back", true],
  ])("touches neither half, %s", async (_case, wasDown) => {
    const { receiver, sessionDir } = attach();
    database.down = wasDown;
    const audio = Buffer.alloc(4096, "speech");
    receiver.speak("alice", audio);
    // The first half is still being written out when the second begins.
    encoders[0]!.outcome = "hang";
    await vi.advanceTimersByTimeAsync(SPLIT_ANYWAY_MS);
    expect(encoders).toHaveLength(2);
    receiver.speak("alice", audio);
    // Not split again, however much time passes while the disk is slow.
    receiver.pause("alice");
    database.down = false;
    const files = await readdir(path.join(sessionDir, "clips"));

    await runUntilSettled(retryUnsavedClips(root));
    // Even if it took the session for one to save.
    await runUntilSettled(saveUnsavedClips(SESSION, RUN, sessionDir));
    await removeSavedClips(SESSION, sessionDir);

    expect(database.queued).toEqual([]);
    const clips = files.filter((file) => file.endsWith(".ogg"));
    expect(clips).toHaveLength(2);
    expect(await readdir(path.join(sessionDir, "clips"))).toEqual(expect.arrayContaining(clips));

    encoders[0]!.kill();
    await settle();
    await runUntilSettled(getActiveSession("guild-1")!.end());
    expect(database.queued).toEqual(["alice", "alice"]);
  });
});
