import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import {
  completeProcessingRun,
  failProcessingRun,
  reconcilePendingJobs,
  storeAggregatedTranscript,
  storeRunLedger,
  storeRunRecap,
  storeRunTitle,
} from "./processing-runs.ts";
import {
  beginClosingSession,
  finishClosingSession,
  markSegmentAudioFailed,
  markSegmentReady,
  registerLateSegments,
  registerRecordingSegment,
} from "./recording.ts";
import {
  handledSessionProblems,
  processingRuns,
  sessionSegments,
  sessions,
  users,
} from "./schema.ts";
import type { SessionRecap } from "./session-notes.ts";
import {
  countOpenSessionProblems,
  listSessionProblems,
  markSessionProblemHandled,
} from "./session-problems.ts";
import { createRoomRecordingSession } from "./speakers.ts";
import {
  artifactWrite,
  clipRef,
  createCampaign,
  recordClip,
  run,
  segment,
  startRecording,
  transcribeClip,
  type RecordingFixture,
} from "./testing/fixtures.ts";
import { completeTrackSplit, createTrackUploadSession, failTrackSplit } from "./tracks.ts";
import {
  failSegmentTranscription,
  startFailedTranscriptionRetry,
  takeOverClips,
} from "./transcription.ts";
import { TRACK_RECORDING_GONE } from "./unsplit-tracks.ts";

// "Mark handled" hides what the admin saw, never the same trouble when it
// comes back later: a stalled session nobody sees may be lost.
const ADMIN = "1000";
const hoursAgo = (hours: number) => sql`now() - make_interval(secs => ${hours * 3600})`;

beforeEach(async () => {
  await db.insert(users).values({ id: ADMIN, username: "Mira", isAdmin: true });
});

// The run's and its clips' last change.
async function lastMoved(runId: string, hours: number): Promise<void> {
  await db
    .update(processingRuns)
    .set({ updatedAt: hoursAgo(hours) })
    .where(eq(processingRuns.id, runId));
  await db
    .update(sessionSegments)
    .set({ updatedAt: hoursAgo(hours) })
    .where(eq(sessionSegments.transcriptionRunId, runId));
}

async function markedAt(runId: string, hours: number): Promise<void> {
  await db
    .update(handledSessionProblems)
    .set({ handledAt: hoursAgo(hours) })
    .where(eq(handledSessionProblems.runId, runId));
}

const loseDetectionJobs = () =>
  db.execute(sql`delete from pgboss.job where name = ${JOB_QUEUES.detectSpeakers}`);

// Each listed problem, and whether an admin's mark still counts.
async function listed(): Promise<[string, string, boolean][]> {
  const problems = await listSessionProblems();
  const open = problems.filter((one) => one.handledAt === null).length;
  expect(await countOpenSessionProblems()).toBe(open);
  return problems.map((one) => [one.kind, one.runId, one.handledAt !== null]);
}

async function transcribing(): Promise<RecordingFixture> {
  const recording = await startRecording();
  await recordClip(recording, "clip-1");
  await beginClosingSession(recording.sessionId, recording.runId);
  await finishClosingSession(recording.sessionId, recording.runId);
  return recording;
}

const loseRunJobs = () =>
  db.execute(sql`delete from pgboss.job
    where name in (${JOB_QUEUES.advanceProcessingRun}, ${JOB_QUEUES.transcribeSegment})`);

const passHours = (runId: string, hours: number) =>
  db.execute(sql`update processing_runs
    set updated_at = updated_at - make_interval(secs => ${hours * 3600}) where id = ${runId}`);

async function detecting(id = "room-1"): Promise<string> {
  return createRoomRecordingSession({
    id,
    campaignId: await createCampaign(),
    recordingObjectKey: `${id}.ogg`,
    startedAt: new Date(),
    expectedSpeakers: null,
  });
}

async function giveUp(sessionId: string, byRun: string): Promise<void> {
  const { transcriptionJobId } = await segment(sessionId, "clip-2");
  await failSegmentTranscription(transcriptionJobId!, byRun, sessionId, "clip-2", "bad clip");
}

