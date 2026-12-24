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
  countUnsplitTracks,
  createTrackUploadSession,
  exhaustTrackSplit,
  failTrackSplit,
  getTrackSplitTarget,
  type TrackClip,
} from "./tracks.ts";
import { TRACK_RECORDING_GONE, TRACK_SPLIT_EXHAUSTED } from "./unsplit-tracks.ts";
import { STORAGE_GAVE_UP_PREFIX } from "./domain.ts";
import {
  canFinishWithGaps,
  claimSegmentForTranscription,
  completeSegmentTranscription,
  failSegmentTranscription,
  getClipFailures,
  getTranscriptGapSummary,
  startFailedTranscriptionRetry,
  startLateClipTranscription,
} from "./transcription.ts";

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
    expect(await countUnsplitTracks(sessionId)).toBe(0);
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
    // Track-02 waits: Pip's lines are only in it.
    expect(await countUnsplitTracks(sessionId)).toBe(1);
    expect(await exhaustTrackSplit(dead!.data, message)).toBe(true);
    expect(await countUnsplitTracks(sessionId)).toBe(1);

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

async function hear(sessionId: string, runId: string, segmentId: string) {
  const jobId = (await segment(sessionId, segmentId))!.transcriptionJobId!;
  await claimSegmentForTranscription(jobId, runId, sessionId, segmentId);
  await completeSegmentTranscription(jobId, runId, sessionId, segmentId, {
    segmentId,
    timestamp: STARTED.toISOString(),
    userId: "lyra",
    text: "I open the door.",
    noSpeechProb: 0,
    whisper: null,
  });
}

