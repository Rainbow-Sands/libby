import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAudioKept, getMissedAudio } from "./audio-waits.ts";
import { db } from "./client.ts";
import { JOB_QUEUES, startJobQueue, type SplitTrackJob } from "./jobs.ts";
import { forgetUsedObjects, listOrphanedObjects } from "./orphaned-objects.ts";
import {
  completeProcessingRun,
  failProcessingRun,
  reconcilePendingJobs,
  storeAggregatedTranscript,
} from "./processing-runs.ts";
import { processingRuns, sessionArtifacts, sessionSegments, sessions, users } from "./schema.ts";
import { deleteSession } from "./session-deletion.ts";
import { listSessionProblems } from "./session-problems.ts";
import { restartStuckRun } from "./stuck-runs.ts";
import {
  artifactWrite,
  createCampaign,
  jobs,
  run,
  segment,
  session,
  transcribeClip,
} from "./testing/fixtures.ts";
import { aggregate, writeUp } from "./testing/room-fixtures.ts";
import {
  completeTrackSplit,
  countUnsplitTracks,
  createTrackUploadSession,
  exhaustTrackSplit,
  failTrackSplit,
  requeueTrackOverTime,
  waitTrackSplit,
  getSilentRecordings,
  getTrackSplitTarget,
  listSilentRecordings,
  listUnsplitTracks,
  type TrackClip,
} from "./tracks.ts";
import {
  TRACK_BREAKS_FFMPEG,
  TRACK_RECORDING_GONE,
  TRACK_SPLIT_EXHAUSTED,
} from "./unsplit-tracks.ts";
import { STORAGE_GAVE_UP_PREFIX } from "./domain.ts";
import {
  canFinishWithGaps,
  claimSegmentForTranscription,
  clipAudioExpired,
  clipAudioNotFound,
  completeSegmentTranscription,
  failSegmentTranscription,
  getAudioSegmentRefs,
  getClipFailures,
  getFailedSessionClips,
  getTranscriptGapSummary,
  getTranscriptSegments,
  startFailedTranscriptionRetry,
  startLateClipTranscription,
  startTranscriptRegeneration,
} from "./transcription.ts";

// Per-player uploads against a real Postgres (`pnpm test:db`): each track
// waits as a "recording" segment that holds the barrier until the worker
// replaces it with its clips.

afterEach(() => vi.unstubAllEnvs());

const STARTED = new Date("2026-11-28T23:30:00.000Z");

