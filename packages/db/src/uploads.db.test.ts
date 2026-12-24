import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { audioKeptFromSql } from "./audio-limit.ts";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import { campaignMembers, campaigns, sessions, users } from "./schema.ts";
import { deleteSession } from "./session-deletion.ts";
import { createCampaign, jobs } from "./testing/fixtures.ts";
import { completeTrackSplit } from "./tracks.ts";
import {
  createUploadedSession,
  getUploadCampaignNames,
  getUploadedSessionState,
  listMadeSessions,
  storedUploadSchema,
  type StoredUpload,
} from "./uploads.ts";

// Making the session of a stored upload against a real Postgres: once, whoever
// does it and however often, and never one that was deleted.

let campaignId: string;
beforeEach(async () => {
  campaignId = await createCampaign();
  await db.insert(users).values({ id: "lyra", username: "Lyra" });
  await db.insert(campaignMembers).values({ campaignId, userId: "lyra" });
});

const common = () => ({
  version: 1 as const,
  campaignId,
  userId: "lyra",
  startedAt: new Date("2026-12-12T20:00:00.000Z"),
});
function room(attempt = "a1"): StoredUpload {
  return {
    ...common(),
    kind: "room",
    sessionId: "room-0123456789abcdef012345",
    recordingObjectKey: `sessions/room/${attempt}/recording.m4a`,
    expectedSpeakers: 4,
  };
}
function tracks(attempt = "a1"): StoredUpload {
  return {
    ...common(),
    kind: "tracks",
    sessionId: "manual-0123456789abcdef012345",
    tracks: [1, 2].map((n) => ({
      segmentId: `track-0${n}`,
      audioObjectKey: `sessions/manual/${attempt}/track-0${n}.flac`,
      userId: "lyra",
      username: "Lyra",
    })),
  };
}
const count = async () => (await db.select({ id: sessions.id }).from(sessions)).length;

describe.each([
  ["room", room, JOB_QUEUES.detectSpeakers, 1],
  ["tracks", tracks, JOB_QUEUES.splitTrack, 2],
] as const)("the session of a stored %s upload", (_kind, upload, queue, work) => {
  it("is made once, from the note as it was stored", async () => {
    const note = storedUploadSchema.parse(JSON.parse(JSON.stringify(upload())));
    expect(note).toEqual(upload());
    expect(await getUploadedSessionState(note.sessionId)).toBeNull();
    expect(await createUploadedSession(note)).toBe("created");
    expect(await createUploadedSession(note)).toBe("exists");
    expect(await getUploadedSessionState(note.sessionId)).toBe("saved");
    const [session] = await db.select().from(sessions);
    expect(session).toMatchObject({ campaignId, startedAt: note.startedAt });
    expect(await jobs(queue)).toHaveLength(work);
  });

  // The date the pages show, and when missing audio counts as expired, less the day
  // that an upload may take.
  it("counts the days its audio is kept from when it was stored", async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const storedAt = new Date(Date.now() - 10 * DAY_MS);
    const { sessionId } = upload();
    const keptFrom = async () => {
      const [session] = await db
        .select({ from: audioKeptFromSql() })
        .from(sessions)
        .where(eq(sessions.id, sessionId));
      return session!.from!.getTime();
    };
    const note = JSON.parse(JSON.stringify({ ...upload(), storedAt }));
    await createUploadedSession(storedUploadSchema.parse(note));
    expect(await keptFrom()).toBe(storedAt.getTime() - DAY_MS);
    await db.delete(sessions);
    await createUploadedSession(upload());
    expect(Math.abs((await keptFrom()) - (Date.now() - DAY_MS))).toBeLessThan(60_000);
  });

  it("is made though the time its audio was stored can't be read", async () => {
    for (const storedAt of [null, "soon", 5, "2026-12-13T01:00:00+00:00"]) {
      const note = storedUploadSchema.parse(JSON.parse(JSON.stringify({ ...upload(), storedAt })));
      expect(note.storedAt).toBeUndefined();
      expect(await createUploadedSession(note)).toBe("created");
      await db.delete(sessions);
    }
  });

  it("is made once when the web app and the worker do it at the same moment", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () => createUploadedSession(upload())),
    );
    expect(results.toSorted()).toEqual(["created", ...Array(5).fill("exists")]);
    expect(await count()).toBe(1);
    expect(await jobs(queue)).toHaveLength(work);
  });

  it("isn't made twice when the upload was sent twice, and tells whose files are extra", async () => {
    const results = await Promise.all(
      ["a1", "a2"].map((attempt) => createUploadedSession(upload(attempt))),
    );
    expect(results.toSorted()).toEqual(["created", "duplicate"]);
    const lost = results[0] === "created" ? "a2" : "a1";
    expect(await createUploadedSession(upload(lost))).toBe("duplicate");
    expect(await count()).toBe(1);
  });

  it("never comes back once it was deleted", async () => {
    await createUploadedSession(upload());
    const { sessionId } = upload();
    await db.execute(sql`update sessions set status = 'failed', active_run_id = null`);
    await db.execute(sql`update processing_runs set status = 'failed'`);
    await deleteSession(campaignId, sessionId, "lyra", []);
    expect(await getUploadedSessionState(sessionId)).toBe("deleted");
    expect(await createUploadedSession(upload())).toBe("deleted");
    expect(await listMadeSessions([sessionId, "room-other"])).toEqual(new Set([sessionId]));
    expect(await count()).toBe(0);
  });

  it("is made as uploaded when everyone in it left the campaign while it waited", async () => {
    await db.delete(campaignMembers).where(eq(campaignMembers.campaignId, campaignId));
    expect(await createUploadedSession(upload())).toBe("created");
    expect(await count()).toBe(1);
    expect(await jobs(queue)).toHaveLength(work);
  });

  it("isn't made in an empty database, and is once its campaign is back", async () => {
    await db.delete(campaignMembers);
    const [campaign] = await db.delete(campaigns).returning();
    expect(await createUploadedSession(upload())).toBe("no-campaign");
    expect(await count()).toBe(0);
    await db.insert(campaigns).values(campaign!);
    expect(await createUploadedSession(upload())).toBe("created");
  });
});

it("knows its own tracks once they are cut into clips", async () => {
  const upload = tracks();
  await createUploadedSession(upload);
  const [split] = await jobs(JOB_QUEUES.splitTrack);
  await completeTrackSplit(split!.data as never, []);
  expect(await createUploadedSession(upload)).toBe("exists");
});

it("tells which uploads have their session", async () => {
  await createUploadedSession(room());
  const { sessionId } = room();
  expect(await listMadeSessions([sessionId, tracks().sessionId])).toEqual(new Set([sessionId]));
  expect(await listMadeSessions([])).toEqual(new Set());
});

it("names the campaigns that uploads wait to join", async () => {
  const names = await getUploadCampaignNames([campaignId, randomUUID()]);
  expect([...names.keys()]).toEqual([campaignId]);
  expect(await getUploadCampaignNames([])).toEqual(new Map());
});