describe("running a session again whose tracks were never cut (Postgres)", () => {
  // Lyra's track is cut, with one line transcribed and one that failed; Pip's
  // used up its tries, which failed the run while Quill's still waited.
  async function failedUpload() {
    const { sessionId, runId, job } = await upload(["lyra", "pip", "quill"]);
    await completeTrackSplit(job("track-01"), [
      clip("track-01-00001", 1, 2),
      clip("track-01-00002", 5, 6),
    ]);
    await hear(sessionId, runId, "track-01-00001");
    const jobOf = async (id: string) => (await segment(sessionId, id))!.transcriptionJobId!;
    const missed = await jobOf("track-01-00002");
    await claimSegmentForTranscription(missed, runId, sessionId, "track-01-00002");
    await failSegmentTranscription(missed, runId, sessionId, "track-01-00002", "500");
    expect(await exhaustTrackSplit(job("track-02"))).toBe(true);
    expect((await session(sessionId)).status).toBe("failed");
    await db.execute(sql`delete from pgboss.job`);
    return { sessionId, runId, job };
  }

  it("cuts only the uncut tracks, and keeps what is already transcribed", async () => {
    const { sessionId, runId: old, job } = await failedUpload();
    expect(await countUnsplitTracks(sessionId)).toBe(2);
    // Pip's and Quill's recordings aren't lost, so they are never given up.
    expect(await canFinishWithGaps(sessionId)).toBe(false);
    expect((await listSessionProblems()).find((p) => p.runId === old)).toMatchObject({
      unsplitTracks: 2,
      lostClips: 0,
      failedClips: 1,
    });

    const runId = await startFailedTranscriptionRetry(sessionId);
    const again = (segmentId: string) => ({ sessionId, runId, segmentId });
    expect(await splitJobs()).toEqual([again("track-02"), again("track-03")]);
    expect((await jobs(JOB_QUEUES.transcribeSegment)).map(({ data }) => data.segmentId)).toEqual([
      "track-01-00002",
    ]);
    expect(await segment(sessionId, "track-01")).toMatchObject({ audioStatus: "discarded" });
    expect(await segment(sessionId, "track-01-00001")).toMatchObject({
      transcriptionStatus: "completed",
      transcriptionRunId: runId,
    });
    expect(await segment(sessionId, "track-02")).toMatchObject({
      audioStatus: "recording",
      error: null,
    });
    expect(await session(sessionId)).toMatchObject({ status: "transcribing", activeRunId: runId });
    expect((await run(runId)).status).toBe("transcribing");

    // A job left from the run that failed changes nothing.
    expect(await getTrackSplitTarget(job("track-02"))).toBeNull();
    expect(await completeTrackSplit(job("track-02"), [clip("track-02-00001", 3, 4)])).toBe(false);
    expect(await exhaustTrackSplit(job("track-02"))).toBe(false);

    // The run goes on once both are cut and the clips are through.
    expect(await getTrackSplitTarget(again("track-02"))).toMatchObject({ userId: "pip" });
    expect(await completeTrackSplit(again("track-02"), [])).toBe(true);
    const missed = (await segment(sessionId, "track-01-00002"))!.transcriptionJobId!;
    await claimSegmentForTranscription(missed, runId, sessionId, "track-01-00002");
    await failSegmentTranscription(missed, runId, sessionId, "track-01-00002", "500");
    expect((await run(runId)).status).toBe("transcribing");
    expect(await completeTrackSplit(again("track-03"), [])).toBe(true);
    expect((await run(runId)).status).toBe("aggregating");
    expect(await countUnsplitTracks(sessionId)).toBe(0);
  });

  it("can be asked for again each time it fails, also with nothing cut yet", async () => {
    const { sessionId, job } = await upload();
    await exhaustTrackSplit(job("track-01"));
    for (let n = 0; n < 2; n++) {
      const runId = await startFailedTranscriptionRetry(sessionId);
      expect(await countUnsplitTracks(sessionId)).toBe(2);
      expect(await exhaustTrackSplit({ sessionId, runId, segmentId: "track-02" })).toBe(true);
    }
    expect((await session(sessionId)).status).toBe("failed");
  });

  it("starts once when two admins ask at the same moment", async () => {
    const { sessionId } = await failedUpload();
    const results = await Promise.allSettled([
      startFailedTranscriptionRetry(sessionId),
      startFailedTranscriptionRetry(sessionId),
    ]);
    const refused = results.filter((result) => result.status === "rejected");
    expect(refused).toHaveLength(1);
    expect(String(refused[0]!.reason)).toMatch(/already being processed/);
    expect(await splitJobs()).toHaveLength(2);
  });

  it("leaves a gap a gap: a track that can't be read or is gone", async () => {
    const { sessionId, job } = await upload(["lyra", "pip", "quill"]);
    await failTrackSplit(job("track-01"), "Libby couldn't read this recording");
    await exhaustTrackSplit(job("track-02"));
    const runId = await startFailedTranscriptionRetry(sessionId);
    expect(await segment(sessionId, "track-01")).toMatchObject({ audioStatus: "failed" });
    expect((await splitJobs()).filter((queued) => queued.runId === runId)).toEqual([
      { sessionId, runId, segmentId: "track-02" },
      { sessionId, runId, segmentId: "track-03" },
    ]);
    expect((await run(runId)).status).toBe("transcribing");
  });

  it("names whose track is gone, apart from other gaps", async () => {
    const { sessionId, runId, job } = await upload(["lyra", "pip", "quill"]);
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 3)]);
    const jobId = (await segment(sessionId, "track-01-00001"))!.transcriptionJobId!;
    await claimSegmentForTranscription(jobId, runId, sessionId, "track-01-00001");
    const gaveUp = `${STORAGE_GAVE_UP_PREFIX}1.5 days, so she stopped trying. track-01, 503`;
    await failSegmentTranscription(jobId, runId, sessionId, "track-01-00001", gaveUp);
    await failTrackSplit(job("track-02"), TRACK_RECORDING_GONE);
    await failTrackSplit(job("track-03"), "Libby couldn't read this recording");

    const failures = {
      retryableClips: 1,
      storageClips: 1,
      storageHeldFor: "1.5 days",
      lostClips: 1,
      goneTracks: [{ username: "PIP", hasMore: false }],
    };
    expect(await getClipFailures(sessionId)).toEqual(failures);
    expect(await getTranscriptGapSummary(sessionId)).toMatchObject({
      clips: 1,
      goneTracks: [{ username: "PIP", hasMore: false }],
    });
    expect((await listSessionProblems()).find((p) => p.runId === runId)).toMatchObject({
      kind: "failed",
      gaps: { lost: 1 },
      clipFailures: failures,
      hasTranscript: false,
      hasRecap: false,
    });
  });

  it("tells a player who has another recording there from one who has none", async () => {
    const { sessionId, runId, job } = await upload(["lyra", "lyra", "pip", "quill"]);
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 3)]);
    await failTrackSplit(job("track-02"), TRACK_RECORDING_GONE);
    await failTrackSplit(job("track-03"), TRACK_RECORDING_GONE);
    const goneTracks = [
      { username: "LYRA", hasMore: true },
      { username: "PIP", hasMore: false },
    ];
    expect(await getClipFailures(sessionId)).toMatchObject({ goneTracks });
    expect(await getTranscriptGapSummary(sessionId)).toMatchObject({ clips: 0, goneTracks });
    await exhaustTrackSplit(job("track-04"));
    expect((await listSessionProblems()).find((p) => p.runId === runId)).toMatchObject({
      clipFailures: { goneTracks },
    });
  });

  it("goes on with one track transcribed, one gone and one not cut yet", async () => {
    const { sessionId, runId, job } = await upload(["lyra", "pip", "quill"]);
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 3)]);
    await hear(sessionId, runId, "track-01-00001");
    await failTrackSplit(job("track-02"), TRACK_RECORDING_GONE);
    await exhaustTrackSplit(job("track-03"));
    expect(await getClipFailures(sessionId)).toMatchObject({
      retryableClips: 0,
      lostClips: 0,
      goneTracks: [{ username: "PIP", hasMore: false }],
    });
    expect(await countUnsplitTracks(sessionId)).toBe(1);
    // Finishing now would leave Quill out for good.
    expect(await canFinishWithGaps(sessionId)).toBe(false);

    const again = await startFailedTranscriptionRetry(sessionId);
    expect((await splitJobs()).filter((queued) => queued.runId === again)).toEqual([
      { sessionId, runId: again, segmentId: "track-03" },
    ]);
    expect(await segment(sessionId, "track-01-00001")).toMatchObject({
      transcriptionStatus: "completed",
      transcriptionRunId: again,
    });
    expect(await segment(sessionId, "track-02")).toMatchObject({ error: TRACK_RECORDING_GONE });
    await completeTrackSplit({ sessionId, runId: again, segmentId: "track-03" }, []);
    expect((await run(again)).status).toBe("aggregating");
  });

  it("cuts a track again that the storage kept failing on", async () => {
    const { sessionId, runId, job } = await upload();
    const message = `${STORAGE_GAVE_UP_PREFIX}7 days, so she stopped trying. track-01, 503`;
    expect(await exhaustTrackSplit(job("track-01"), message)).toBe(true);
    // The session says why it failed, and the track that it was never cut.
    expect((await run(runId)).error).toBe(message);
    expect(await segment(sessionId, "track-01")).toMatchObject({ error: TRACK_SPLIT_EXHAUSTED });
    expect(await countUnsplitTracks(sessionId)).toBe(2);
    const again = await startFailedTranscriptionRetry(sessionId);
    expect((await splitJobs()).filter((queued) => queued.runId === again)).toHaveLength(2);
  });

  it("counts no track as lost that can still be cut", async () => {
    const { sessionId } = await failedUpload();
    expect(await getClipFailures(sessionId)).toEqual({
      retryableClips: 1,
      storageClips: 0,
      storageHeldFor: null,
      lostClips: 0,
      goneTracks: [],
    });
  });

  it("isn't started by itself", async () => {
    const { sessionId } = await failedUpload();
    expect(await startLateClipTranscription(sessionId)).toBeNull();
  });
});
