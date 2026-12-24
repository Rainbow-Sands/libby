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
import { beginClosingSession, finishClosingSession } from "./recording.ts";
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
  createCampaign,
  recordClip,
  segment,
  startRecording,
  transcribeClip,
  type RecordingFixture,
} from "./testing/fixtures.ts";
import { failSegmentTranscription, startFailedTranscriptionRetry } from "./transcription.ts";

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
    const runId = await createRoomRecordingSession({
      id: "room-1",
      campaignId: await createCampaign(),
      recordingObjectKey: "room.ogg",
      startedAt: new Date(),
      expectedSpeakers: null,
    });
    await loseDetectionJobs();
    await lastMoved(runId, 8);
    await markSessionProblemHandled(runId, "stuck", ADMIN);
    expect(await listed()).toEqual([["stuck", runId, true]]);

    await markedAt(runId, 6);
    await reconcilePendingJobs();
    expect(await listed()).toEqual([]);
    await loseDetectionJobs();
    // Three hours later.
    await db.execute(sql`
      update processing_runs set updated_at = updated_at - interval '3 hours' where id = ${runId}`);
    expect(await listed()).toEqual([["stuck", runId, false]]);
  });

  it("lists the gaps of a session again when transcribing them again failed", async () => {
    const recording = await startRecording();
    const { sessionId, runId } = recording;
    await recordClip(recording, "clip-1");
    await transcribeClip(sessionId, "clip-1");
    await recordClip(recording, "clip-2");
    const giveUp = async (byRun: string) => {
      const { transcriptionJobId } = await segment(sessionId, "clip-2");
      await failSegmentTranscription(transcriptionJobId!, byRun, sessionId, "clip-2", "bad clip");
    };
    await giveUp(runId);
    // Its audio is lost, which no retry changes.
    await recordClip(recording, "clip-3");
    await db
      .update(sessionSegments)
      .set({ audioStatus: "failed", transcriptionStatus: "failed" })
      .where(eq(sessionSegments.segmentId, "clip-3"));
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
    await markSessionProblemHandled(runId, "partial", ADMIN);
    expect(await listed()).toEqual([["partial", runId, true]]);

    const retry = await startFailedTranscriptionRetry(sessionId);
    await giveUp(retry);
    await failProcessingRun(retry, "the provider refused");
    expect(await listed()).toEqual([["partial", runId, false]]);

    // Marked after the failed retry, it stays handled.
    await markSessionProblemHandled(runId, "partial", ADMIN);
    expect(await listed()).toEqual([["partial", runId, true]]);
  });
});
