import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { JOB_QUEUES, startJobQueue, type SplitTrackJob } from "./jobs.ts";
import { reconcilePendingJobs } from "./processing-runs.ts";
import { listSessionProblems } from "./session-problems.ts";
import { restartStuckRun } from "./stuck-runs.ts";
import { createCampaign, jobs, run, segment, session } from "./testing/fixtures.ts";
import {
  completeTrackSplit,
  createTrackUploadSession,
  exhaustTrackSplit,
  failTrackSplit,
  getTrackSplitTarget,
  hasUnsplitTracks,
  TRACK_SPLIT_EXHAUSTED,
  type TrackClip,
} from "./tracks.ts";

// Per-player uploads against a real Postgres (`pnpm test:db`): each track
// waits as a "recording" segment that holds the barrier until the worker
// replaces it with its clips.

const STARTED = new Date("2026-11-28T23:30:00.000Z");

async function upload(players = ["lyra", "pip"]) {
  const campaignId = await createCampaign();
  const sessionId = `manual-${randomUUID().slice(0, 8)}`;
  const runId = await createTrackUploadSession({
    id: sessionId,
    campaignId,
    startedAt: STARTED,
    tracks: players.map((userId, index) => ({
      segmentId: `track-0${index + 1}`,
      audioObjectKey: `audio/${sessionId}/track-0${index + 1}.flac`,
      userId,
      username: userId.toUpperCase(),
    })),
  });
  return { sessionId, runId, job: (segmentId: string) => ({ sessionId, runId, segmentId }) };
}

function clip(segmentId: string, startSeconds: number, endSeconds: number): TrackClip {
  return {
    segmentId,
    audioObjectKey: `audio/${segmentId}.ogg`,
    timestamp: new Date(STARTED.getTime() + startSeconds * 1000).toISOString(),
    endedAt: new Date(STARTED.getTime() + endSeconds * 1000).toISOString(),
  };
}

// Jobs sent together share their creation time, so they are compared in
// track order.
async function splitJobs() {
  return (await jobs(JOB_QUEUES.splitTrack))
    .map((queued) => queued.data)
    .toSorted((a, b) => String(a.segmentId).localeCompare(String(b.segmentId)));
}

async function segmentsOf(sessionId: string) {
  return db.execute<{ segment_id: string; audio_status: string; recorded_at: string }>(
    sql`select segment_id, audio_status, recorded_at::text from session_segments
      where session_id = ${sessionId} order by segment_id`,
  );
}

