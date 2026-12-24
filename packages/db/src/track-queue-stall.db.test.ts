import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { JOB_QUEUES, startJobQueue } from "./jobs.ts";
import { getSessionDetail } from "./queries.ts";
import { users } from "./schema.ts";
import {
  countOpenSessionProblems,
  listSessionProblems,
  markSessionProblemHandled,
} from "./session-problems.ts";
import { lostHolds } from "./stuck-run-check.ts";
import { TRACK_QUEUE_STILL_MS } from "./stuck-times.ts";
import { createCampaign } from "./testing/fixtures.ts";
import { completeTrackSplit, createTrackUploadSession } from "./tracks.ts";

// An upload whose tracks wait hours for their turn to be cut is not stuck while
// the queue moves. Once it stands still, the entry is the only sign of trouble.
const ADMIN = "1000";

beforeEach(async () => {
  await db.insert(users).values({ id: ADMIN, username: "Mira", isAdmin: true });
});

async function upload() {
  const sessionId = `manual-${randomUUID().slice(0, 8)}`;
  const runId = await createTrackUploadSession({
    id: sessionId,
    campaignId: await createCampaign(),
    startedAt: new Date("2026-11-28T23:30:00.000Z"),
    tracks: ["lyra", "pip"].map((userId, index) => ({
      segmentId: `track-0${index + 1}`,
      audioObjectKey: `audio/${sessionId}/track-0${index + 1}.flac`,
      userId,
      username: userId,
    })),
  });
  return { sessionId, runId };
}
type Upload = Awaited<ReturnType<typeof upload>>;

const ago = (hours: number) => sql`now() - make_interval(secs => ${hours * 3600})`;

// The upload's own last change.
async function quietFor(hours: number, { runId }: Upload) {
  await db.execute(sql`update processing_runs set updated_at = ${ago(hours)} where id = ${runId}`);
  await db.execute(
    sql`update session_segments set updated_at = ${ago(hours)} where transcription_run_id = ${runId}`,
  );
}

// A worker began to cut the upload's tracks so many hours ago, and still does.
const cutting = (hours: number, { runId }: Upload, segmentId = "track-%") =>
  db.execute(sql`update pgboss.job
    set state = 'active', started_on = ${ago(hours)}, heartbeat_on = now()
    where name = ${JOB_QUEUES.splitTrack} and data->>'runId' = ${runId}
      and data->>'segmentId' like ${segmentId}`);

const finished = (hours: number, { runId }: Upload) =>
  db.execute(sql`update pgboss.job set state = 'completed', completed_on = ${ago(hours)}
    where name = ${JOB_QUEUES.splitTrack} and data->>'runId' = ${runId}`);

// How the upload is listed on the failures page; its session page must agree.
async function listed({ sessionId, runId }: Upload): Promise<"open" | "handled" | null> {
  lostHolds.clear();
  const problem = (await listSessionProblems()).find((one) => one.runId === runId);
  expect((await getSessionDetail(sessionId))?.stalled).toBe(problem !== undefined);
  if (!problem) return null;
  expect(problem.kind).toBe("stuck");
  return problem.handledAt ? "handled" : "open";
}

const markedAt = async () => (await listSessionProblems())[0]!.handledAt;

