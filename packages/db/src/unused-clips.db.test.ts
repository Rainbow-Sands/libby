import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { completeProcessingRun, storeAggregatedTranscript } from "./processing-runs.ts";
import { beginClosingSession, finishClosingSession, registerLateSegments } from "./recording.ts";
import { processingRuns, sessions, sessionSegments, unusedClips, users } from "./schema.ts";
import { countOpenSessionProblems } from "./session-problems.ts";
import {
  artifactWrite,
  recordClip,
  startRecording,
  transcribeClip,
  type RecordingFixture,
} from "./testing/fixtures.ts";
import {
  getUnusedClips,
  listUnusedClips,
  markUnusedClipsHandled,
  reopenUnusedClips,
  saveUnusedClips,
} from "./unused-clips.ts";

let recording: RecordingFixture;
let sessionId: string;

beforeEach(async () => {
  recording = await startRecording();
  ({ sessionId } = recording);
  await db.insert(users).values({ id: "admin", username: "Ada" }).onConflictDoNothing();
});

const save = (...segmentIds: string[]) => saveUnusedClips([{ sessionId, segmentIds }]);
const entry = async () => (await listUnusedClips())[0];

async function close() {
  await beginClosingSession(sessionId, recording.runId);
  await finishClosingSession(sessionId, recording.runId);
}

describe("the entry on the failures page", () => {
  it("is there from the first clip until the bot finds none, and counts in the badge", async () => {
    await save();
    expect(await listUnusedClips()).toEqual([]);
    await save("a", "b", "c");
    const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
    expect(await listUnusedClips()).toEqual([
      expect.objectContaining({
        sessionId,
        sessionNumber: 1,
        sessionDir: session!.sessionDir,
        campaignId: session!.campaignId,
        clips: 3,
        handledAt: null,
        handledBy: null,
      }),
    ]);
    expect(await countOpenSessionProblems()).toBe(1);
    await save();
    expect(await listUnusedClips()).toEqual([]);
    expect(await countOpenSessionProblems()).toBe(0);
  });

  it("leaves the session page to say what is missing, though the files were deleted", async () => {
    await save("a", "b", "c");
    await save("b");
    expect(await getUnusedClips(sessionId)).toBe(3);
    await save();
    expect(await getUnusedClips(sessionId)).toBe(3);
    // Two more were set aside since, which the failures page counts by themselves.
    await save("d", "e");
    expect((await entry())!.clips).toBe(2);
    expect(await getUnusedClips(sessionId)).toBe(5);
    // One went and another came.
    await save("e", "f");
    expect((await entry())!.clips).toBe(2);
    expect(await getUnusedClips(sessionId)).toBe(6);
  });

  it("only grows while the session's own disk is missing", async () => {
    const onAnotherDisk = (...segmentIds: string[]) =>
      saveUnusedClips([{ sessionId, segmentIds, onAnotherDisk: true }]);
    await save("a", "b", "c");
    await onAnotherDisk();
    expect((await entry())!.clips).toBe(3);
    await onAnotherDisk("a", "d");
    await onAnotherDisk("a", "d");
    expect((await entry())!.clips).toBe(4);
    expect(await getUnusedClips(sessionId)).toBe(4);
    await markUnusedClipsHandled(sessionId, "admin");
    await onAnotherDisk("d");
    expect((await entry())!.handledAt).not.toBeNull();
    // Its own disk is back.
    await save("a");
    expect((await entry())!.clips).toBe(1);
  });

  it("counts no clip twice that was away, and stays handled when it is back", async () => {
    await save("a", "b", "c");
    await markUnusedClipsHandled(sessionId, "admin");
    const handled = await entry();
    for (let i = 0; i < 2; i++) {
      await save();
      expect(await listUnusedClips()).toEqual([]);
      await save("c", "a", "b");
    }
    expect(await getUnusedClips(sessionId)).toBe(3);
    expect(await entry()).toEqual(handled);
  });

  it("stays handled for clips it knows, and opens again for a new one", async () => {
    await save("a", "b", "c");
    await db.update(unusedClips).set({ foundAt: sql`now() - interval '3 hours'` });
    const { foundAt } = (await entry())!;
    await markUnusedClipsHandled(sessionId, "admin");
    const handledAt = (await entry())!.handledAt;
    expect(handledAt).not.toBeNull();
    expect(await countOpenSessionProblems()).toBe(0);
    await markUnusedClipsHandled(sessionId, "someone else");

    for (const found of [
      ["a", "b", "c"],
      ["a", "b"],
    ]) {
      await save(...found);
      const same = { clips: found.length, foundAt, handledAt, handledBy: "Ada" };
      expect(await entry()).toMatchObject(same);
    }
    await save("a", "d");
    const again = (await entry())!;
    expect(again).toMatchObject({ clips: 2, handledAt: null, handledBy: null });
    expect(again.foundAt.getTime()).toBeGreaterThan(foundAt.getTime());
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it("can be opened again by hand", async () => {
    await save("a");
    await markUnusedClipsHandled(sessionId, "admin");
    await reopenUnusedClips(sessionId);
    expect(await entry()).toMatchObject({ handledAt: null, handledBy: null });
  });

  it("goes with its session, and comes back for none that is gone", async () => {
    await save("a");
    await db.execute(sql`update sessions set active_run_id = null where id = ${sessionId}`);
    await db.delete(sessions).where(eq(sessions.id, sessionId));
    expect(await listUnusedClips()).toEqual([]);
    await save("a");
    expect(await listUnusedClips()).toEqual([]);
  });
});

describe("whether the session is over without a transcript", () => {
  const noTranscript = async () => (await entry())!.noTranscript;

  async function finish() {
    await close();
    await storeAggregatedTranscript(recording.runId, artifactWrite("transcript"));
    await completeProcessingRun(recording.runId);
  }

  it("has none when nothing else was recorded, once it is over", async () => {
    await save("a", "b");
    expect(await noTranscript()).toBe(false);
    await finish();
    expect(await noTranscript()).toBe(true);
  });

  it("has none while another clip is on its way to a finished session", async () => {
    await save("a");
    await finish();
    const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
    await registerLateSegments(sessionId, recording.runId, [
      {
        segmentId: "late-1",
        audioObjectKey: "late-1",
        timestamp: new Date(session!.startedAt.getTime() + 1).toISOString(),
        userId: "player-1",
      },
    ]);
    for (const audioStatus of ["recording", "failed", "ready"] as const) {
      await db.update(sessionSegments).set({ audioStatus });
      expect(await noTranscript()).toBe(true);
    }
  });

  it("has none when it failed before there was one", async () => {
    await save("a");
    await recordClip(recording, "clip-1");
    await transcribeClip(sessionId, "clip-1");
    await db.update(sessions).set({ status: "failed" });
    expect(await noTranscript()).toBe(true);
  });

  it("has one when it has lines, and isn't said to have no recap when it has that", async () => {
    await save("a");
    await recordClip(recording, "clip-1");
    await transcribeClip(sessionId, "clip-1");
    await close();
    await storeAggregatedTranscript(recording.runId, artifactWrite("transcript"));
    await db.update(sessions).set({ status: "done" });
    expect(await noTranscript()).toBe(false);

    await db.update(processingRuns).set({ status: "done" });
    expect(await noTranscript()).toBe(true);
    await db.update(sessions).set({ recap: "The party met." });
    expect(await noTranscript()).toBe(false);
  });
});