describe("per-player track uploads (Postgres)", () => {
  it("queues a split job per track and holds the run until every track is split", async () => {
    const { sessionId, runId, job } = await upload();
    expect(await splitJobs()).toEqual([job("track-01"), job("track-02")]);
    expect(await getTrackSplitTarget(job("track-01"))).toMatchObject({
      audioObjectKey: `audio/${sessionId}/track-01.flac`,
      userId: "lyra",
      username: "LYRA",
    });

    expect(
      await completeTrackSplit(job("track-01"), [
        clip("track-01-00001", 31.07, 32.05),
        clip("track-01-00002", 55.6, 58.5),
      ]),
    ).toBe(true);

    // The clips take the track's place, each dated by where it starts.
    expect((await segmentsOf(sessionId)).map((row) => [row.segment_id, row.audio_status])).toEqual([
      ["track-01", "discarded"],
      ["track-01-00001", "ready"],
      ["track-01-00002", "ready"],
      ["track-02", "recording"],
    ]);
    const second = await segment(sessionId, "track-01-00002");
    expect(new Date(second!.recordedAt).toISOString()).toBe("2026-11-28T23:30:55.600Z");
    expect(second).toMatchObject({ userId: "lyra", username: "LYRA" });
    expect(
      (await jobs(JOB_QUEUES.transcribeSegment)).map((queued) => queued.id).toSorted(),
    ).toEqual(
      [
        (await segment(sessionId, "track-01-00001"))!.transcriptionJobId,
        second!.transcriptionJobId,
      ].toSorted(),
    );
    // Pip's track still waits, so nothing advances yet.
    expect((await run(runId)).status).toBe("transcribing");
    expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toEqual([]);
    expect(await getTrackSplitTarget(job("track-01"))).toBeNull();
  });

  it("dates the tracks and their clips from the date played, not the upload", async () => {
    // STARTED is the "Played on" date the form sent, weeks before the upload.
    const { sessionId, job } = await upload();
    const [row] = await db.execute<{ started_at: string }>(
      sql`select to_char(started_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as started_at
        from sessions where id = ${sessionId}`,
    );
    expect(row!.started_at).toBe(STARTED.toISOString());
    // The worker dates each clip from the track's start it reads here.
    const target = await getTrackSplitTarget(job("track-02"));
    expect(new Date(target!.recordedAt).toISOString()).toBe(STARTED.toISOString());

    await completeTrackSplit(job("track-02"), [clip("track-02-00001", 110.25, 111.5)]);
    const cut = await segment(sessionId, "track-02-00001");
    expect(new Date(cut!.recordedAt).toISOString()).toBe("2026-11-28T23:31:50.250Z");
  });

  it("changes nothing when a retried job finds its track already split", async () => {
    const { sessionId, job } = await upload();
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 2)]);
    expect(await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 2)])).toBe(false);
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toHaveLength(1);
    expect(await segmentsOf(sessionId)).toHaveLength(3);
  });

  it("makes a track it can't split a gap, and moves on once every track is done", async () => {
    const { sessionId, runId, job } = await upload();
    await completeTrackSplit(job("track-01"), []);
    await failTrackSplit(job("track-02"), "ffmpeg failed");
    // A track that couldn't be read is a listed gap, not one left unsplit.
    expect(await hasUnsplitTracks(sessionId)).toBe(false);
    expect(await segment(sessionId, "track-02")).toMatchObject({
      audioStatus: "failed",
      error: "ffmpeg failed",
    });
    // Nothing was transcribed, so the barrier fails the run.
    expect((await run(runId)).status).toBe("failed");
    // A late failure of a split track changes nothing.
    await failTrackSplit(job("track-01"), "late");
    expect((await segment(sessionId, "track-01"))!.audioStatus).toBe("discarded");
  });

  it("retries a split that keeps failing, then fails the run where failures show", async () => {
    const { sessionId, runId, job } = await upload();
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 2)]);
    const boss = await startJobQueue();
    const [splitJob] = (await jobs(JOB_QUEUES.splitTrack)).filter(
      (queued) => queued.data.segmentId === "track-02",
    );
    // Track-01's job finished with that split.
    await db.execute(
      sql`delete from pgboss.job where name = ${JOB_QUEUES.splitTrack} and id <> ${splitJob!.id}::uuid`,
    );

    // Each attempt fails as a silencedetect or cut failure does: the handler
    // throws and pg-boss schedules a retry. Its backoff is skipped by moving
    // the retry's start to now, so no test waits on a timer.
    const attempts: string[] = [];
    for (;;) {
      await db.execute(
        sql`update pgboss.job set start_after = now() where id = ${splitJob!.id}::uuid`,
      );
      const [fetched] = await boss.fetch(JOB_QUEUES.splitTrack);
      if (!fetched) break;
      expect(fetched.id).toBe(splitJob!.id);
      attempts.push(fetched.id);
      await boss.fail(JOB_QUEUES.splitTrack, fetched.id, { message: "ffmpeg failed: cut" });
      // Between attempts the track still waits and the run is untouched.
      expect((await run(runId)).status).toBe("transcribing");
      expect((await segment(sessionId, "track-02"))!.audioStatus).toBe("recording");
    }
    // The queue's retry limit (3) plus the first try.
    expect(attempts).toHaveLength(4);

    const [dead] = await boss.fetch<SplitTrackJob>(JOB_QUEUES.splitTrackDead);
    expect(dead!.data).toEqual(job("track-02"));
    const message = TRACK_SPLIT_EXHAUSTED;
    // Track-02 waits, so retrying from clips alone would leave Pip out.
    expect(await hasUnsplitTracks(sessionId)).toBe(true);
    expect(await exhaustTrackSplit(dead!.data, message)).toBe(true);
    expect(await hasUnsplitTracks(sessionId)).toBe(true);

    expect(await run(runId)).toMatchObject({
      status: "failed",
      failedStep: "transcribing",
      error: message,
    });
    expect(await session(sessionId)).toMatchObject({ status: "failed", activeRunId: null });
    expect(await segment(sessionId, "track-02")).toMatchObject({
      audioStatus: "failed",
      error: message,
    });
    // The admin failures page lists it as a failure with Libby's message.
    expect((await listSessionProblems()).find((p) => p.runId === runId)).toMatchObject({
      kind: "failed",
      error: message,
    });
    // A second dead letter for it changes nothing.
    expect(await exhaustTrackSplit(dead!.data, message)).toBe(false);
  });

  it("ignores a dead letter for a track already split", async () => {
    const { runId, job } = await upload();
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 2)]);
    expect(await exhaustTrackSplit(job("track-01"), "late")).toBe(false);
    expect((await run(runId)).status).toBe("transcribing");
  });

  it("queues a split job again at startup for a track whose job was lost", async () => {
    const { job } = await upload();
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 2)]);
    await db.execute(sql`delete from pgboss.job where name = ${JOB_QUEUES.splitTrack}`);

    await reconcilePendingJobs();
    expect(await splitJobs()).toEqual([job("track-02")]);
    // Run again, it finds the job and adds nothing.
    await reconcilePendingJobs();
    expect(await jobs(JOB_QUEUES.splitTrack)).toHaveLength(1);
  });

  it("splits a stuck run's waiting tracks again instead of writing them off", async () => {
    const { sessionId, runId, job } = await upload();
    // The split jobs are gone (expired and archived), and nothing has moved
    // for hours.
    await db.execute(sql`delete from pgboss.job where name = ${JOB_QUEUES.splitTrack}`);
    await db.execute(
      sql`update processing_runs set updated_at = now() - interval '3 hours' where id = ${runId}`,
    );
    await db.execute(
      sql`update session_segments set updated_at = now() - interval '3 hours'
        where session_id = ${sessionId}`,
    );
    const problem = (await listSessionProblems()).find((p) => p.runId === runId);
    expect(problem?.kind).toBe("stuck");

    expect(await restartStuckRun(runId, problem!.at.getTime())).toEqual({
      kind: "restarted",
      step: "transcribing",
    });
    expect((await segment(sessionId, "track-01"))!.audioStatus).toBe("recording");
    expect(await splitJobs()).toEqual([job("track-01"), job("track-02")]);
    // With those jobs queued, pg-boss owns the run again.
    expect(await restartStuckRun(runId, (await run(runId)).updatedAt.getTime())).toEqual({
      kind: "moved",
    });
  });
});