async function upload(players = ["lyra", "pip"], campaign?: string) {
  const campaignId = campaign ?? (await createCampaign());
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
async function finishRun(sessionId: string, runId: string) {
  await db.update(processingRuns).set({ status: "done" }).where(eq(processingRuns.id, runId));
  await db
    .update(sessions)
    .set({ status: "done", activeRunId: null })
    .where(eq(sessions.id, sessionId));
}

// One that pg-boss doesn't know, for when only the track's row matters.
const attempt = () => ({ id: randomUUID(), retryCount: 0 });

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

const setSegment = (id: string, to: Partial<typeof sessionSegments.$inferInsert>) =>
  db.update(sessionSegments).set(to).where(eq(sessionSegments.segmentId, id));

const one = (username: string | null, silent = 1, of = 1) => ({ username, silent, of });

describe("files in which Libby couldn't hear anyone (Postgres)", () => {
  it("names a file only once it was searched and gave nothing", async () => {
    const { sessionId, job } = await upload(["lyra", "pip", "quill", "rook", "sage", "tess"]);
    const none = { total: 6, players: [], nobody: false, tookTrialSlot: false };
    // All of them wait.
    expect(await getSilentRecordings(sessionId)).toEqual(none);
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 2)]);
    await failTrackSplit(job("track-02"), "ffmpeg refused it");
    await failTrackSplit(job("track-03"), TRACK_RECORDING_GONE);
    await failTrackSplit(job("track-04"), TRACK_BREAKS_FFMPEG);
    expect(await getSilentRecordings(sessionId)).toEqual(none);
    await completeTrackSplit(job("track-05"), []);
    expect(await getSilentRecordings(sessionId)).toEqual({
      total: 6,
      players: [one("SAGE")],
      nobody: false,
      tookTrialSlot: false,
    });
    // Another one failed for good, which says nothing of what is in it.
    await exhaustTrackSplit(job("track-06"));
    expect(await getSilentRecordings(sessionId)).toEqual({
      total: 6,
      players: [one("SAGE")],
      nobody: false,
      tookTrialSlot: false,
    });

    const { campaignId } = await session(sessionId);
    const other = await upload();
    expect([...(await listSilentRecordings(campaignId))]).toEqual([
      [sessionId, { total: 6, players: [one("SAGE")], nobody: false, tookTrialSlot: false }],
    ]);
    expect((await listSilentRecordings((await session(other.sessionId)).campaignId)).size).toBe(0);
  });

  it("doesn't call a file silent whose clips have no words, expired or are gone", async () => {
    vi.stubEnv("AUDIO_KEEP_DAYS", "30");
    const { sessionId, job } = await upload(["lyra", "pip"]);
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 2)]);
    await completeTrackSplit(job("track-02"), [clip("track-02-00001", 3, 4)]);
    await db.execute(sql`update session_segments set created_at = now() - interval '90 days',
      transcript = null, error = ${clipAudioNotFound("gone")},
      transcription_status = 'failed' where session_id = ${sessionId}
      and segment_id like 'track-%-%'`);
    expect(await getSilentRecordings(sessionId)).toEqual({
      total: 2,
      players: [],
      nobody: false,
      tookTrialSlot: false,
    });
  });

  it("says the same after Run again, and long after its files are gone", async () => {
    const { sessionId, runId, job } = await upload(["lyra", "pip"]);
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 2)]);
    await completeTrackSplit(job("track-02"), []);
    const pip = { total: 2, players: [one("PIP")], nobody: false, tookTrialSlot: false };
    await transcribeClip(sessionId, "track-01-00001");
    await finishRun(sessionId, runId);
    expect(await getSilentRecordings(sessionId)).toEqual(pip);
    const refs = await getAudioSegmentRefs(sessionId);
    await startTranscriptRegeneration(sessionId, refs);
    expect(await getSilentRecordings(sessionId)).toEqual(pip);
    await db.execute(sql`update session_segments set created_at = now() - interval '900 days'`);
    expect(await getSilentRecordings(sessionId)).toEqual(pip);
  });

  it("keeps the name of the upload when the player is renamed or leaves the campaign", async () => {
    const { sessionId, job } = await upload(["lyra", "pip"]);
    await completeTrackSplit(job("track-02"), []);
    await db.insert(users).values({ id: "pip", username: "Pippa" }).onConflictDoNothing();
    await db.execute(sql`update users set username = 'Pippa' where id = 'pip'`);
    await db.execute(sql`delete from campaign_members where user_id = 'pip'`);
    expect((await getSilentRecordings(sessionId))!.players).toEqual([one("PIP")]);
  });

  it("counts a player's files, and those of players with one name together", async () => {
    const { sessionId, job } = await upload(["lyra", "pip", "lyra", "Pip"]);
    await completeTrackSplit(job("track-03"), []);
    await completeTrackSplit(job("track-04"), []);
    expect(await getSilentRecordings(sessionId)).toEqual({
      total: 4,
      players: [one("LYRA", 1, 2), one("PIP", 1, 2)],
      nobody: false,
      tookTrialSlot: false,
    });
  });

  it("tells players without a stored name apart", async () => {
    const { sessionId, job } = await upload(["lyra", "pip", "quill"]);
    await completeTrackSplit(job("track-01"), []);
    await completeTrackSplit(job("track-02"), []);
    await db.update(sessionSegments).set({ username: null });
    expect((await getSilentRecordings(sessionId))!.players).toEqual([one(null), one(null)]);
  });

  it("says when nobody was heard in the other files either, once each was read", async () => {
    const { sessionId, runId, job } = await upload(["lyra", "pip"]);
    await completeTrackSplit(job("track-01"), [
      clip("track-01-00001", 1, 2),
      clip("track-01-00002", 3, 4),
    ]);
    await completeTrackSplit(job("track-02"), []);
    const nobody = async () => {
      const { campaignId } = await session(sessionId);
      const found = (await getSilentRecordings(sessionId))!.nobody;
      expect((await listSilentRecordings(campaignId)).get(sessionId)!.nobody).toBe(found);
      return found;
    };
    await transcribeClip(sessionId, "track-01-00001", null);
    expect(await nobody()).toBe(false);
    await transcribeClip(sessionId, "track-01-00002", null);
    // Not before the session has finished.
    expect(await nobody()).toBe(false);
    await aggregate(runId);
    await completeProcessingRun(runId);
    expect((await session(sessionId)).status).toBe("done");
    expect(await nobody()).toBe(true);
    // A clip or a file that couldn't be used is another reason.
    await setSegment("track-01-00002", { transcriptionStatus: "failed" });
    expect(await nobody()).toBe(false);
    await setSegment("track-01-00002", { transcriptionStatus: "completed" });
    expect(await nobody()).toBe(true);
    for (const audioStatus of ["failed", "recording"] as const) {
      await setSegment("track-01", { audioStatus });
      expect(await nobody()).toBe(false);
    }
  });

  it("says so whatever was heard in the campaign's other sessions", async () => {
    const campaignId = await createCampaign();
    const heard = await upload(["lyra"], campaignId);
    await completeTrackSplit(heard.job("track-01"), [clip("track-01-00001", 1, 2)]);
    await transcribeClip(heard.sessionId, "track-01-00001");
    const { sessionId, runId, job } = await upload(["lyra", "pip"], campaignId);
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 2)]);
    await completeTrackSplit(job("track-02"), []);
    await transcribeClip(sessionId, "track-01-00001", null);
    await aggregate(runId);
    await completeProcessingRun(runId);
    expect((await getSilentRecordings(sessionId))!.nobody).toBe(true);
    expect((await listSilentRecordings(campaignId)).get(sessionId)!.nobody).toBe(true);
  });

  it("doesn't say so of a session with a transcript", async () => {
    const { sessionId, runId, job } = await upload(["lyra", "pip"]);
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 2)]);
    await completeTrackSplit(job("track-02"), []);
    await transcribeClip(sessionId, "track-01-00001");
    await aggregate(runId);
    await writeUp(runId);
    expect(await getSilentRecordings(sessionId)).toMatchObject({
      players: [one("PIP")],
      nobody: false,
      tookTrialSlot: false,
    });
  });

  it("goes by the session's own clips, though every session has a track-01", async () => {
    const campaignId = await createCampaign();
    const silent = await upload(["lyra"], campaignId);
    const heard = await upload(["lyra"], campaignId);
    await completeTrackSplit(silent.job("track-01"), []);
    await completeTrackSplit(heard.job("track-01"), [clip("track-01-00001", 1, 2)]);
    expect((await getSilentRecordings(silent.sessionId))!.players).toEqual([one("LYRA")]);
    expect((await getSilentRecordings(heard.sessionId))!.players).toEqual([]);
    expect([...(await listSilentRecordings(campaignId)).keys()]).toEqual([silent.sessionId]);
  });

  it("knows whether the session has one of the DM's free trial sessions", async () => {
    const { sessionId, job } = await upload(["lyra"]);
    await completeTrackSplit(job("track-01"), []);
    const took = async (to: Partial<typeof sessions.$inferInsert>) => {
      await db.update(sessions).set(to).where(eq(sessions.id, sessionId));
      return (await getSilentRecordings(sessionId))!.tookTrialSlot;
    };
    expect(await took({ status: "done" })).toBe(false);
    expect(await took({ billingBasis: "trial" })).toBe(true);
    // A failed one gives it back, whatever it was before it failed.
    expect(await took({ status: "failed" })).toBe(false);
  });

  it("has nothing to say of a recording by the bot", async () => {
    const { sessionId, job } = await upload(["lyra"]);
    await completeTrackSplit(job("track-01"), []);
    await db.update(sessions).set({ source: "discord" }).where(eq(sessions.id, sessionId));
    expect(await getSilentRecordings(sessionId)).toBeNull();
  });
});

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

  it("keeps a split track's file until its session is deleted, and counts it nowhere", async () => {
    vi.stubEnv("AUDIO_KEEP_DAYS", "30");
    const { sessionId, runId, job } = await upload(["lyra"]);
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 2)]);
    await transcribeClip(sessionId, "track-01-00001");
    await aggregate(runId);
    await writeUp(runId);
    // Long past the limit, so its file and the clip's have expired.
    await db.execute(sql`update session_segments set created_at = now() - interval '90 days'`);

    expect(await countUnsplitTracks(sessionId)).toBe(0);
    expect(await getTranscriptGapSummary(sessionId)).toMatchObject({ clips: 0, unread: 0 });
    expect(await getMissedAudio(sessionId)).toBeNull();
    expect(await getAudioKept(sessionId)).toBeNull();
    expect((await listSessionProblems()).filter((p) => p.sessionId === sessionId)).toEqual([]);

    // Run again transcribes the clip it has, and cuts nothing.
    const refs = await getAudioSegmentRefs(sessionId);
    expect(refs.map((ref) => ref.segmentId)).toEqual(["track-01-00001"]);
    const splits = (await splitJobs()).length;
    const again = await startTranscriptRegeneration(sessionId, refs);
    expect(await splitJobs()).toHaveLength(splits);
    expect((await segment(sessionId, "track-01"))!.audioStatus).toBe("discarded");
    await finishRun(sessionId, again);

    const { campaignId } = (await session(sessionId))!;
    const { objects } = await deleteSession(campaignId, sessionId, "dm", []);
    expect(
      objects
        .filter(({ kind }) => kind === "audio")
        .map((o) => o.objectKey)
        .toSorted(),
    ).toEqual(["audio/track-01-00001.ogg", `audio/${sessionId}/track-01.flac`].toSorted());
    // The worker's sweep removes it too, should the web app not get to it.
    const listed = await listOrphanedObjects();
    expect((await forgetUsedObjects(listed)).map((o) => o.objectKey)).toContain(
      `audio/${sessionId}/track-01.flac`,
    );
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

  it("tells recordings Libby couldn't read from clips that aren't saved", async () => {
    const none = await upload();
    for (const id of ["track-01", "track-02"]) await failTrackSplit(none.job(id), "unreadable");
    const some = await upload();
    // Read, but silent from start to end.
    await completeTrackSplit(some.job("track-01"), []);
    await failTrackSplit(some.job("track-02"), "unreadable");
    expect(await getFailedSessionClips(none.sessionId)).toMatchObject({ unread: 2, read: 0 });
    expect(await getFailedSessionClips(some.sessionId)).toMatchObject({ unread: 1, read: 1 });

    // Libby could read this one, and only failed to cut it.
    const uncut = await upload();
    await exhaustTrackSplit(uncut.job("track-01"), TRACK_SPLIT_EXHAUSTED);
    expect(await getFailedSessionClips(uncut.sessionId)).toMatchObject({
      unsplit: 2,
      unsaved: 0,
      unread: 0,
    });

    const done = await upload();
    await completeTrackSplit(done.job("track-01"), [clip("track-01-00001", 1, 2)]);
    await failTrackSplit(done.job("track-02"), "unreadable");
    await transcribeClip(done.sessionId, "track-01-00001");
    await aggregate(done.runId);
    await writeUp(done.runId);
    expect(await getTranscriptGapSummary(done.sessionId)).toMatchObject({ clips: 0, unread: 1 });

    const problems = await listSessionProblems();
    const listed = (id: string) => problems.find((problem) => problem.sessionId === id);
    expect(listed(none.sessionId)).toMatchObject({ unreadRecordings: 2, readAudio: 0 });
    expect(listed(some.sessionId)).toMatchObject({ unreadRecordings: 1, readAudio: 1 });
    expect(listed(done.sessionId)).toMatchObject({
      kind: "partial",
      gaps: { lost: 0, unread: 1, failed: 0 },
    });
  });

  it("offers no finish without lost clips for a recording that can't be read", async () => {
    const { sessionId, runId, job } = await upload();
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 2)]);
    await failTrackSplit(job("track-02"), "unreadable");
    await transcribeClip(sessionId, "track-01-00001");
    await failProcessingRun(runId, "fetch failed");
    expect(await canFinishWithGaps(sessionId)).toBe(false);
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

