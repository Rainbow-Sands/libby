import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import {
  completeProcessingRun,
  failProcessingRun,
  storeAggregatedTranscript,
} from "./processing-runs.ts";
import { waitingSegmentJobId } from "./processing-state.ts";
import {
  beginClosingSession,
  finishClosingSession,
  markSegmentAudioFailed,
  registerRecordingSegment,
} from "./recording.ts";
import { clearProcessingRunWait, interruptProcessingRunWait } from "./run-waiting.ts";
import { sessionSegments } from "./schema.ts";
import {
  artifactWrite,
  clipRef,
  jobs,
  recordClip,
  run,
  runsOf,
  segment,
  session,
  silenceClips,
  startRecording,
  steppedClock,
  transcribeClip,
  transcriptOf,
  type RecordingFixture,
} from "./testing/fixtures.ts";
import {
  canFinishWithGaps,
  claimAggregationIfReady,
  claimSegmentForTranscription,
  completeSegmentTranscription,
  countFailedTranscriptions,
  failSegmentTranscription,
  getAudioSegmentRefs,
  getTranscriptGaps,
  getTranscriptSegments,
  startFailedTranscriptionRetry,
  startTranscriptRegeneration,
  waitSegmentTranscription,
} from "./transcription.ts";

async function closeSession(recording: RecordingFixture) {
  await beginClosingSession(recording.sessionId, recording.runId);
  await finishClosingSession(recording.sessionId, recording.runId);
}

async function claim(sessionId: string, segmentId: string) {
  const clip = await segment(sessionId, segmentId);
  const jobId = clip!.transcriptionJobId!;
  const runId = clip!.transcriptionRunId!;
  const claimed = await claimSegmentForTranscription(jobId, runId, sessionId, segmentId);
  return { jobId, runId, claimed };
}

async function failClip(sessionId: string, segmentId: string, message = "whisper gave up") {
  const { jobId, runId } = await claim(sessionId, segmentId);
  await failSegmentTranscription(jobId, runId, sessionId, segmentId, message);
}

// A closed session whose run failed with one clip transcribed and one that
// Whisper gave up on, as a run from before failed clips became gaps would be
// left. Its failure is set directly, since today's barrier would go on.
async function failedSession() {
  const recording = await startRecording();
  await recordClip(recording, "done", 0);
  await recordClip(recording, "whisper-failed", 1);
  await transcribeClip(recording.sessionId, "done");
  await beginClosingSession(recording.sessionId, recording.runId);
  await failProcessingRun(recording.runId, "Transcription failed");
  return recording;
}

describe("transcribing a clip", () => {
  it("claims it once per job, and not for a stale job", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");

    const { jobId, claimed } = await claim(recording.sessionId, "clip-1");
    expect(claimed).toMatchObject({
      campaignId: recording.campaignId,
      segmentId: "clip-1",
      runWaiting: false,
    });
    expect((await segment(recording.sessionId, "clip-1"))!.transcriptionStatus).toBe("processing");
    // A redelivered job may claim the clip it holds again.
    expect(
      await claimSegmentForTranscription(jobId, recording.runId, recording.sessionId, "clip-1"),
    ).not.toBeNull();
    expect(
      await claimSegmentForTranscription(
        randomUUID(),
        recording.runId,
        recording.sessionId,
        "clip-1",
      ),
    ).toBeNull();
  });

  it("keeps a completed clip from a redelivered or stale job", async () => {
    const recording = await startRecording();
    const ref = await recordClip(recording, "clip-1");
    await transcribeClip(recording.sessionId, "clip-1");
    const done = await segment(recording.sessionId, "clip-1");

    await failSegmentTranscription(
      done!.transcriptionJobId!,
      recording.runId,
      recording.sessionId,
      "clip-1",
      "late failure",
    );
    await completeSegmentTranscription(
      randomUUID(),
      recording.runId,
      recording.sessionId,
      "clip-1",
      transcriptOf(ref, "overwritten"),
    );

    expect(await segment(recording.sessionId, "clip-1")).toMatchObject({
      transcriptionStatus: "completed",
      transcript: expect.objectContaining({ text: "said in clip-1" }),
    });
    expect(await getTranscriptSegments(recording.runId)).toHaveLength(1);
  });

  it("does not claim a clip of a run that has failed", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    await failProcessingRun(recording.runId, "stopped");

    expect((await claim(recording.sessionId, "clip-1")).claimed).toBeNull();
  });
});

