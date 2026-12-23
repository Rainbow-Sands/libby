import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import {
  beginClosingSession,
  finishClosingSession,
  markSegmentAudioFailed,
  markSegmentReady,
  registerRecordingSegment,
} from "./recording.ts";
import {
  clipRef,
  jobs,
  recordClip,
  run,
  runsOf,
  segment,
  session,
  startRecording,
  transcribeClip,
  type RecordingFixture,
} from "./testing/fixtures.ts";
import { failProcessingRun } from "./processing-runs.ts";
import {
  failSegmentTranscription,
  getSessionsMissingOnlyLateClips,
  startFailedTranscriptionRetry,
  startLateClipTranscription,
} from "./transcription.ts";

async function missClip(recording: RecordingFixture, segmentId: string, minute = 0) {
  await registerRecordingSegment(recording.sessionId, recording.runId, clipRef(segmentId, minute));
  await markSegmentAudioFailed(recording.sessionId, recording.runId, segmentId, "S3 down");
}

async function close({ sessionId, runId }: RecordingFixture) {
  await beginClosingSession(sessionId, runId);
  await finishClosingSession(sessionId, runId);
}

// A session none of whose clips reached storage before it closed.
async function failedForStorage(...clips: string[]): Promise<RecordingFixture> {
  const recording = await startRecording();
  for (const [minute, clip] of clips.entries()) await missClip(recording, clip, minute);
  await close(recording);
  expect((await session(recording.sessionId)).status).toBe("failed");
  return recording;
}

const listed = async () => (await getSessionsMissingOnlyLateClips()).map(({ id }) => id);

describe("startLateClipTranscription", () => {
  it("transcribes a session that failed only because its clips were missing", async () => {
    const recording = await failedForStorage("late", "lost");
    expect(await listed()).toEqual([]);
    await markSegmentReady(recording.sessionId, recording.runId, "late");
    expect(await listed()).toEqual([recording.sessionId]);

    const runId = await startLateClipTranscription(recording.sessionId);

    expect(runId).not.toBeNull();
    expect((await session(recording.sessionId)).activeRunId).toBe(runId);
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toHaveLength(1);
    await transcribeClip(recording.sessionId, "late");
    expect((await run(runId!)).status).toBe("aggregating");
  });

  it("starts once, and not again after that run fails", async () => {
    const recording = await failedForStorage("late");
    await markSegmentReady(recording.sessionId, recording.runId, "late");
    const runId = await startLateClipTranscription(recording.sessionId);
    expect(await startLateClipTranscription(recording.sessionId)).toBeNull();

    const late = await segment(recording.sessionId, "late");
    await failSegmentTranscription(
      late!.transcriptionJobId!,
      runId!,
      recording.sessionId,
      "late",
      "Whisper gave up",
    );
    expect((await session(recording.sessionId)).status).toBe("failed");

    expect(await listed()).toEqual([]);
    expect(await startLateClipTranscription(recording.sessionId)).toBeNull();
    expect(await runsOf(recording.sessionId)).toHaveLength(2);
  });

  it("starts one run when an admin presses the button at the same moment", async () => {
    const recording = await failedForStorage("late");
    await markSegmentReady(recording.sessionId, recording.runId, "late");

    const results = await Promise.allSettled([
      startLateClipTranscription(recording.sessionId),
      startFailedTranscriptionRetry(recording.sessionId),
      startLateClipTranscription(recording.sessionId),
    ]);

    const started = results.filter((r) => r.status === "fulfilled" && r.value !== null);
    expect(started).toHaveLength(1);
    expect(await runsOf(recording.sessionId)).toHaveLength(2);
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toHaveLength(1);
  });

  it("leaves a session to the admin when a clip's transcription failed", async () => {
    const recording = await startRecording();
    await recordClip(recording, "garbled");
    await missClip(recording, "late", 1);
    const garbled = await segment(recording.sessionId, "garbled");
    await failSegmentTranscription(
      garbled!.transcriptionJobId!,
      recording.runId,
      recording.sessionId,
      "garbled",
      "No transcription model",
    );
    await close(recording);
    await markSegmentReady(recording.sessionId, recording.runId, "late");

    expect(await startLateClipTranscription(recording.sessionId)).toBeNull();
  });

  it("leaves a session to the admin when it failed later than its clips", async () => {
    const recording = await startRecording();
    await recordClip(recording, "kept");
    await missClip(recording, "late", 1);
    await transcribeClip(recording.sessionId, "kept");
    await close(recording);
    await failProcessingRun(recording.runId, "The recap model is missing");
    await markSegmentReady(recording.sessionId, recording.runId, "late");
    expect((await session(recording.sessionId)).status).toBe("failed");

    expect(await startLateClipTranscription(recording.sessionId)).toBeNull();
  });

  it("leaves a session with a recap alone", async () => {
    const recording = await failedForStorage("late");
    await markSegmentReady(recording.sessionId, recording.runId, "late");
    await db.execute(sql`update sessions set status = 'done' where id = ${recording.sessionId}`);

    expect(await startLateClipTranscription(recording.sessionId)).toBeNull();
  });

  it("doesn't start long after the clips were saved", async () => {
    const recording = await failedForStorage("late");
    await markSegmentReady(recording.sessionId, recording.runId, "late");
    await db.execute(sql`update session_segments set transcribed_at = now() - interval '8 days'
      where session_id = ${recording.sessionId}`);

    expect(await listed()).toEqual([]);
  });
});