describe("an upload whose tracks wait to be cut", () => {
  it("isn't stuck while tracks of others are started or finished", async () => {
    const other = await upload();
    const mine = await upload();
    await quietFor(9, mine);
    await cutting(2.9, other);
    expect(await listed(mine)).toBeNull();
    await cutting(5, other);
    await finished(2.9, other);
    expect(await listed(mine)).toBeNull();
    expect(await countOpenSessionProblems()).toBe(0);
    // Nor can it be marked, which would hide a queue that stops later.
    await markSessionProblemHandled(mine.runId, "stuck", ADMIN);
    await finished(3.1, other);
    expect(await listed(mine)).toBe("open");
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it("isn't stuck while its own track is being cut for hours", async () => {
    const mine = await upload();
    await quietFor(2.6, mine);
    await cutting(2.5, mine, "track-01");
    expect(await listed(mine)).toBeNull();
  });

  it("is stuck when no worker runs", async () => {
    const mine = await upload();
    await quietFor(2.1, mine);
    // No worker ever cut a track.
    expect(await listed(mine)).toBe("open");
  });

  it("is stuck when every slot hangs, though the workers still beat", async () => {
    const other = await upload();
    const mine = await upload();
    await quietFor(9, mine);
    await cutting(3.1, other);
    expect(await listed(mine)).toBe("open");
  });

  it("is stuck when a clip of it waits too", async () => {
    const other = await upload();
    const mine = await upload();
    await cutting(1, other);
    const { sessionId, runId } = mine;
    await completeTrackSplit({ sessionId, runId, segmentId: "track-01" }, [
      {
        segmentId: "track-01-00001",
        audioObjectKey: `audio/${sessionId}/clip.ogg`,
        timestamp: "2026-11-28T23:30:01.000Z",
        endedAt: "2026-11-28T23:30:03.000Z",
      },
    ]);
    await quietFor(9, mine);
    expect(await listed(mine)).toBe("open");
    // Not once the clip is done.
    await db.execute(sql`update session_segments set transcription_status = 'completed'
      where segment_id = 'track-01-00001'`);
    expect(await listed(mine)).toBeNull();
  });

  it("is stuck when one of its tracks has no job left", async () => {
    const other = await upload();
    const mine = await upload();
    await quietFor(9, mine);
    await cutting(1, other);
    await db.execute(sql`delete from pgboss.job
      where data->>'runId' = ${mine.runId} and data->>'segmentId' = 'track-02'`);
    expect(await listed(mine)).toBe("open");
  });

  it("is stuck when the worker that cut one of its tracks went silent", async () => {
    const other = await upload();
    const mine = await upload();
    await quietFor(9, mine);
    await cutting(1, other);
    await cutting(1, mine, "track-01");
    expect(await listed(mine)).toBeNull();
    await db.execute(sql`update pgboss.job set heartbeat_on = ${ago(0.5)}
      where data->>'runId' = ${mine.runId} and data->>'segmentId' = 'track-01'`);
    expect(await listed(mine)).toBe("open");
  });

  it("is stuck when the job of a track ended without cutting it", async () => {
    const other = await upload();
    const mine = await upload();
    await quietFor(9, mine);
    await cutting(1, other);
    await db.execute(sql`update pgboss.job set state = 'completed', completed_on = now()
      where data->>'runId' = ${mine.runId} and data->>'segmentId' = 'track-01'`);
    expect(await listed(mine)).toBe("open");
  });

  it("isn't stuck while the job that gives a track up waits", async () => {
    const other = await upload();
    const mine = await upload();
    await quietFor(9, mine);
    await cutting(1, other);
    await db.execute(sql`update pgboss.job set name = ${JOB_QUEUES.splitTrackDead}
      where data->>'runId' = ${mine.runId} and data->>'segmentId' = 'track-01'`);
    expect(await listed(mine)).toBeNull();
  });

  it("is stuck when only other kinds of work move", async () => {
    const mine = await upload();
    await quietFor(9, mine);
    const boss = await startJobQueue();
    for (const queue of [JOB_QUEUES.transcribeSegment, JOB_QUEUES.splitTrackDead]) {
      await boss.send(queue, { runId: randomUUID(), segmentId: "clip" });
      expect(await boss.fetch(queue)).toHaveLength(1);
    }
    expect(await listed(mine)).toBe("open");
  });

  it("is listed after a day even though the queue moves, and stays marked", async () => {
    const other = await upload();
    const mine = await upload();
    await cutting(1, other);
    await quietFor(23.9, mine);
    expect(await listed(mine)).toBeNull();
    await quietFor(24.1, mine);
    expect(await listed(mine)).toBe("open");
    await markSessionProblemHandled(mine.runId, "stuck", ADMIN);
    expect(await listed(mine)).toBe("handled");
    // The queue goes on moving.
    await db.execute(sql`update handled_session_problems set handled_at = ${ago(5)}`);
    await quietFor(40, mine);
    expect(await listed(mine)).toBe("handled");
    await cutting(0, other);
    expect(await listed(mine)).toBe("handled");
    // Marking it once more keeps the first mark.
    const first = await markedAt();
    await markSessionProblemHandled(mine.runId, "stuck", ADMIN);
    expect(await markedAt()).toEqual(first);
  });

  it("is listed again after a day when it was marked while the queue stood still", async () => {
    const other = await upload();
    const mine = await upload();
    await quietFor(30, mine);
    await cutting(28, other);
    await markSessionProblemHandled(mine.runId, "stuck", ADMIN);
    await db.execute(sql`update handled_session_problems set handled_at = ${ago(24)}`);
    expect(await listed(mine)).toBe("handled");
    await finished(1, other);
    expect(await listed(mine)).toBe("open");
  });

  it("is listed again when the queue stops once more after it was marked handled", async () => {
    const other = await upload();
    const mine = await upload();
    await quietFor(30, mine);
    await cutting(20, other);
    await markSessionProblemHandled(mine.runId, "stuck", ADMIN);
    expect(await listed(mine)).toBe("handled");
    const markedAgo = (hours: number) =>
      db.execute(sql`update handled_session_problems set handled_at = ${ago(hours)}`);
    await markedAgo(10);
    expect(await listed(mine)).toBe("handled");
    // The queue moved after that, and stopped again.
    await finished(4, other);
    expect(await listed(mine)).toBe("open");
    expect(await countOpenSessionProblems()).toBe(1);
    await markSessionProblemHandled(mine.runId, "stuck", ADMIN);
    expect(await listed(mine)).toBe("handled");
  });

  it("finds a finished job in the queue for longer than it looks back", async () => {
    await upload();
    const [queue] = await db.execute<{ seconds: number }>(
      sql`select deletion_seconds as seconds from pgboss.queue where name = ${JOB_QUEUES.splitTrack}`,
    );
    expect(queue!.seconds * 1000).toBeGreaterThan(TRACK_QUEUE_STILL_MS);
  });
});