describe("the transcription barrier", () => {
  it("advances the run and queues its next step when the last clip completes after close", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1", 0);
    await recordClip(recording, "clip-2", 1);
    await transcribeClip(recording.sessionId, "clip-1");
    await closeSession(recording);
    expect((await run(recording.runId)).status).toBe("transcribing");

    await transcribeClip(recording.sessionId, "clip-2");

    expect((await run(recording.runId)).status).toBe("aggregating");
    expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toEqual([
      expect.objectContaining({ id: recording.runId }),
    ]);
    expect((await getTranscriptSegments(recording.runId)).map((s) => s.segmentId)).toEqual([
      "clip-1",
      "clip-2",
    ]);
  });

  it("does not advance while the session is still recording", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    await transcribeClip(recording.sessionId, "clip-1");

    expect((await run(recording.runId)).status).toBe("recording");
    expect(await claimAggregationIfReady(recording.runId)).toBe(false);
  });

  it("treats a clip Whisper gave up on as a gap", async () => {
    const recording = await startRecording();
    await recordClip(recording, "kept", 0);
    await recordClip(recording, "garbled", 1);
    await transcribeClip(recording.sessionId, "kept");
    await closeSession(recording);

    await failClip(recording.sessionId, "garbled");

    expect((await run(recording.runId)).status).toBe("aggregating");
    expect(await getTranscriptGaps(recording.sessionId, recording.runId)).toEqual([
      expect.objectContaining({ segmentId: "garbled", reason: "transcription_failed" }),
    ]);
  });

  it("fails the run when no clip could be transcribed", async () => {
    const recording = await startRecording();
    await recordClip(recording, "garbled");
    await closeSession(recording);

    await failClip(recording.sessionId, "garbled");

    expect(await run(recording.runId)).toMatchObject({
      status: "failed",
      error: "No clip could be transcribed",
    });
    expect(await session(recording.sessionId)).toMatchObject({
      status: "failed",
      activeRunId: null,
    });
    expect(await countFailedTranscriptions(recording.sessionId)).toBe(1);
  });

  it("advances exactly once when the last two clips complete at the same time", async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const recording = await startRecording();
      await recordClip(recording, "clip-1", 0);
      await recordClip(recording, "clip-2", 1);
      await closeSession(recording);
      const first = await claim(recording.sessionId, "clip-1");
      const second = await claim(recording.sessionId, "clip-2");

      await Promise.all([
        completeSegmentTranscription(
          first.jobId,
          recording.runId,
          recording.sessionId,
          "clip-1",
          transcriptOf(clipRef("clip-1", 0)),
        ),
        completeSegmentTranscription(
          second.jobId,
          recording.runId,
          recording.sessionId,
          "clip-2",
          transcriptOf(clipRef("clip-2", 1)),
        ),
      ]);

      expect((await run(recording.runId)).status).toBe("aggregating");
    }
    expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toHaveLength(10);
  });

  it("advances once when a clip completes as another fails", async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const recording = await startRecording();
      await recordClip(recording, "clip-1", 0);
      await recordClip(recording, "clip-2", 1);
      await closeSession(recording);
      const first = await claim(recording.sessionId, "clip-1");
      const second = await claim(recording.sessionId, "clip-2");

      await Promise.all([
        completeSegmentTranscription(
          first.jobId,
          recording.runId,
          recording.sessionId,
          "clip-1",
          transcriptOf(clipRef("clip-1", 0)),
        ),
        failSegmentTranscription(
          second.jobId,
          recording.runId,
          recording.sessionId,
          "clip-2",
          "whisper gave up",
        ),
      ]);

      expect((await run(recording.runId)).status).toBe("aggregating");
    }
  });
});

