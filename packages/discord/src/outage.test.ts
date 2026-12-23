// A whole outage, with the real recorder, clip files, shutdown and passes of
// unsaved-clips.ts around a small database that can be unreachable.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Client, VoiceBasedChannel } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SegmentRef } from "@rainbot/worker";
import { FakeOpusDecoder, FakeVoiceConnection, runUntilSettled } from "./testing/fake-voice.ts";

const RUN = "run-1";

interface Row extends SegmentRef {
  audioStatus: "recording" | "ready";
}

const database = {
  down: false,
  status: "recording",
  rows: new Map<string, Row>(),
  // Clips queued for transcription, by who spoke.
  queued: [] as string[],
};

async function reach(): Promise<void> {
  if (!database.down) return;
  throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
}

function register(ref: SegmentRef) {
  database.rows.set(ref.segmentId, { ...ref, audioStatus: "recording" });
}

vi.mock("@rainbot/worker", () => ({
  registerAudioSegment: async (_session: string, _run: string, ref: SegmentRef) => {
    await reach();
    register(ref);
  },
  registerLateAudioSegments: async (_session: string, _run: string, refs: SegmentRef[]) => {
    await reach();
    refs.forEach(register);
    return { refused: [], unusable: [] };
  },
  completeAudioSegment: async (_session: string, _run: string, file: string, ref: SegmentRef) => {
    await reach();
    database.rows.get(ref.segmentId)!.audioStatus = "ready";
    database.queued.push(ref.userId);
    await rm(file);
  },
  discardAudioSegment: reach,
  beginSessionShutdown: async () => {
    await reach();
    database.status = "closing";
  },
  finishSessionShutdown: async () => {
    await reach();
    database.status = "transcribing";
  },
}));
vi.mock("@rainbot/db", () => ({
  SessionNotRecordingError: class extends Error {},
  isDataError: () => false,
  getAudioSegmentsForRecovery: async () => {
    await reach();
    return [...database.rows.values()].map((row) => ({
      ...row,
      runId: RUN,
      audioObjectKey: `audio/${row.segmentId}.ogg`,
    }));
  },
  getSegmentAudioStatuses: async () => {
    await reach();
    return [...database.rows.values()];
  },
  getClosedSessionDirs: async () => {
    await reach();
    return [];
  },
  getDeletedSessionIds: async () => {
    await reach();
    return [];
  },
  getSessionsMissingOnlyLateClips: async () => {
    await reach();
    return [];
  },
  getProcessingRun: async () => null,
  recordRecordingHeartbeat: async () => {
    await reach();
    return true;
  },
}));
vi.mock("./recording-notice.ts", () => ({ closeRecordingNotice: async () => {} }));
vi.mock("./env.ts", () => ({ EMPTY_CHANNEL_GRACE_MS: 120_000 }));
vi.mock("prism-media", () => ({ default: { opus: { Decoder: FakeOpusDecoder } } }));
vi.mock("./clip-encoder.ts", async (importOriginal) => {
  const { FakeClipEncoder } = await import("./testing/fake-voice.ts");
  return {
    ...(await importOriginal<typeof import("./clip-encoder.ts")>()),
    spawnClipEncoder: (file: string) => new FakeClipEncoder(file),
  };
});
const connection = vi.hoisted(() => ({ current: null as FakeVoiceConnection | null }));
vi.mock("./voice-connection.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./voice-connection.ts")>()),
  joinRecordingVoiceChannel: () => (connection.current = new FakeVoiceConnection()),
  superviseVoiceConnection: () => () => {},
}));
vi.mock("./voice-channel-watch.ts", () => ({
  watchVoiceChannel: () => ({ stop: () => {}, checkNow: () => {} }),
}));

const { attachRecordingSession } = await import("./session.ts");
const { retryUnsavedClips } = await import("./unsaved-clips.ts");
const { getActiveSession, getUnfinishedShutdowns } = await import("./recording.ts");

let root: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  root = await mkdtemp(path.join(tmpdir(), "outage-test-"));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("a database that is down past the end of a session", () => {
  it("costs no clip: the next pass once it is back saves and transcribes them", async () => {
    const sessionDir = path.join(root, "guild-1", "session-1");
    attachRecordingSession(
      {} as Client,
      {
        guild: { voiceAdapterCreator: {}, members: { cache: new Map() } },
      } as unknown as VoiceBasedChannel,
      "guild-1",
      "voice-1",
      "session-1",
      RUN,
      sessionDir,
      "campaign-1",
    );
    const { receiver } = connection.current!;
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
