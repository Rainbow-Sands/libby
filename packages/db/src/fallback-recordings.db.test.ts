import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { db } from "./client.ts";
import { beginClosingSession, finishClosingSession } from "./recording.ts";
import { sessions, undeletedClips } from "./schema.ts";
import { segment, startRecording } from "./testing/fixtures.ts";
import { listUndeletedClips } from "./undeleted-clips.ts";

// After a restart, with one session in each of the bot's two recordings folders:
// the clips of people from outside a session go in both.

for (const name of ["DISCORD_TOKEN", "WEB_URL", "S3_BUCKET_ARTIFACT", "S3_BUCKET_AUDIO"]) {
  vi.stubEnv(name, "test");
}
vi.stubEnv("S3_REGION", "test");
vi.stubEnv("SECRETS_KEY", "0".repeat(64));
const { retryUnsavedClips } = await import("../../discord/src/unsaved-clips.ts");
const { refusedRemovals } = await import("../../discord/src/clip-files.ts");
const { nameRecordingsDisk } = await import("../../discord/src/clip-folder.ts");
const { noteRemovedClips, readRemovedClips } = await import("../../discord/src/removed-clips.ts");
const { recordingsDirs } = await import("../../discord/src/recordings-dir.ts");

let base: string;
let usual: string;
let fallback: string;

beforeEach(async () => {
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined);
  }
  base = await mkdtemp(path.join(tmpdir(), "fallback-recordings-"));
  usual = path.join(base, "usual");
  fallback = path.join(base, "fallback");
  vi.stubEnv("RECORDINGS_DIR", usual);
  vi.stubEnv("RECORDINGS_FALLBACK_DIR", fallback);
});
afterEach(async () => {
  refusedRemovals.clear();
  await rm(base, { recursive: true, force: true });
});

// A closed session with a stranger's clip that isn't uploaded.
async function closedSession(root: string) {
  const { sessionId, runId } = await startRecording();
  const sessionDir = path.join(root, "guild-1", sessionId);
  const clips = path.join(sessionDir, "clips");
  await mkdir(clips, { recursive: true });
  await db
    .update(sessions)
    .set({ sessionDir, guildId: "guild-1", recordingsDisk: nameRecordingsDisk(root) })
    .where(eq(sessions.id, sessionId));
  await beginClosingSession(sessionId, runId);
  await finishClosingSession(sessionId, runId);
  const segmentId = `stranger-${sessionId}`;
  const sidecar = {
    segmentId,
    runId,
    audioFile: `clips/${segmentId}.ogg`,
    userId: "stranger",
    username: "stranger",
    timestamp: new Date().toISOString(),
  };
  await writeFile(path.join(clips, `${segmentId}.json`), JSON.stringify(sidecar));
  await writeFile(path.join(clips, `${segmentId}.ogg`), Buffer.alloc(4096));
  return { sessionId, sessionDir, clips, segmentId };
}
const pass = () => retryUnsavedClips(recordingsDirs());

it("removes a stranger's clips in both folders, and saves none", async () => {
  const both = [await closedSession(usual), await closedSession(fallback)];
  for (const { sessionDir, segmentId } of both) noteRemovedClips(sessionDir, [segmentId], ["al"]);
  await pass();
  for (const { sessionId, segmentId } of both) {
    expect(await segment(sessionId, segmentId)).toMatchObject({ audioStatus: "discarded" });
  }
  expect(await readdir(path.join(usual, "guild-1"))).toEqual([]);
  expect(await readdir(path.join(fallback, "guild-1"))).toEqual([]);
});

it.each([
  ["usual", "fallback"],
  ["fallback", "usual"],
])("does so too when the %s folder takes no note, but the %s one does", async (own) => {
  const [root, other] = own === "usual" ? [usual, fallback] : [fallback, usual];
  const { sessionId, sessionDir, segmentId } = await closedSession(root);
  // What there was room for before is an earlier, shorter list.
  noteRemovedClips(sessionDir, ["earlier"], ["al"]);
  await chmod(sessionDir, 0o555);
  noteRemovedClips(sessionDir, ["earlier", segmentId], ["al"]);
  expect(readRemovedClips(sessionDir)).toEqual(["earlier", segmentId]);
  await chmod(sessionDir, 0o755);
  await pass();
  expect(await segment(sessionId, segmentId)).toMatchObject({ audioStatus: "discarded" });
  expect(await readdir(path.join(root, "guild-1"))).toEqual([]);
  expect(await readdir(path.join(other, "guild-1"))).toEqual([]);
});

it("lists a stranger's clip in the fallback folder that the disk won't delete", async () => {
  const { sessionId, sessionDir, clips, segmentId } = await closedSession(fallback);
  noteRemovedClips(sessionDir, [segmentId], ["al"]);
  await chmod(clips, 0o555);
  await pass();
  await db.update(undeletedClips).set({ since: sql`now() - interval '2 hours'` });
  expect(await listUndeletedClips()).toMatchObject([{ sessionId, segmentIds: [segmentId] }]);
  await chmod(clips, 0o755);
  await pass();
  expect(await listUndeletedClips()).toEqual([]);
});