describe("waiting for the AI settings", () => {
  it("puts the clip back under a delayed job and reports only the first wait", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1", 0);
    await recordClip(recording, "clip-2", 1);
    const first = await claim(recording.sessionId, "clip-1");
    const second = await claim(recording.sessionId, "clip-2");
    const before = Date.now();
    const step = steppedClock();
    const wait = (claimed: { jobId: string }, segmentId: string) =>
      waitSegmentTranscription(
        claimed.jobId,
        recording.runId,
        recording.sessionId,
        segmentId,
        "transcription_no_model",
        "No transcription model is set",
        300,
      );

    const results = [await wait(first, "clip-1")];
    step();
    results.push(await wait(second, "clip-2"));

    expect(results).toEqual(["began", "continued"]);
    expect(await run(recording.runId)).toMatchObject({
      status: "recording",
      waitingFor: "transcription_no_model",
      error: "No transcription model is set",
    });
    expect(await segment(recording.sessionId, "clip-1")).toMatchObject({
      transcriptionStatus: "pending",
      transcriptionJobId: waitingSegmentJobId(first.jobId),
    });
    const waiting = (await jobs(JOB_QUEUES.transcribeSegment)).find(
      (job) => job.id === waitingSegmentJobId(first.jobId),
    );
    expect(waiting?.data).toMatchObject({ jobId: waiting?.id, segmentId: "clip-1" });
    expect(waiting!.startAfter.getTime()).toBeGreaterThanOrEqual(before + 299_000);
  });

  // Two clips held for a busy provider. One wakes and meets a 500: the run
  // stays held while the other clip is still held, and stops saying so once
  // the other one also fails in an ordinary way. The hold's time stays.
  it("ends a run's wait on a clip's ordinary failure only once no other clip is held", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1", 0);
    await recordClip(recording, "clip-2", 1);
    const hold = async (segmentId: string) => {
      const { jobId } = await claim(recording.sessionId, segmentId);
      await waitSegmentTranscription(
        jobId,
        recording.runId,
        recording.sessionId,
        segmentId,
        "transcription_busy",
        "429 Too Many Requests",
        30,
      );
    };
    await hold("clip-1");
    await hold("clip-2");
    const { waitingSince } = await run(recording.runId);

    // clip-1's delayed job wakes it, and its request gets a 500.
    const woke = await claim(recording.sessionId, "clip-1");
    expect(woke.claimed).toMatchObject({ runWaiting: true });
    await interruptProcessingRunWait(recording.runId, "500 Internal Server Error", "clip-1");
    expect(await run(recording.runId)).toMatchObject({
      waitingFor: "transcription_busy",
      error: "429 Too Many Requests",
    });

    await claim(recording.sessionId, "clip-2");
    await interruptProcessingRunWait(recording.runId, "500 Internal Server Error", "clip-2");
    expect(await run(recording.runId)).toMatchObject({
      waitingFor: null,
      waitingSince,
      error: "500 Internal Server Error",
    });

    // The run still counts as having been held, so the clip that transcribes
    // next clears the hold's time too.
    const retried = await claimSegmentForTranscription(
      woke.jobId,
      recording.runId,
      recording.sessionId,
      "clip-1",
    );
    expect(retried).toMatchObject({ runWaiting: true, runWaitingSince: waitingSince });
    await clearProcessingRunWait(recording.runId);
    expect(await run(recording.runId)).toMatchObject({ waitingFor: null, waitingSince: null });
  });

  it("does nothing for a redelivered job, and the clip's new job claims it", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    const { jobId } = await claim(recording.sessionId, "clip-1");
    const wait = () =>
      waitSegmentTranscription(
        jobId,
        recording.runId,
        recording.sessionId,
        "clip-1",
        "transcription_unsupported",
        "That model cannot transcribe audio",
        60,
      );
    await wait();

    expect(await wait()).toBeNull();
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toHaveLength(2);
    expect(
      await claimSegmentForTranscription(jobId, recording.runId, recording.sessionId, "clip-1"),
    ).toBeNull();
    const retried = await claimSegmentForTranscription(
      waitingSegmentJobId(jobId),
      recording.runId,
      recording.sessionId,
      "clip-1",
    );
    expect(retried).toMatchObject({ runWaiting: true });

    await clearProcessingRunWait(recording.runId);
    expect(await run(recording.runId)).toMatchObject({ waitingFor: null, waitingSince: null });
  });

  it("holds the barrier until a waiting clip is transcribed", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    const { jobId } = await claim(recording.sessionId, "clip-1");
    await waitSegmentTranscription(
      jobId,
      recording.runId,
      recording.sessionId,
      "clip-1",
      "transcription_no_model",
      "No transcription model is set",
      60,
    );
    await closeSession(recording);
    expect((await run(recording.runId)).status).toBe("transcribing");

    await transcribeClip(recording.sessionId, "clip-1");

    expect((await run(recording.runId)).status).toBe("aggregating");
  });

  it("leaves a failed run failed", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    const { jobId } = await claim(recording.sessionId, "clip-1");
    await failProcessingRun(recording.runId, "stopped");

    expect(
      await waitSegmentTranscription(
        jobId,
        recording.runId,
        recording.sessionId,
        "clip-1",
        "transcription_no_model",
        "No transcription model is set",
        60,
      ),
    ).toBeNull();
    expect(await run(recording.runId)).toMatchObject({ status: "failed", waitingFor: null });
  });
});