// A finished session: clip 1 has words, 2 couldn't be transcribed, and the audio
// of 3 is lost.
async function finishedWithGaps(): Promise<RecordingFixture> {
  const recording = await startRecording();
  const { sessionId, runId } = recording;
  await recordClip(recording, "clip-1");
  await transcribeClip(sessionId, "clip-1");
  await recordClip(recording, "clip-2");
  await giveUp(sessionId, runId);
  await registerRecordingSegment(sessionId, runId, clipRef("clip-3"));
  await markSegmentAudioFailed(sessionId, runId, "clip-3", "no file");
  await beginClosingSession(sessionId, runId);
  await finishClosingSession(sessionId, runId);
  await storeAggregatedTranscript(runId, artifactWrite("transcript"));
  await storeRunLedger(runId, artifactWrite("ledger"));
  await storeRunRecap(runId, "recap", {
    version: 1,
    sections: {},
    stats: { durationSeconds: 60, speakers: [] },
  } as unknown as SessionRecap);
  await storeRunTitle(runId, "title");
  await completeProcessingRun(runId);
  return recording;
}

// Its gaps, marked.
async function markedGaps(): Promise<RecordingFixture> {
  const recording = await finishedWithGaps();
  await markSessionProblemHandled(recording.runId, "partial", ADMIN);
  expect(await listed()).toEqual([["partial", recording.runId, true]]);
  return recording;
}

