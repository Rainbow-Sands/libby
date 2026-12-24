import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAudioStorage } from "../../storage/src/object-storage.ts";
import { db } from "./client.ts";
import { beginClosingSession, finishClosingSession } from "./recording.ts";
import { sessions } from "./schema.ts";
import { type RecordingFixture, recordClip, segment, startRecording } from "./testing/fixtures.ts";

// The bot's pass over clips it couldn't register before their session closed,
// with the clock of its computer set back an hour before that.

for (const name of ["DISCORD_TOKEN", "WEB_URL", "S3_BUCKET_ARTIFACT", "S3_BUCKET_AUDIO"]) {
  vi.stubEnv(name, "test");
}
vi.stubEnv("S3_REGION", "test");
vi.stubEnv("SECRETS_KEY", "0".repeat(64));
const { retryUnsavedClips } = await import("../../discord/src/unsaved-clips.ts");

const HOUR = 60 * 60_000;
let root: string;
let recording: RecordingFixture;
let sessionDir: string;

beforeEach(async () => {
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined);
  }
  vi.spyOn(getAudioStorage(), "uploadBytes").mockResolvedValue(undefined);
  root = await mkdtemp(path.join(tmpdir(), "late-clips-pass-"));
  recording = await startRecording();
  sessionDir = path.join(root, "guild-1", recording.sessionId);
  await db
    .update(sessions)
    .set({ sessionDir, guildId: "guild-1" })
    .where(eq(sessions.id, recording.sessionId));
  // Its transcription goes on meanwhile.
  await recordClip(recording, "registered");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function leaveClip(segmentId: string, runId = recording.runId) {
  const clips = path.join(sessionDir, "clips");
  await mkdir(clips, { recursive: true });
  const sidecar = {
    segmentId,
    runId,
    audioFile: `clips/${segmentId}.ogg`,
    timestamp: new Date(Date.now() + HOUR - 60_000).toISOString(),
    endedAt: new Date(Date.now() + HOUR - 50_000).toISOString(),
    userId: "alice",
    username: "alice",
  };
  await writeFile(path.join(clips, `${segmentId}.ogg`), Buffer.alloc(4096));
  await writeFile(path.join(clips, `${segmentId}.json`), JSON.stringify(sidecar));
}

async function close() {
  await beginClosingSession(recording.sessionId, recording.runId);
  await finishClosingSession(recording.sessionId, recording.runId);
}

const clip = (segmentId: string) => segment(recording.sessionId, segmentId);

it("saves one whose sidecar can be read only after the close", async () => {
  await leaveClip("late");
  const sidecar = path.join(sessionDir, "clips", "late.json");
  await rename(sidecar, `${sidecar}.unreadable`);
  await close();
  await rename(`${sidecar}.unreadable`, sidecar);
  await retryUnsavedClips(root);
  expect(await clip("late")).toMatchObject({
    audioStatus: "ready",
    transcriptionStatus: "pending",
  });
});

it("saves one whose disk was missing until after the close", async () => {
  await leaveClip("late");
  await rename(root, `${root}-away`);
  await close();
  await rename(`${root}-away`, root);
  await retryUnsavedClips(root);
  expect(await clip("late")).toMatchObject({
    audioStatus: "ready",
    transcriptionStatus: "pending",
  });
});

it("deletes one when an admin stopped the session before it seems to begin", async () => {
  await leaveClip("late");
  await close();
  await db
    .update(sessions)
    .set({ recordingStoppedAt: new Date() })
    .where(eq(sessions.id, recording.sessionId));
  await retryUnsavedClips(root);
  expect(await clip("late")).toBeUndefined();
  // Nothing is left of the session on the disk.
  expect(await readdir(path.join(root, "guild-1"))).toEqual([]);
});

it("sets one of another session aside, and doesn't save it", async () => {
  const other = await startRecording();
  await leaveClip("stray", other.runId);
  await close();
  await retryUnsavedClips(root);
  expect(await clip("stray")).toBeUndefined();
  expect(await readdir(path.join(sessionDir, "unusable"))).toContain("stray.ogg");
});