describe("waiting out a transcription outage", () => {
  it("holds the clip and tells the next claim when the run's wait began", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1", 0);
    const first = await claim(recording.sessionId, "clip-1");
    expect(first.claimed).toMatchObject({ runWaiting: false, runWaitingSince: null });

    expect(
      await waitSegmentTranscription(
        first.jobId,
        recording.runId,
        recording.sessionId,
        "clip-1",
        "transcription_unreachable",
        "Couldn't reach the transcription server: connect ECONNREFUSED",
        30,
      ),
    ).toBe("began");

    const again = await claim(recording.sessionId, "clip-1");
    expect(again.jobId).toBe(waitingSegmentJobId(first.jobId));
    expect(again.claimed?.runWaiting).toBe(true);
    expect(again.claimed?.runWaitingSince).toBeInstanceOf(Date);
    expect(again.claimed?.runWaitingSince).toEqual((await run(recording.runId)).waitingSince);
    expect(await run(recording.runId)).toMatchObject({ waitingFor: "transcription_unreachable" });
  });
});

describe("retrying failed clips", () => {
  it("re-transcribes only failed clips, keeps completed ones and leaves lost audio as gaps", async () => {
    const recording = await failedSession();
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("lost", 2)).catch(
      () => {},
    );
    expect(await countFailedTranscriptions(recording.sessionId)).toBe(1);

    const retryRunId = await startFailedTranscriptionRetry(recording.sessionId);

    expect(await session(recording.sessionId)).toMatchObject({
      status: "transcribing",
      activeRunId: retryRunId,
    });
    expect(await run(retryRunId)).toMatchObject({
      kind: "retranscription",
      status: "transcribing",
    });
    expect(await segment(recording.sessionId, "done")).toMatchObject({
      transcriptionRunId: retryRunId,
      transcriptionStatus: "completed",
    });
    const retried = await segment(recording.sessionId, "whisper-failed");
    expect(retried).toMatchObject({
      transcriptionRunId: retryRunId,
      transcriptionStatus: "pending",
    });
    expect(
      (await jobs(JOB_QUEUES.transcribeSegment)).filter((job) => job.data.runId === retryRunId),
    ).toEqual([expect.objectContaining({ id: retried!.transcriptionJobId })]);

    await transcribeClip(recording.sessionId, "whisper-failed");

    expect((await run(retryRunId)).status).toBe("aggregating");
    expect(await getTranscriptSegments(retryRunId)).toHaveLength(2);
  });

  it("refuses, and leaves no run behind, when nothing failed", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    await transcribeClip(recording.sessionId, "clip-1");
    await closeSession(recording);
    await silenceClips(recording.sessionId);
    await storeAggregatedTranscript(recording.runId, artifactWrite("transcript"));
    await completeProcessingRun(recording.runId);

    await expect(startFailedTranscriptionRetry(recording.sessionId)).rejects.toThrow(
      "no failed transcriptions",
    );
    expect(await runsOf(recording.sessionId)).toHaveLength(1);
    expect(await session(recording.sessionId)).toMatchObject({ status: "done", activeRunId: null });
  });

  it("refuses while the session is being processed", async () => {
    const recording = await startRecording();
    await expect(startFailedTranscriptionRetry(recording.sessionId)).rejects.toThrow(
      "already being processed",
    );
  });

  it("finishes a session that failed only for lost audio, with the lost clips as gaps", async () => {
    // Before lost audio became a gap, such a session failed at close.
    const recording = await startRecording();
    await recordClip(recording, "kept", 0);
    await transcribeClip(recording.sessionId, "kept");
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("lost", 1));
    await beginClosingSession(recording.sessionId, recording.runId);
    await failProcessingRun(recording.runId, "Audio upload failed");
    await markSegmentAudioFailed(recording.sessionId, recording.runId, "lost", "S3 down");
    expect(await canFinishWithGaps(recording.sessionId)).toBe(true);
    expect(await countFailedTranscriptions(recording.sessionId)).toBe(0);

    const retryRunId = await startFailedTranscriptionRetry(recording.sessionId);

    expect((await run(retryRunId)).status).toBe("aggregating");
    expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: retryRunId })]),
    );
    expect(await getTranscriptGaps(recording.sessionId, retryRunId)).toEqual([
      expect.objectContaining({ segmentId: "lost", reason: "audio_missing" }),
    ]);
    expect(await canFinishWithGaps(recording.sessionId)).toBe(false);
  });

  it("starts one retry when two are asked for at once", async () => {
    const recording = await failedSession();

    const results = await Promise.allSettled([
      startFailedTranscriptionRetry(recording.sessionId),
      startFailedTranscriptionRetry(recording.sessionId),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")?.reason).toMatchObject({
      message: expect.stringContaining("already being processed"),
    });
    expect(await runsOf(recording.sessionId)).toHaveLength(2);
  });
});