describe("a problem marked handled that comes back", () => {
  it("lists a run that moved on by itself and stalled again", async () => {
    const { runId } = await transcribing();
    await lastMoved(runId, 8);
    await markSessionProblemHandled(runId, "stuck", ADMIN);
    await markedAt(runId, 6);
    expect(await listed()).toEqual([["stuck", runId, true]]);

    await lastMoved(runId, 3);
    expect(await listed()).toEqual([["stuck", runId, false]]);

    // The second stall can be marked as well, by whoever does it now.
    await markSessionProblemHandled(runId, "stuck", ADMIN);
    expect(await listed()).toEqual([["stuck", runId, true]]);
  });

  it("keeps the first mark when the same stall is marked twice", async () => {
    const { runId } = await transcribing();
    await lastMoved(runId, 8);
    await markSessionProblemHandled(runId, "stuck", ADMIN);
    await markedAt(runId, 6);
    const [first] = await listSessionProblems();
    await markSessionProblemHandled(runId, "stuck", ADMIN);
    expect((await listSessionProblems())[0]!.handledAt).toEqual(first!.handledAt);
  });

  it("doesn't mark a run that moved on since the page loaded", async () => {
    const { runId } = await transcribing();
    await markSessionProblemHandled(runId, "stuck", ADMIN);
    await lastMoved(runId, 3);
    expect(await listed()).toEqual([["stuck", runId, false]]);
  });

  it("lists a session stuck while closing whose recording had stalled", async () => {
    const { sessionId, runId } = await startRecording();
    await db
      .update(sessions)
      .set({ startedAt: hoursAgo(14) })
      .where(eq(sessions.id, sessionId));
    await markSessionProblemHandled(runId, "stuck", ADMIN);
    expect(await listed()).toEqual([["stuck", runId, true]]);

    // The bot came back and stopped the recording, then was lost again.
    await beginClosingSession(sessionId, runId);
    expect(await listed()).toEqual([["stuck", runId, false]]);
  });

  it("lists speaker detection that lost the job a restarted worker gave it", async () => {
    const runId = await detecting();
    await loseDetectionJobs();
    await lastMoved(runId, 8);
    await markSessionProblemHandled(runId, "stuck", ADMIN);
    expect(await listed()).toEqual([["stuck", runId, true]]);

    await markedAt(runId, 6);
    await reconcilePendingJobs();
    expect(await listed()).toEqual([]);
    await loseDetectionJobs();
    await passHours(runId, 3);
    expect(await listed()).toEqual([["stuck", runId, false]]);
  });

  it("lists the gaps of a session again when transcribing them again failed", async () => {
    const { sessionId, runId } = await markedGaps();
    const retry = await startFailedTranscriptionRetry(sessionId);
    await giveUp(sessionId, retry);
    await failProcessingRun(retry, "the provider refused");
    expect(await listed()).toEqual([["partial", runId, false]]);

    // Marked after the failed retry, it stays handled.
    await markSessionProblemHandled(runId, "partial", ADMIN);
    expect(await listed()).toEqual([["partial", runId, true]]);
  });

  it("lists gaps again when clips turn up that the bot hadn't told of", async () => {
    const { sessionId, runId } = await markedGaps();
    await registerLateSegments(sessionId, runId, [clipRef("late-1"), clipRef("late-2")]);
    expect(await listed()).toEqual([["partial", runId, false]]);

    // Known to be missing is one thing, saved after all another.
    await markSessionProblemHandled(runId, "partial", ADMIN);
    expect(await listed()).toEqual([["partial", runId, true]]);
    await markSegmentReady(sessionId, runId, "late-1");
    expect(await listed()).toEqual([["partial", runId, false]]);
  });

  it("lists gaps again when the audio of a lost clip turns up", async () => {
    const { sessionId, runId } = await markedGaps();
    // The recorder tries it every few minutes, which is no news.
    await markSegmentAudioFailed(sessionId, runId, "clip-3", "no file");
    expect(await listed()).toEqual([["partial", runId, true]]);
    await markSegmentReady(sessionId, runId, "clip-3");
    expect(await listed()).toEqual([["partial", runId, false]]);
  });

  it("lists gaps again when a track still couldn't be cut", async () => {
    const sessionId = "upload-1";
    const runId = await createTrackUploadSession({
      id: sessionId,
      campaignId: await createCampaign(),
      startedAt: new Date(),
      tracks: ["track-01", "track-02"].map((segmentId) => ({
        segmentId,
        audioObjectKey: `audio/${segmentId}.flac`,
        userId: segmentId,
        username: segmentId,
      })),
    });
    const { audioObjectKey, timestamp } = clipRef("track-01-00001");
    await completeTrackSplit({ sessionId, runId, segmentId: "track-01" }, [
      { segmentId: "track-01-00001", audioObjectKey, timestamp, endedAt: timestamp },
    ]);
    await transcribeClip(sessionId, "track-01-00001");
    const gone = (byRun: string) =>
      failTrackSplit({ sessionId, runId: byRun, segmentId: "track-02" }, TRACK_RECORDING_GONE);
    await gone(runId);
    await storeAggregatedTranscript(runId, artifactWrite("transcript"));
    await db.update(processingRuns).set({ status: "done" }).where(eq(processingRuns.id, runId));
    await db
      .update(sessions)
      .set({ status: "done", activeRunId: null })
      .where(eq(sessions.id, sessionId));
    await markSessionProblemHandled(runId, "partial", ADMIN);
    expect(await listed()).toEqual([["partial", runId, true]]);

    await gone(await startFailedTranscriptionRetry(sessionId));
    expect(await listed()).toEqual([["partial", runId, false]]);
  });

  it("lists gaps again when the retry failed while its clips still waited", async () => {
    const { sessionId, runId } = await markedGaps();
    const retry = await startFailedTranscriptionRetry(sessionId);
    expect(await listed()).toEqual([["partial", runId, true]]);
    // As when storage stays away for too long.
    await failProcessingRun(retry, "storage gave up");
    expect(await listed()).toEqual([["partial", runId, false]]);
    await markSessionProblemHandled(runId, "partial", ADMIN);
    expect(await listed()).toEqual([["partial", runId, true]]);
  });

  it("lists gaps again when a retry got their words but couldn't publish them", async () => {
    const { sessionId, runId } = await markedGaps();
    const retry = await startFailedTranscriptionRetry(sessionId);
    await transcribeClip(sessionId, "clip-2");
    await failProcessingRun(retry, "the model said no");
    expect(await listed()).toEqual([["partial", runId, false]]);
  });

  it("leaves gaps handled when a run failed that didn't try them again", async () => {
    const { sessionId, runId } = await markedGaps();
    const rewrite = randomUUID();
    await db
      .insert(processingRuns)
      .values({ id: rewrite, sessionId, kind: "retranscription", status: "transcribing" });
    await db.transaction((tx) => takeOverClips(tx, sessionId, rewrite));
    await failProcessingRun(rewrite, "the model said no");
    expect(await listed()).toEqual([["partial", runId, true]]);
  });

  it.each(["summarizing", "transcribing"])(
    "lists a held run (%s) that lost the job a restarted worker gave it",
    async (status) => {
      const { sessionId, runId } = await transcribing();
      if (status === "summarizing") {
        await transcribeClip(sessionId, "clip-1");
        await storeAggregatedTranscript(runId, artifactWrite("transcript"));
      }
      await db
        .update(processingRuns)
        .set({ waitingFor: "recaps_unreachable", waitingSince: new Date() })
        .where(eq(processingRuns.id, runId));
      await loseRunJobs();
      await lastMoved(runId, 8);
      await markSessionProblemHandled(runId, "stuck", ADMIN);
      await markedAt(runId, 6);
      expect(await listed()).toEqual([["stuck", runId, true]]);

      await reconcilePendingJobs();
      expect(await listed()).toEqual([]);
      // Restarted again, with the job still there: that changes nothing.
      const { updatedAt } = await run(runId);
      await reconcilePendingJobs();
      expect((await run(runId)).updatedAt).toEqual(updatedAt);

      await loseRunJobs();
      await passHours(runId, 3);
      expect(await listed()).toEqual([["stuck", runId, false]]);
    },
  );

  it("leaves a run handled that isn't held, however often the worker restarts", async () => {
    const { sessionId, runId } = await transcribing();
    await transcribeClip(sessionId, "clip-1");
    await storeAggregatedTranscript(runId, artifactWrite("transcript"));
    await loseRunJobs();
    await lastMoved(runId, 8);
    await markSessionProblemHandled(runId, "stuck", ADMIN);
    await reconcilePendingJobs();
    await loseRunJobs();
    await reconcilePendingJobs();
    expect(await listed()).toEqual([["stuck", runId, true]]);
  });

  it("doesn't mark a quiet run that has a job", async () => {
    const detection = await detecting();
    await lastMoved(detection, 8);
    const { sessionId, runId } = await transcribing();
    await transcribeClip(sessionId, "clip-1");
    await storeAggregatedTranscript(runId, artifactWrite("transcript"));
    await db
      .update(processingRuns)
      .set({ waitingFor: "recaps_unreachable", waitingSince: new Date() })
      .where(eq(processingRuns.id, runId));
    await lastMoved(runId, 8);
    expect(await listed()).toEqual([]);

    for (const id of [detection, runId]) await markSessionProblemHandled(id, "stuck", ADMIN);
    await loseDetectionJobs();
    await loseRunJobs();
    expect(await listed()).toHaveLength(2);
    expect((await listed()).map(([, , handled]) => handled)).toEqual([false, false]);
  });

  it("doesn't touch speaker detection that still has a job when the worker restarts", async () => {
    const [working, lost] = [await detecting("room-1"), await detecting("room-2")];
    await db.execute(sql`delete from pgboss.job
      where name = ${JOB_QUEUES.detectSpeakers} and data->>'runId' = ${lost}`);
    for (const id of [working, lost]) await lastMoved(id, 8);
    const before = await run(working);
    await reconcilePendingJobs();
    expect((await run(working)).updatedAt).toEqual(before.updatedAt);
    expect((await run(lost)).updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
  });

  it("doesn't touch one that gets no job, since it waits for billing", async () => {
    const runId = await detecting();
    await loseDetectionJobs();
    await db
      .update(processingRuns)
      .set({ billingWaitingSince: new Date() })
      .where(eq(processingRuns.id, runId));
    await lastMoved(runId, 8);
    const before = await run(runId);
    await reconcilePendingJobs();
    expect((await run(runId)).updatedAt).toEqual(before.updatedAt);
  });

  it("takes only the stall's mark of the session that closes away", async () => {
    const [closing, other] = [await startRecording(), await startRecording()];
    await db.insert(handledSessionProblems).values([
      { runId: closing.runId, kind: "stuck" },
      { runId: closing.runId, kind: "partial" },
      { runId: other.runId, kind: "stuck" },
    ]);
    // Not the session's own run: nothing closes, so nothing goes.
    await beginClosingSession(closing.sessionId, other.runId);
    expect(await db.select().from(handledSessionProblems)).toHaveLength(3);

    await beginClosingSession(closing.sessionId, closing.runId);
    const left = await db.select().from(handledSessionProblems);
    expect(left.map(({ runId, kind }) => [runId, kind]).toSorted()).toEqual(
      [
        [closing.runId, "partial"],
        [other.runId, "stuck"],
      ].toSorted(),
    );
  });
});