const jobsOf = (track: SplitTrackJob) =>
  db.execute<{ id: string; state: string }>(
    sql`select id, state from pgboss.job where name = ${JOB_QUEUES.splitTrack}
      and data->>'runId' = ${track.runId} and data->>'segmentId' = ${track.segmentId}
      order by created_on`,
  );

describe("a track that ran into the time limit (Postgres)", () => {
  // Takes Pip's job, the first of a session's two, as a worker does.
  async function running() {
    const mine = await upload(["lyra", "pip"]);
    const pip = mine.job("track-02");
    await db.execute(
      sql`update pgboss.job set start_after = now() + interval '1 hour'
        where name = ${JOB_QUEUES.splitTrack} and data->>'segmentId' <> 'track-02'`,
    );
    const boss = await startJobQueue();
    const [taken] = await boss.fetch(JOB_QUEUES.splitTrack, { includeMetadata: true });
    expect(taken!.data).toEqual(pip);
    await db.execute(sql`update pgboss.job set start_after = now() where state = 'created'`);
    return { ...mine, pip, boss, taken: taken! };
  }

  it("goes behind the tracks waiting now, once", async () => {
    const { pip, boss, taken, job } = await running();
    const other = await upload(["quill"]);
    expect(await requeueTrackOverTime(pip, taken)).toBe(true);
    const later = await upload(["wren"]);
    const order = [];
    for (;;) {
      const [next] = await boss.fetch(JOB_QUEUES.splitTrack, { includeMetadata: true });
      if (!next) break;
      order.push(next);
    }
    expect(order.map(({ data }) => data)).toEqual([
      job("track-01"),
      other.job("track-01"),
      pip,
      later.job("track-01"),
    ]);
    // The second run into the limit queues nothing, nor does a late one, and
    // neither ends the job.
    expect(await requeueTrackOverTime(pip, order[2]!)).toBe(false);
    await failTrackSplit(pip, TRACK_BREAKS_FFMPEG);
    expect(await requeueTrackOverTime(pip, order[2]!)).toBe(false);
    expect((await jobsOf(pip)).map(({ state }) => state)).toEqual(["completed", "active"]);
  });

  it("has one job when its worker dies right after queueing the new one", async () => {
    const { pip, boss, taken } = await running();
    await requeueTrackOverTime(pip, taken);
    // The old job never comes back, however it is ended or given up on.
    await db.execute(
      sql`update pgboss.job set heartbeat_on = now() - interval '1 hour',
        started_on = now() - interval '9 hours' where id = ${taken.id}::uuid`,
    );
    await boss.supervise(JOB_QUEUES.splitTrack);
    await boss.fail(JOB_QUEUES.splitTrack, taken, { message: "late" });
    const [old, next, ...more] = await jobsOf(pip);
    expect(old).toEqual({ id: taken.id, state: "completed" });
    expect(next).toMatchObject({ state: "created" });
    expect(more).toEqual([]);
  });

  it("keeps its job when the new one can't be queued", async () => {
    const { sessionId, pip, taken } = await running();
    await db.execute(sql`create function pg_temp.die() returns trigger language plpgsql
      as $$ begin raise exception 'worker gone'; end $$`);
    await db.execute(sql`create trigger die before insert on pgboss.job
      for each row execute function pg_temp.die()`);
    try {
      await expect(requeueTrackOverTime(pip, taken)).rejects.toMatchObject({
        cause: { message: "worker gone" },
      });
    } finally {
      await db.execute(sql`drop trigger die on pgboss.job`);
    }
    expect(await jobsOf(pip)).toEqual([{ id: taken.id, state: "active" }]);
    expect((await segment(sessionId, "track-02"))!.error).toBeNull();
  });

  it("gets no second job from a worker that had lost it", async () => {
    const { pip, boss, taken } = await running();
    await boss.fail(JOB_QUEUES.splitTrack, taken, { message: "no heartbeat" });
    expect(await requeueTrackOverTime(pip, taken)).toBe(true);
    expect(await jobsOf(pip)).toEqual([{ id: taken.id, state: "retry" }]);
    // Nor once another worker has it.
    await db.execute(sql`update pgboss.job set start_after = now()`);
    await db.execute(sql`update session_segments set error = null`);
    await db.execute(sql`delete from pgboss.job where state = 'created'`);
    await boss.fetch(JOB_QUEUES.splitTrack);
    expect(await requeueTrackOverTime(pip, taken)).toBe(true);
    expect(await jobsOf(pip)).toEqual([{ id: taken.id, state: "active" }]);
  });

  it("gets no second job when the queue takes the job back at that moment", async () => {
    const { pip, taken } = await running();
    let requeued!: Promise<boolean>;
    await db.transaction(async (tx) => {
      // As pg-boss does with a job whose worker went silent, not yet committed.
      await tx.execute(sql`update pgboss.job set state = 'retry' where id = ${taken.id}::uuid`);
      requeued = requeueTrackOverTime(pip, taken);
      await vi.waitFor(async () => {
        const [row] = await db.execute<{ waiting: number }>(sql`
          select count(*)::int as waiting from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`);
        expect(row!.waiting).toBe(1);
      });
    });
    await requeued;
    expect(await jobsOf(pip)).toEqual([{ id: taken.id, state: "retry" }]);
  });

  it("holds its session until the new job is done", async () => {
    const { sessionId, runId, pip, taken, job } = await running();
    await requeueTrackOverTime(pip, taken);
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 3)]);
    await transcribeClip(sessionId, "track-01-00001");
    // Hours behind other tracks, and over a restart of the worker.
    await db.execute(sql`update processing_runs set updated_at = now() - interval '9 hours'`);
    await db.execute(sql`update session_segments set updated_at = now() - interval '9 hours'`);
    await reconcilePendingJobs();
    expect(await jobsOf(pip)).toHaveLength(2);
    expect((await run(runId)).status).toBe("transcribing");
    expect(await listSessionProblems()).toEqual([]);
    // Listed once the queue stands still, but starting it again is refused.
    await db.execute(sql`update pgboss.job set started_on = now() - interval '4 hours',
      completed_on = completed_on - interval '4 hours'`);
    const [problem] = await listSessionProblems();
    expect(await restartStuckRun(runId, problem!.at.getTime())).toEqual({ kind: "live-job" });
    expect(await getTrackSplitTarget(pip)).not.toBeNull();

    await completeTrackSplit(pip, [clip("track-02-00001", 4, 5)]);
    await transcribeClip(sessionId, "track-02-00001");
    expect((await run(runId)).status).toBe("aggregating");
    expect(await getTranscriptSegments(runId)).toHaveLength(2);
  });
});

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

  it("looks for a track that was gone again, and leaves nothing up for it", async () => {
    const { sessionId, runId, job } = await upload(["lyra", "pip"]);
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 3)]);
    await transcribeClip(sessionId, "track-01-00001");
    await failTrackSplit(job("track-02"), TRACK_RECORDING_GONE);
    await storeAggregatedTranscript(runId, artifactWrite("transcript"));
    await finishRun(sessionId, runId);
    expect(await listUnsplitTracks(sessionId)).toEqual([expect.objectContaining({ gone: true })]);
    expect((await listSessionProblems())[0]).toMatchObject({ kind: "partial", unsplitTracks: 1 });

    // Still gone: nothing is written again.
    const second = await startFailedTranscriptionRetry(sessionId);
    await failTrackSplit({ ...job("track-02"), runId: second }, TRACK_RECORDING_GONE);
    expect((await run(second)).status).toBe("failed");
    expect(await session(sessionId)).toMatchObject({ status: "done", activeRunId: null });
    expect((await getTranscriptGapSummary(sessionId)).goneTracks).toEqual([
      { username: "PIP", player: "track-02", hasMore: false },
    ]);

    // It is back.
    const third = await startFailedTranscriptionRetry(sessionId);
    const again = { ...job("track-02"), runId: third };
    expect(await getTrackSplitTarget(again)).toMatchObject({ userId: "pip" });
    await completeTrackSplit(again, [clip("track-02-00001", 3, 4)]);
    await transcribeClip(sessionId, "track-02-00001");
    expect((await run(third)).status).toBe("aggregating");
    expect(await getTranscriptSegments(third)).toHaveLength(2);
  });

  // Finished with Lyra's line; the storage didn't have the other tracks.
  async function finishedWithout(...players: string[]) {
    const { sessionId, runId, job } = await upload(["lyra", ...players]);
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 3)]);
    await transcribeClip(sessionId, "track-01-00001");
    for (const index of players.keys()) {
      await failTrackSplit(job(`track-0${index + 2}`), TRACK_RECORDING_GONE);
    }
    await storeAggregatedTranscript(runId, artifactWrite("transcript"));
    await finishRun(sessionId, runId);
    return { sessionId, job };
  }

  it("writes nothing again for a track that is back but can't be read", async () => {
    const { sessionId, job } = await finishedWithout("pip");
    const again = await startFailedTranscriptionRetry(sessionId);
    await failTrackSplit(
      { ...job("track-02"), runId: again },
      "Libby couldn't read this recording",
    );
    expect((await run(again)).status).toBe("failed");
    expect(await session(sessionId)).toMatchObject({ status: "done", activeRunId: null });
  });

  it("publishes what an earlier run got of one track while another is still gone", async () => {
    const { sessionId, job } = await finishedWithout("pip", "quill");
    // Pip's track is back, but the transcript couldn't be put together.
    const first = await startFailedTranscriptionRetry(sessionId);
    await completeTrackSplit({ ...job("track-02"), runId: first }, [clip("track-02-00001", 3, 4)]);
    await transcribeClip(sessionId, "track-02-00001");
    await failTrackSplit({ ...job("track-03"), runId: first }, TRACK_RECORDING_GONE);
    expect((await run(first)).status).toBe("aggregating");
    await failProcessingRun(first, "S3 said no");
    // So the failures page doesn't say that another run may change nothing.
    expect(await listSessionProblems()).toMatchObject([{ sessionId, unpublishedText: true }]);

    const second = await startFailedTranscriptionRetry(sessionId);
    await failTrackSplit({ ...job("track-03"), runId: second }, TRACK_RECORDING_GONE);
    expect((await run(second)).status).toBe("aggregating");
    expect(await getTranscriptSegments(second)).toHaveLength(2);
    await storeAggregatedTranscript(second, artifactWrite("transcript"));
    // As a run that finishes does.
    await db.update(sessionArtifacts).set({ isCurrent: false });
    await db
      .update(sessionArtifacts)
      .set({ isCurrent: true })
      .where(eq(sessionArtifacts.generatedByRunId, second));
    await finishRun(sessionId, second);
    expect(await listSessionProblems()).toMatchObject([{ sessionId, unpublishedText: false }]);

    // Published now, so the next one has nothing to write.
    const third = await startFailedTranscriptionRetry(sessionId);
    await failTrackSplit({ ...job("track-03"), runId: third }, TRACK_RECORDING_GONE);
    expect((await run(third)).status).toBe("failed");
  });

  it("writes again when a clip of its own gave text, though a track is still gone", async () => {
    const { sessionId, job } = await finishedWithout("pip", "quill");
    const again = await startFailedTranscriptionRetry(sessionId);
    await completeTrackSplit({ ...job("track-02"), runId: again }, [clip("track-02-00001", 3, 4)]);
    await failTrackSplit({ ...job("track-03"), runId: again }, TRACK_RECORDING_GONE);
    // Stored with a time before the published transcript: its job is what counts.
    await db
      .update(sessionArtifacts)
      .set({ createdAt: new Date(Date.now() + 60_000) })
      .where(eq(sessionArtifacts.sessionId, sessionId));
    await transcribeClip(sessionId, "track-02-00001");
    expect((await run(again)).status).toBe("aggregating");
  });

  it("tries a track that breaks ffmpeg once more, at no cost to the others", async () => {
    const { sessionId, runId, job } = await upload(["lyra", "pip"]);
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 3)]);
    await transcribeClip(sessionId, "track-01-00001");
    // The first run goes on without it.
    await failTrackSplit(job("track-02"), TRACK_BREAKS_FFMPEG);
    expect((await run(runId)).status).toBe("aggregating");
    await storeAggregatedTranscript(runId, artifactWrite("transcript"));
    await finishRun(sessionId, runId);
    expect(await listUnsplitTracks(sessionId)).toEqual([
      expect.objectContaining({ gone: false, breaks: true }),
    ]);
    expect((await listSessionProblems())[0]).toMatchObject({ kind: "partial", unsplitTracks: 1 });
    const results = async () => ({
      session: await session(sessionId),
      artifacts: await db.execute(
        sql`select id, is_current from session_artifacts where session_id = ${sessionId}`,
      ),
      text: (await segment(sessionId, "track-01-00001"))!.transcript,
    });
    const { updatedAt: _, ...before } = (await results()).session as { updatedAt?: Date };
    const { artifacts, text } = await results();
    expect(text).not.toBeNull();

    // It breaks once more: the session keeps all it has, and nothing is written again.
    const second = await startFailedTranscriptionRetry(sessionId);
    expect((await splitJobs()).filter((queued) => queued.runId === second)).toEqual([
      { sessionId, runId: second, segmentId: "track-02" },
    ]);
    await failTrackSplit({ ...job("track-02"), runId: second }, TRACK_BREAKS_FFMPEG);
    expect((await run(second)).status).toBe("failed");
    const after = await results();
    expect(after.session).toMatchObject(before);
    expect(after).toMatchObject({ artifacts, text });
    expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toHaveLength(1);
    expect((await listSessionProblems()).map(({ kind }) => kind)).toEqual(["partial"]);

    // A newer ffmpeg gets through it.
    const third = await startFailedTranscriptionRetry(sessionId);
    await completeTrackSplit({ ...job("track-02"), runId: third }, [clip("track-02-00001", 3, 4)]);
    await transcribeClip(sessionId, "track-02-00001");
    expect((await run(third)).status).toBe("aggregating");
    expect(await getTranscriptSegments(third)).toHaveLength(2);
  });

  it.each([
    ["failed", null, "pending"],
    ["failed", undefined, "completed"],
    ["done", null, "completed"],
  ])(
    "listens again to clips without words only in a failed session in which no clip has any (%s, %s)",
    async (status, other, again) => {
      const { sessionId, job } = await upload(["lyra", "pip"]);
      await completeTrackSplit(job("track-01"), [
        clip("track-01-00001", 1, 3),
        clip("track-01-00002", 4, 6),
      ]);
      await transcribeClip(sessionId, "track-01-00001", null);
      await transcribeClip(sessionId, "track-01-00002", other);
      await failTrackSplit(job("track-02"), TRACK_BREAKS_FFMPEG);
      await db.execute(sql`update sessions set status = ${status}, active_run_id = null
        where id = ${sessionId}`);

      await startFailedTranscriptionRetry(sessionId);

      for (const id of ["track-01-00001", "track-01-00002"]) {
        expect((await segment(sessionId, id))!.transcriptionStatus).toBe(again);
      }
    },
  );

  it("names whose recording ffmpeg breaks on, and which of theirs", async () => {
    const { sessionId, runId, job } = await upload(["lyra", "pip", "lyra", "lyra"]);
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 3)]);
    await transcribeClip(sessionId, "track-01-00001");
    await failTrackSplit(job("track-02"), TRACK_BREAKS_FFMPEG);
    await failTrackSplit(job("track-03"), TRACK_BREAKS_FFMPEG);
    await failTrackSplit(job("track-04"), "Libby couldn't read this recording");
    const breakingTracks = [
      { username: "PIP", place: 1, of: 1 },
      { username: "LYRA", place: 2, of: 3 },
    ];
    expect(await getClipFailures(sessionId)).toMatchObject({ lostClips: 0, breakingTracks });
    // The page everyone reads gets only how many there are.
    expect(await getTranscriptGapSummary(sessionId)).toMatchObject({
      clips: 0,
      unread: 1,
      goneTracks: [],
      breakingTracks: 2,
    });
    await storeAggregatedTranscript(runId, artifactWrite("transcript"));
    await finishRun(sessionId, runId);
    expect((await listSessionProblems())[0]).toMatchObject({
      kind: "partial",
      gaps: { lost: 0, unread: 1, breaking: 2, failed: 0 },
      clipFailures: { breakingTracks },
    });
  });

  it("counts runs into the time limit anew for each run and track", async () => {
    const { sessionId, runId, job } = await upload(["lyra", "pip"]);
    const pip = job("track-02");
    expect(await requeueTrackOverTime(pip, attempt())).toBe(true);
    expect(await requeueTrackOverTime(job("track-01"), attempt())).toBe(true);
    // Held for the storage in between: a new job of the same run.
    await db.execute(sql`update pgboss.job set state = 'active'`);
    const [held] = await jobsOf(pip);
    expect(await waitTrackSplit(pip, { id: held!.id, retryCount: 0 }, "S3 is away", 60)).toBe(
      "began",
    );
    expect(await getTrackSplitTarget(pip)).not.toBeNull();
    expect(await requeueTrackOverTime(pip, attempt())).toBe(false);
    await failTrackSplit(pip, TRACK_BREAKS_FFMPEG);
    // A late job leaves the reason alone, which Run again goes by.
    await requeueTrackOverTime(pip, attempt());
    expect((await segment(sessionId, "track-02"))!.error).toBe(TRACK_BREAKS_FFMPEG);
    // The other one got through after all.
    await completeTrackSplit(job("track-01"), [clip("track-01-00001", 1, 3)]);
    expect((await segment(sessionId, "track-01"))!.error).toBeNull();
    await transcribeClip(sessionId, "track-01-00001");
    await storeAggregatedTranscript(runId, artifactWrite("transcript"));
    await finishRun(sessionId, runId);

    const again = { ...pip, runId: await startFailedTranscriptionRetry(sessionId) };
    // A late job of the run before changes nothing.
    await requeueTrackOverTime(pip, attempt());
    expect(await requeueTrackOverTime(again, attempt())).toBe(true);
    expect(await requeueTrackOverTime(again, attempt())).toBe(false);
  });

  it("finishes a session that never finished without a track that breaks ffmpeg again", async () => {
    const { sessionId, job } = await upload(["lyra", "pip"]);
    await failTrackSplit(job("track-02"), TRACK_BREAKS_FFMPEG);
    await exhaustTrackSplit(job("track-01"));
    const again = await startFailedTranscriptionRetry(sessionId);
    await failTrackSplit({ ...job("track-02"), runId: again }, TRACK_BREAKS_FFMPEG);
    await completeTrackSplit({ ...job("track-01"), runId: again }, [clip("track-01-00001", 1, 3)]);
    await transcribeClip(sessionId, "track-01-00001");
    expect((await run(again)).status).toBe("aggregating");
  });

  it("leaves a gap a gap: a track that can't be read", async () => {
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
      clipsWithWords: 0,
      storageClips: 1,
      storageHeldFor: "1.5 days",
      // The unread one is counted apart.
      lostClips: 0,
      notFoundClips: 0,
      expiredClips: 0,
      goneTracks: [{ username: "PIP", player: "track-02", hasMore: false }],
      breakingTracks: [],
    };
    expect(await getClipFailures(sessionId)).toEqual(failures);
    expect(await getTranscriptGapSummary(sessionId)).toMatchObject({
      clips: 0,
      unread: 1,
      goneTracks: [{ username: "PIP", hasMore: false }],
    });
    expect(await getFailedSessionClips(sessionId)).toMatchObject({
      unsplit: 1,
      unsaved: 1,
      unread: 1,
    });
    expect((await listSessionProblems()).find((p) => p.runId === runId)).toMatchObject({
      kind: "failed",
      gaps: { lost: 0, unread: 1 },
      lostClips: 1,
      unsplitTracks: 1,
      unreadRecordings: 1,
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
      { username: "LYRA", player: "track-01", hasMore: true },
      { username: "PIP", hasMore: false },
    ];
    expect(await getClipFailures(sessionId)).toMatchObject({ goneTracks });
    expect(await getTranscriptGapSummary(sessionId)).toMatchObject({ clips: 0, goneTracks });
    await exhaustTrackSplit(job("track-04"));
    expect((await listSessionProblems()).find((p) => p.runId === runId)).toMatchObject({
      clipFailures: { goneTracks },
    });
  });

  it("counts another recording only while something of it can be in the transcript", async () => {
    const { sessionId, runId, job } = await upload(["lyra", "lyra"]);
    await completeTrackSplit(job("track-01"), [
      clip("track-01-00001", 1, 3),
      clip("track-01-00002", 5, 6),
    ]);
    await failTrackSplit(job("track-02"), TRACK_RECORDING_GONE);
    const hasMore = async () => (await getClipFailures(sessionId)).goneTracks[0]!.hasMore;
    const miss = async (id: string, error: string) => {
      const jobId = (await segment(sessionId, id))!.transcriptionJobId!;
      await claimSegmentForTranscription(jobId, runId, sessionId, id);
      await failSegmentTranscription(jobId, runId, sessionId, id, error);
    };
    // The audio of the second clip may still be there.
    await miss("track-01-00001", clipAudioNotFound("audio"));
    expect(await hasMore()).toBe(true);
    await miss("track-01-00002", clipAudioExpired("audio", 30));
    expect(await hasMore()).toBe(false);
    // Text it has already stays, whatever became of the audio.
    await db
      .update(sessionSegments)
      .set({ transcript: { text: "I open the door." } as never })
      .where(eq(sessionSegments.segmentId, "track-01-00001"));
    expect(await hasMore()).toBe(true);
  });

  it("counts the clips with words, and no silent one", async () => {
    const { sessionId, job } = await upload(["lyra", "pip"]);
    await completeTrackSplit(job("track-01"), [
      clip("track-01-00001", 1, 3),
      clip("track-01-00002", 5, 6),
    ]);
    await failTrackSplit(job("track-02"), TRACK_RECORDING_GONE);
    const words = async () => (await getClipFailures(sessionId)).clipsWithWords;
    await transcribeClip(sessionId, "track-01-00001", null);
    expect(await words()).toBe(0);
    await transcribeClip(sessionId, "track-01-00002");
    expect(await words()).toBe(1);
    // Nor one that is to be transcribed again, though it keeps its text meanwhile.
    await db
      .update(sessionSegments)
      .set({ transcriptionStatus: "pending" })
      .where(eq(sessionSegments.segmentId, "track-01-00002"));
    expect(await words()).toBe(0);
  });

  it("tells players apart whose name isn't known, without saying who they are", async () => {
    const { sessionId, job } = await upload(["lyra", "lyra", "pip", "quill"]);
    for (const track of ["track-01", "track-02", "track-03"]) {
      await failTrackSplit(job(track), TRACK_RECORDING_GONE);
    }
    await db.update(sessionSegments).set({ username: null });
    const goneTracks = ["track-01", "track-01", "track-03"].map((player) => ({
      username: null,
      player,
      hasMore: false,
    }));
    expect((await getClipFailures(sessionId)).goneTracks).toEqual(goneTracks);
    expect((await getTranscriptGapSummary(sessionId)).goneTracks).toEqual(goneTracks);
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
    expect(await countUnsplitTracks(sessionId)).toBe(2);
    // Finishing now would leave Quill out for good. Pip's track is asked for again.
    expect(await canFinishWithGaps(sessionId)).toBe(false);

    const again = await startFailedTranscriptionRetry(sessionId);
    const queued = (await splitJobs()).filter((split) => split.runId === again);
    expect(queued.map(({ segmentId }) => segmentId).toSorted()).toEqual(["track-02", "track-03"]);
    expect(await segment(sessionId, "track-01-00001")).toMatchObject({
      transcriptionStatus: "completed",
      transcriptionRunId: again,
    });
    const pip = { sessionId, runId: again, segmentId: "track-02" };
    await failTrackSplit(pip, TRACK_RECORDING_GONE);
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
      clipsWithWords: 1,
      storageClips: 0,
      storageHeldFor: null,
      lostClips: 0,
      notFoundClips: 0,
      expiredClips: 0,
      goneTracks: [],
      breakingTracks: [],
    });
  });

  it("isn't started by itself", async () => {
    const { sessionId } = await failedUpload();
    expect(await startLateClipTranscription(sessionId)).toBeNull();
  });
});