describe("re-transcribing a session", () => {
  it("queues every clip under a new run", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1", 0);
    await recordClip(recording, "clip-2", 1);
    await transcribeClip(recording.sessionId, "clip-1");
    await transcribeClip(recording.sessionId, "clip-2");
    await closeSession(recording);
    const { transcript } = (await segment(recording.sessionId, "clip-1"))!;
    expect(transcript).not.toBeNull();
    // Without lines the run may end with no recap; then the lines are put back.
    await silenceClips(recording.sessionId);
    await storeAggregatedTranscript(recording.runId, artifactWrite("transcript"));
    await completeProcessingRun(recording.runId);
    await db
      .update(sessionSegments)
      .set({ transcript })
      .where(eq(sessionSegments.sessionId, recording.sessionId));

    const runId = await startTranscriptRegeneration(
      recording.sessionId,
      await getAudioSegmentRefs(recording.sessionId),
    );

    // The session finished, so it stays done while the run re-transcribes it.
    expect(await session(recording.sessionId)).toMatchObject({
      status: "done",
      activeRunId: runId,
    });
    expect(await segment(recording.sessionId, "clip-1")).toMatchObject({
      transcriptionRunId: runId,
      transcriptionStatus: "pending",
      transcript: null,
      username: "Libby",
    });
    expect(
      (await jobs(JOB_QUEUES.transcribeSegment)).filter((job) => job.data.runId === runId),
    ).toHaveLength(2);
  });

  it("refuses while the session is being processed", async () => {
    const recording = await startRecording();
    await expect(
      startTranscriptRegeneration(recording.sessionId, [clipRef("clip-1")]),
    ).rejects.toThrow("already being processed");
  });
});
