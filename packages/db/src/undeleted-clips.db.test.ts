import { chmod, mkdir, mkdtemp, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { noteRemovedClips } from "../../discord/src/removed-clips.ts";
import { db } from "./client.ts";
import { beginClosingSession, finishClosingSession } from "./recording.ts";
import { sessions, undeletedClips, users } from "./schema.ts";
import { countOpenSessionProblems } from "./session-problems.ts";
import { segment, startRecording } from "./testing/fixtures.ts";
import {
  listUndeletedClips,
  markUndeletedClipsHandled,
  reopenUndeletedClips,
} from "./undeleted-clips.ts";
import { getUnusedClips } from "./unused-clips.ts";

// The bot's pass over strangers' clips that its disk won't delete, with what the
// failures page reads of it.

for (const name of ["DISCORD_TOKEN", "WEB_URL", "S3_BUCKET_ARTIFACT", "S3_BUCKET_AUDIO"]) {
  vi.stubEnv(name, "test");
}
vi.stubEnv("S3_REGION", "test");
vi.stubEnv("SECRETS_KEY", "0".repeat(64));
const { retryUnsavedClips } = await import("../../discord/src/unsaved-clips.ts");
const { refusedRemovals } = await import("../../discord/src/clip-files.ts");
const { noteUndeletedClips } = await import("../../discord/src/undeleted-clips.ts");
const { nameRecordingsDisk } = await import("../../discord/src/clip-folder.ts");

let root: string;
let sessionId: string;
let runId: string;
let sessionDir: string;
let folder: string;

beforeEach(async () => {
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined);
  }
  root = await mkdtemp(path.join(tmpdir(), "undeleted-clips-"));
  const recording = await startRecording();
  ({ sessionId, runId } = recording);
  sessionDir = path.join(root, "guild-1", sessionId);
  folder = path.join(sessionDir, "clips");
  await db
    .update(sessions)
    .set({ sessionDir, guildId: "guild-1", recordingsDisk: nameRecordingsDisk(root) })
    .where(eq(sessions.id, sessionId));
  await beginClosingSession(sessionId, recording.runId);
  await finishClosingSession(sessionId, recording.runId);
  await mkdir(folder, { recursive: true });
  await db.insert(users).values({ id: "admin", username: "Ada" }).onConflictDoNothing();
});
afterEach(async () => {
  refusedRemovals.clear();
  await chmod(folder, 0o755).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

// The disk refuses to delete them.
async function refuse(...ids: string[]) {
  for (const id of ids) await writeFile(path.join(folder, `${id}.ogg`), Buffer.alloc(4096));
  noteRemovedClips(sessionDir, ids, ["alice"]);
  await chmod(folder, 0o555);
}
const pass = () => retryUnsavedClips(root);
const hoursPass = () => db.update(undeletedClips).set({ since: sql`now() - interval '2 hours'` });
const entry = async () => (await listUndeletedClips())[0];

it("lists the clips after an hour, until they are gone", async () => {
  await refuse("a", "b");
  await pass();
  expect(await entry()).toBeUndefined();
  expect(await countOpenSessionProblems()).toBe(0);
  await db.update(undeletedClips).set({ since: sql`now() - interval '59 minutes'` });
  await pass();
  expect(await entry()).toBeUndefined();

  await hoursPass();
  await pass();
  expect(await entry()).toMatchObject({ sessionId, sessionDir, segmentIds: ["a", "b"] });
  expect(await countOpenSessionProblems()).toBe(1);
  expect(await getUnusedClips(sessionId)).toBeNull();

  await chmod(folder, 0o755);
  await pass();
  expect(await readdir(path.join(root, "guild-1"))).toEqual([]);
  expect(await entry()).toBeUndefined();
  expect(await countOpenSessionProblems()).toBe(0);
});

it("goes when an admin deletes the files, one by one, or the whole folder", async () => {
  await refuse("a", "b");
  await pass();
  await hoursPass();
  await chmod(folder, 0o755);
  await unlink(path.join(folder, "a.ogg"));
  await chmod(folder, 0o555);
  await pass();
  expect(await entry()).toMatchObject({ segmentIds: ["b"] });
  await chmod(folder, 0o755);
  await rm(sessionDir, { recursive: true });
  await pass();
  expect(await entry()).toBeUndefined();
  expect(refusedRemovals.size).toBe(0);
});

it("stays while the disk is missing, or can't be read", async () => {
  await refuse("a");
  await pass();
  await hoursPass();
  await rename(root, `${root}-away`);
  await mkdir(root);
  await pass();
  expect(await entry()).toMatchObject({ segmentIds: ["a"] });
  await rm(root, { recursive: true });
  await rename(`${root}-away`, root);
  await chmod(folder, 0o000);
  await pass();
  expect(await entry()).toMatchObject({ segmentIds: ["a"] });
});

it("stays when the note of what to delete is damaged", async () => {
  await refuse("a");
  await pass();
  await hoursPass();
  await writeFile(path.join(sessionDir, "removed-clips.json"), "{");
  await pass();
  expect(await entry()).toMatchObject({ segmentIds: ["a"] });
});

it("also counts what was set aside of a clip", async () => {
  const unusable = path.join(sessionDir, "unusable");
  await mkdir(unusable);
  await writeFile(path.join(unusable, "a.ogg"), Buffer.alloc(4096));
  noteRemovedClips(sessionDir, ["a"], ["alice"]);
  await chmod(unusable, 0o555);
  await pass();
  await hoursPass();
  await pass();
  expect(await entry()).toMatchObject({ segmentIds: ["a"] });
  await chmod(unusable, 0o755);
});

it("lists nothing new that nobody tried to delete yet", async () => {
  await refuse("a");
  await pass();
  await hoursPass();
  // As after a restart, before the first try.
  refusedRemovals.clear();
  noteRemovedClips(sessionDir, ["a", "b"], ["alice"]);
  await chmod(folder, 0o755);
  await writeFile(path.join(folder, "b.ogg"), Buffer.alloc(4096));
  await noteUndeletedClips(root);
  await hoursPass();
  expect(await entry()).toMatchObject({ segmentIds: ["a"] });
});

it("never makes a clip the session's that was begun after its end", async () => {
  await refuse("late");
  await chmod(folder, 0o755);
  const sidecar = { segmentId: "late", runId, audioFile: "clips/late.ogg", userId: "alice" };
  await writeFile(
    path.join(folder, "late.json"),
    JSON.stringify({ ...sidecar, username: "alice", timestamp: new Date().toISOString() }),
  );
  await chmod(folder, 0o555);
  await pass();
  await hoursPass();
  await pass();
  expect(await segment(sessionId, "late")).toMatchObject({ audioStatus: "discarded" });
  expect(await entry()).toMatchObject({ segmentIds: ["late"] });
});

it("stays handled, and opens again only for a clip that wasn't listed before", async () => {
  await refuse("a");
  await pass();
  await hoursPass();
  await markUndeletedClipsHandled(sessionId, "admin");
  await pass();
  expect(await entry()).toMatchObject({ handledAt: expect.any(Date), handledBy: "Ada" });
  expect(await countOpenSessionProblems()).toBe(0);

  await chmod(folder, 0o755);
  await refuse("a", "b");
  await pass();
  expect(await entry()).toMatchObject({ segmentIds: ["a"], handledBy: "Ada" });
  // Nobody has seen the new one yet.
  await markUndeletedClipsHandled(sessionId, "admin");
  await hoursPass();
  expect(await entry()).toMatchObject({ segmentIds: ["a", "b"], handledAt: null, handledBy: null });
  expect(await countOpenSessionProblems()).toBe(1);

  await markUndeletedClipsHandled(sessionId, "admin");
  expect(await countOpenSessionProblems()).toBe(0);
  await reopenUndeletedClips(sessionId);
  expect(await countOpenSessionProblems()).toBe(1);
});
