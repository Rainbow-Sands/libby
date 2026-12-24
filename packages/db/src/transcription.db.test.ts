import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { parkSegment } from "./billing-waits.ts";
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
  removeRecordedSegments,
} from "./recording.ts";
import { clearProcessingRunWait, interruptProcessingRunWait } from "./run-waiting.ts";
import { sessionArtifacts, processingRuns, sessions, sessionSegments } from "./schema.ts";
import { listSessionProblems } from "./session-problems.ts";
import {
  artifactWrite,
  clipRef,
  jobs,
  loseTexts,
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
  canContinueFromClips,
  canFinishWithGaps,
  claimAggregationIfReady,
  claimSegmentForTranscription,
  clipAudioNotFound,
  completeSegmentTranscription,
  countFailedTranscriptions,
  countKeptTexts,
  failRunWithoutSpeech,
  failSegmentTranscription,
  getAudioSegmentRefs,
  getPublishedLinesToKeep,
  hasUnpublishedText,
  keepPublishedLines,
  getTranscriptGaps,
  getTranscriptGapSummary,
  getTranscriptSegments,
  listTranscribedSegments,
  startFailedTranscriptionRetry,
  startTranscriptRebuild,
  startTranscriptRegeneration,
  takeOverClips,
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

async function keyOf(sessionId: string, segmentId: string) {
  return (await segment(sessionId, segmentId))!.audioObjectKey;
}

const notFound = (notFoundClips: number) => expect.objectContaining({ notFoundClips });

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
      // Until the new text is stored.
      transcript,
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

async function expectRemoved(sessionId: string, runId: string) {
  expect(await segment(sessionId, "stranger")).toMatchObject({
    audioStatus: "discarded",
    transcriptionStatus: null,
    transcriptionJobId: null,
    transcript: null,
  });
  const queued = (await jobs(JOB_QUEUES.transcribeSegment)).filter(
    (job) => job.data.runId === runId,
  );
  expect(queued.map((job) => job.data.segmentId)).toEqual(["kept"]);
}

describe("transcribing again while clips are removed", () => {
  async function finished() {
    const recording = await startRecording();
    const { sessionId, runId } = recording;
    for (const id of ["kept", "stranger"]) {
      await recordClip(recording, id);
      await transcribeClip(sessionId, id);
    }
    await closeSession(recording);
    await failProcessingRun(runId, "the recap failed");
    return { sessionId, refs: await getAudioSegmentRefs(sessionId) };
  }

  it("leaves out one removed since the list was read", async () => {
    const { sessionId, refs } = await finished();
    expect(refs).toHaveLength(2);
    await removeRecordedSegments(sessionId, [clipRef("stranger")], "a stranger");
    await expectRemoved(sessionId, await startTranscriptRegeneration(sessionId, refs));
  });

  it("leaves out one that is being removed as it starts", async () => {
    const { sessionId, refs } = await finished();
    let started: Promise<string>;
    await db.transaction(async (tx) => {
      await tx.execute(sql`update session_segments
        set audio_status = 'discarded', transcription_status = null,
          transcription_job_id = null, transcript = null
        where session_id = ${sessionId} and segment_id = 'stranger'`);
      started = startTranscriptRegeneration(sessionId, refs);
      await pause(200);
    });
    await expectRemoved(sessionId, await started!);
  });

  it("transcribes only the clips it was given", async () => {
    const { sessionId, refs } = await finished();
    const kept = refs.filter((ref) => ref.segmentId === "kept");
    const runId = await startTranscriptRegeneration(sessionId, kept);
    expect((await segment(sessionId, "kept"))!.transcriptionRunId).toBe(runId);
    expect((await segment(sessionId, "stranger"))!.transcriptionStatus).toBe("completed");
  });

  it("starts nothing when all of them were removed", async () => {
    const { sessionId, refs } = await finished();
    await removeRecordedSegments(sessionId, refs, "strangers");
    await expect(startTranscriptRegeneration(sessionId, refs)).rejects.toThrow(
      "has no recorded audio metadata",
    );
    expect(await session(sessionId)).toMatchObject({ status: "failed", activeRunId: null });
    expect(await runsOf(sessionId)).toHaveLength(1);
  });
});

const again = async (sessionId: string) =>
  startTranscriptRegeneration(sessionId, await getAudioSegmentRefs(sessionId));

// Clips whose audio is gone, or that fail for any other reason, while a
// session is transcribed again.
// As once its recap is written.
async function finish(sessionId: string, runId: string) {
  await db.update(processingRuns).set({ status: "done" }).where(eq(processingRuns.id, runId));
  await db
    .update(sessions)
    .set({ status: "done", activeRunId: null })
    .where(eq(sessions.id, sessionId));
}

const listed = async (sessionId: string) =>
  (await listSessionProblems()).filter((problem) => problem.sessionId === sessionId);

describe("the text a clip has while it is transcribed again", () => {
  const CLIPS = ["clip-1", "clip-2", "clip-3"];

  async function transcribed() {
    const recording = await startRecording();
    for (const [minute, id] of CLIPS.entries()) await recordClip(recording, id, minute);
    for (const id of CLIPS) await transcribeClip(recording.sessionId, id);
    await closeSession(recording);
    return recording;
  }

  // Every clip transcribed, and storage away when the transcript was stored.
  async function neverPublished() {
    const recording = await transcribed();
    expect((await run(recording.runId)).status).toBe("aggregating");
    await failProcessingRun(recording.runId, "connect ECONNREFUSED");
    expect((await session(recording.sessionId)).status).toBe("failed");
    return recording;
  }

  async function published() {
    const recording = await transcribed();
    await storeAggregatedTranscript(recording.runId, artifactWrite("transcript"));
    await finish(recording.sessionId, recording.runId);
    return recording;
  }

  const texts = async (sessionId: string) =>
    Promise.all(CLIPS.map(async (id) => (await segment(sessionId, id))?.transcript?.text));

  const OLD = CLIPS.map((id) => `said in ${id}`);

  async function complete(sessionId: string, segmentId: string, text: string | null) {
    const { jobId, runId, claimed } = await claim(sessionId, segmentId);
    await completeSegmentTranscription(
      jobId,
      runId,
      sessionId,
      segmentId,
      text === null ? null : transcriptOf(claimed!, text),
    );
  }

  it("finishes a failed session from it when all audio is gone", async () => {
    const { sessionId } = await neverPublished();
    const runId = await again(sessionId);
    for (const id of CLIPS) await failClip(sessionId, id, "NoSuchKey");

    expect((await run(runId)).status).toBe("aggregating");
    expect((await getTranscriptSegments(runId)).map(({ text }) => text)).toEqual(OLD);
    expect(await getTranscriptGaps(sessionId, runId)).toEqual([]);
    expect(await countKeptTexts(sessionId)).toEqual({ failed: 3, silent: 0 });
  });

  // It came back after the transcript was published, and the recap failed. Then
  // the transcription service was broken when all was transcribed again.
  it.each([null, "HTTP 500"])("still gets published once the audio is gone (%s)", async (error) => {
    const recording = await startRecording();
    const { sessionId, runId } = recording;
    for (const [minute, id] of CLIPS.entries()) await recordClip(recording, id, minute);
    await closeSession(recording);
    await failClip(sessionId, "clip-1", "NoSuchKey");
    await complete(sessionId, "clip-2", OLD[1]!);
    await complete(sessionId, "clip-3", OLD[2]!);
    await storeAggregatedTranscript(runId, artifactWrite("transcript"));
    await finish(sessionId, runId);
    const back = await startFailedTranscriptionRetry(sessionId);
    await complete(sessionId, "clip-1", OLD[0]!);
    await failProcessingRun(back, "The model said no");
    const broken = await again(sessionId);
    for (const id of CLIPS) {
      await (error ? failClip(sessionId, id, error) : complete(sessionId, id, null));
    }
    expect((await run(broken)).status).toBe("failed");

    // What Regenerate transcript goes by, and then does.
    expect(await hasUnpublishedText(sessionId)).toBe(true);
    expect(await countFailedTranscriptions(sessionId)).toBe(0);
    const missing = (await getAudioSegmentRefs(sessionId)).map((ref) => ref.audioObjectKey);
    expect((await startTranscriptRebuild(sessionId, missing)).kind).toBe("started");
    const rebuilt = (await session(sessionId)).activeRunId!;
    expect((await run(rebuilt)).status).toBe("aggregating");
    expect((await getTranscriptSegments(rebuilt)).map(({ text }) => text)).toEqual(OLD);
  });

  it("still gets published though another clip is still gone", async () => {
    const recording = await startRecording();
    const { sessionId, runId } = recording;
    for (const [minute, id] of CLIPS.entries()) await recordClip(recording, id, minute);
    await closeSession(recording);
    await failClip(sessionId, "clip-1", "NoSuchKey");
    await failClip(sessionId, "clip-2", "NoSuchKey");
    await complete(sessionId, "clip-3", OLD[2]!);
    await storeAggregatedTranscript(runId, artifactWrite("transcript"));
    await finish(sessionId, runId);
    const back = await startFailedTranscriptionRetry(sessionId);
    await complete(sessionId, "clip-1", OLD[0]!);
    await failClip(sessionId, "clip-2", "NoSuchKey");
    await failProcessingRun(back, "The model said no");
    const broken = await again(sessionId);
    await failClip(sessionId, "clip-1", "HTTP 500");
    await failClip(sessionId, "clip-2", "NoSuchKey");
    await failClip(sessionId, "clip-3", "HTTP 500");
    expect((await run(broken)).status).toBe("failed");

    expect(await hasUnpublishedText(sessionId)).toBe(true);
    const retry = await startFailedTranscriptionRetry(sessionId);
    await failClip(sessionId, "clip-2", "NoSuchKey");
    expect((await run(retry)).status).toBe("aggregating");
    const said = (await getTranscriptSegments(retry)).map(({ text }) => text);
    expect(said).toEqual([OLD[0], OLD[2]]);
  });

  // Rows like these are left from before clips kept their text.
  it("isn't lost from the transcript when only the published one still has it", async () => {
    const { sessionId } = await published();
    const clip = (id: string) =>
      and(eq(sessionSegments.sessionId, sessionId), eq(sessionSegments.segmentId, id));
    await db
      .update(sessionSegments)
      .set({ transcript: null, transcribedAt: null })
      .where(clip("clip-1"));
    await db
      .update(sessionSegments)
      .set({ transcript: null, transcriptionStatus: "failed", error: "413" })
      .where(clip("clip-2"));
    const retry = await startFailedTranscriptionRetry(sessionId);
    await complete(sessionId, "clip-2", "new");
    expect((await run(retry)).status).toBe("aggregating");
    expect((await getPublishedLinesToKeep(retry))?.segmentIds).toEqual(["clip-1"]);
    // Without a line there it is silent, not a gap.
    expect(await getTranscriptGaps(sessionId, retry)).toEqual([]);
    await keepPublishedLines(retry, [transcriptOf(clipRef("clip-1"), OLD[0]!)]);
    expect(await texts(sessionId)).toEqual([OLD[0], "new", OLD[2]]);
  });

  it("is mixed once with the new text when half the audio is gone", async () => {
    const { sessionId } = await neverPublished();
    const runId = await again(sessionId);
    await failClip(sessionId, "clip-1", "NoSuchKey");
    await complete(sessionId, "clip-2", "new");
    await failClip(sessionId, "clip-3", "NoSuchKey");

    expect((await run(runId)).status).toBe("aggregating");
    expect((await getTranscriptSegments(runId)).map(({ text }) => text)).toEqual([
      OLD[0],
      "new",
      OLD[2],
    ]);
    expect(await countKeptTexts(sessionId)).toEqual({ failed: 2, silent: 0 });
  });

  it("does not pass for a new transcription of a finished session", async () => {
    const { sessionId } = await published();
    const runId = await again(sessionId);
    for (const id of CLIPS) await failClip(sessionId, id, "NoSuchKey");

    expect(await run(runId)).toMatchObject({
      status: "failed",
      error: "No clip could be transcribed",
    });
    expect(await session(sessionId)).toMatchObject({ status: "done", activeRunId: null });
    expect(await texts(sessionId)).toEqual(OLD);
    expect(await countFailedTranscriptions(sessionId)).toBe(0);
  });

  it("stays when the run is stopped halfway, and through the next run", async () => {
    for (const start of [neverPublished, published]) {
      const { sessionId } = await start();
      const stopped = await again(sessionId);
      await complete(sessionId, "clip-1", "new");
      await claim(sessionId, "clip-2");
      await failProcessingRun(stopped, "stopped");
      expect(await texts(sessionId)).toEqual(["new", OLD[1], OLD[2]]);

      // Run again transcribes the clips still to do; all of them would too.
      expect(await countFailedTranscriptions(sessionId)).toBe(2);
      const next = await startFailedTranscriptionRetry(sessionId);
      expect(await texts(sessionId)).toEqual(["new", OLD[1], OLD[2]]);
      await failClip(sessionId, "clip-2", "NoSuchKey");
      await failClip(sessionId, "clip-3", "NoSuchKey");
      expect((await run(next)).status).toBe("aggregating");
      expect((await getTranscriptSegments(next)).map(({ text }) => text)).toEqual([
        "new",
        OLD[1],
        OLD[2],
      ]);
    }
  });

  it("stays while a clip is held for a provider or for billing", async () => {
    const { sessionId } = await neverPublished();
    const runId = await again(sessionId);
    const held = await claim(sessionId, "clip-1");
    await waitSegmentTranscription(
      held.jobId,
      runId,
      sessionId,
      "clip-1",
      "transcription_unreachable",
      "down",
      60,
    );
    const parked = await claim(sessionId, "clip-2");
    await parkSegment(parked.jobId, runId, sessionId, "clip-2");
    expect(await texts(sessionId)).toEqual(OLD);
    await failClip(sessionId, "clip-1", "held too long");
    expect(await segment(sessionId, "clip-1")).toMatchObject({
      transcriptionStatus: "completed",
      error: "held too long",
    });
  });

  it("gives way to silence, and an earlier silence is no gap", async () => {
    const { sessionId } = await neverPublished();
    const first = await again(sessionId);
    await complete(sessionId, "clip-1", null);
    await complete(sessionId, "clip-2", "new");
    await complete(sessionId, "clip-3", "new");
    expect(await texts(sessionId)).toEqual([undefined, "new", "new"]);
    await failProcessingRun(first, "storage away");

    const last = await again(sessionId);
    for (const id of CLIPS) await failClip(sessionId, id, "NoSuchKey");
    expect(await getTranscriptGaps(sessionId, last)).toEqual([]);
    // Nothing was heard in it, so no text was kept.
    expect(await countKeptTexts(sessionId)).toEqual({ failed: 2, silent: 0 });
  });

  // Bug: a provider that answers every clip with nothing wiped the transcript.
  it("stays when the provider hears nothing in any clip", async () => {
    const finished = await published();
    const failed = await neverPublished();
    for (const { sessionId } of [finished, failed]) {
      const runId = await again(sessionId);
      await complete(sessionId, "clip-1", null);
      await complete(sessionId, "clip-2", null);
      // Not decided yet: kept, and not shown as a line of this run.
      expect(await texts(sessionId)).toEqual(OLD);
      expect((await listTranscribedSegments(sessionId)).segments).toEqual([]);
      const asked = new Date();
      await complete(sessionId, "clip-3", null);
      expect(await texts(sessionId)).toEqual(OLD);
      expect(await countKeptTexts(sessionId)).toEqual({ failed: 0, silent: 3 });
      expect((await listTranscribedSegments(sessionId, asked)).segments).toHaveLength(3);
      expect(await run(runId)).toMatchObject(
        sessionId === finished.sessionId
          ? { status: "failed", error: "No clip could be transcribed" }
          : { status: "aggregating" },
      );
    }
    expect(await session(finished.sessionId)).toMatchObject({ status: "done", activeRunId: null });
    const [next] = await runsOf(failed.sessionId).then((runs) =>
      runs.filter(({ status }) => status === "aggregating"),
    );
    expect((await getTranscriptSegments(next!.id)).map(({ text }) => text)).toEqual(OLD);

    // Once the provider works, silence replaces the text it kept.
    await again(finished.sessionId);
    await complete(finished.sessionId, "clip-1", null);
    await complete(finished.sessionId, "clip-2", "new");
    await complete(finished.sessionId, "clip-3", null);
    expect(await texts(finished.sessionId)).toEqual([undefined, "new", undefined]);
    expect(await countKeptTexts(finished.sessionId)).toEqual({ failed: 0, silent: 0 });
  });

  it("stays when the provider hears nothing in some clips and refuses the others", async () => {
    for (const refusedLast of [true, false]) {
      const { sessionId } = await published();
      const runId = await again(sessionId);
      if (!refusedLast) await failClip(sessionId, "clip-3", "400");
      await complete(sessionId, "clip-1", null);
      await complete(sessionId, "clip-2", null);
      if (refusedLast) await failClip(sessionId, "clip-3", "400");
      expect((await run(runId)).status).toBe("failed");
      expect(await texts(sessionId)).toEqual(OLD);
      expect(await countKeptTexts(sessionId)).toEqual({ failed: 1, silent: 2 });
    }
  });

  it("stays when a run that heard nothing so far is stopped, whatever the next one hears", async () => {
    const { sessionId } = await published();
    const stopped = await again(sessionId);
    await complete(sessionId, "clip-1", null);
    await failProcessingRun(stopped, "stopped");
    expect(await texts(sessionId)).toEqual(OLD);

    // The next run gets words, but says nothing about the clip it doesn't try.
    const next = await startFailedTranscriptionRetry(sessionId);
    await complete(sessionId, "clip-2", "new");
    await complete(sessionId, "clip-3", null);
    expect((await run(next)).status).toBe("aggregating");
    expect(await texts(sessionId)).toEqual([OLD[0], "new", undefined]);
  });

  it("isn't reported as unheard once a later try got words, nor by a run after that", async () => {
    const { sessionId } = await published();
    const stopped = await again(sessionId);
    await complete(sessionId, "clip-1", null);
    await failProcessingRun(stopped, "stopped");
    expect(await countKeptTexts(sessionId)).toEqual({ failed: 0, silent: 1 });

    const next = await startFailedTranscriptionRetry(sessionId);
    await complete(sessionId, "clip-2", "new");
    expect(await countKeptTexts(sessionId)).toEqual({ failed: 0, silent: 0 });
    await complete(sessionId, "clip-3", "new");
    expect(await countKeptTexts(sessionId)).toEqual({ failed: 0, silent: 0 });
    await failProcessingRun(next, "stopped");

    await db.transaction((tx) => takeOverClips(tx, sessionId, stopped));
    expect(await texts(sessionId)).toEqual([OLD[0], "new", "new"]);
    expect(await countKeptTexts(sessionId)).toEqual({ failed: 0, silent: 0 });
  });

  it("stays, and the run goes on, when a retry hears nothing after a stopped run had words", async () => {
    const { sessionId } = await published();
    const stopped = await again(sessionId);
    await complete(sessionId, "clip-1", "new");
    await failProcessingRun(stopped, "stopped");
    const next = await startFailedTranscriptionRetry(sessionId);
    await complete(sessionId, "clip-2", null);
    await complete(sessionId, "clip-3", null);
    expect((await run(next)).status).toBe("aggregating");
    expect(await texts(sessionId)).toEqual(["new", OLD[1], OLD[2]]);
  });

  it("doesn't keep a retry of silent clips from finishing", async () => {
    // One clip never had text; the others have it, new or kept.
    for (const kept of [false, true]) {
      const { sessionId } = await published();
      if (kept) {
        await again(sessionId);
        for (const id of CLIPS) await failClip(sessionId, id, "NoSuchKey");
      }
      await db
        .update(sessionSegments)
        .set({ transcript: null, transcriptionStatus: "failed", error: "400" })
        .where(
          and(eq(sessionSegments.sessionId, sessionId), eq(sessionSegments.segmentId, "clip-1")),
        );
      const runId = await startFailedTranscriptionRetry(sessionId);
      await complete(sessionId, "clip-1", null);
      expect((await run(runId)).status).toBe("aggregating");
      expect(await texts(sessionId)).toEqual([undefined, OLD[1], OLD[2]]);
    }
  });

  it("is not needed for a session of silence, which still finishes", async () => {
    const { sessionId } = await neverPublished();
    await silenceClips(sessionId);
    const runId = await again(sessionId);
    for (const id of CLIPS) await complete(sessionId, id, null);
    expect((await run(runId)).status).toBe("aggregating");
    expect(await countKeptTexts(sessionId)).toEqual({ failed: 0, silent: 0 });
  });

  it("is only in the published transcript, which hearing nothing doesn't replace", async () => {
    const { sessionId } = await published();
    // The clips lost theirs to a re-transcription from before they kept it.
    await db
      .update(processingRuns)
      .set({ recap: "They walked." })
      .where(eq(processingRuns.sessionId, sessionId));
    await loseTexts(sessionId);
    const runId = await again(sessionId);
    for (const id of CLIPS) await complete(sessionId, id, null);
    expect((await run(runId)).status).toBe("failed");
  });

  describe("when audio isn't in the bucket", () => {
    const NOT_FOUND = clipAudioNotFound("wrong");

    async function recorded() {
      const recording = await startRecording();
      for (const [minute, id] of CLIPS.entries()) await recordClip(recording, id, minute);
      await closeSession(recording);
      return recording;
    }

    it("says so of the session, lists it for admins, and works once the bucket is right", async () => {
      const { sessionId, runId } = await recorded();
      for (const id of CLIPS) await failClip(sessionId, id, NOT_FOUND);
      expect(await run(runId)).toMatchObject({
        status: "failed",
        error: "Libby couldn't find this session's audio: it isn't in the bucket \"wrong\"",
      });
      expect(await listed(sessionId)).toEqual([
        expect.objectContaining({ kind: "failed", failedClips: 3, clipFailures: notFound(3) }),
      ]);

      const next = await startFailedTranscriptionRetry(sessionId);
      for (const id of CLIPS) await transcribeClip(sessionId, id);
      expect((await run(next)).status).toBe("aggregating");
      expect(await texts(sessionId)).toEqual(OLD);
    });

    it("blames it only when it is the trouble with every clip", async () => {
      const { sessionId, runId } = await recorded();
      await failClip(sessionId, "clip-1", NOT_FOUND);
      await failClip(sessionId, "clip-2", "413");
      await failClip(sessionId, "clip-3", NOT_FOUND);
      expect((await run(runId)).error).toBe("No clip could be transcribed");
    });

    it("finishes from what is left, and the page and admins hear what is missing", async () => {
      const { sessionId, runId } = await recorded();
      await transcribeClip(sessionId, "clip-1");
      await failClip(sessionId, "clip-2", NOT_FOUND);
      await failClip(sessionId, "clip-3", NOT_FOUND);
      expect((await run(runId)).status).toBe("aggregating");
      expect((await getTranscriptGaps(sessionId, runId)).map(({ reason }) => reason)).toEqual([
        "audio_missing",
        "audio_missing",
      ]);
      await storeAggregatedTranscript(runId, artifactWrite("transcript"));
      await finish(sessionId, runId);
      expect(await getTranscriptGapSummary(sessionId)).toMatchObject({ clips: 2, notFound: 2 });
      expect(await listed(sessionId)).toEqual([
        expect.objectContaining({
          kind: "partial",
          failedClips: 2,
          clipFailures: notFound(2),
          audioBucket: "wrong",
        }),
      ]);
    });

    it("says so of a run that heard nothing in the other clips", async () => {
      const { sessionId, runId } = await recorded();
      await complete(sessionId, "clip-1", null);
      await failClip(sessionId, "clip-2", NOT_FOUND);
      await failClip(sessionId, "clip-3", NOT_FOUND);
      await failRunWithoutSpeech(runId);
      expect((await run(runId)).error).toMatch(/^Libby couldn't find this session's audio/);
    });

    // A clip that was a gap in the published transcript, for want of its audio.
    async function publishedWithGap() {
      const made = await published();
      await db
        .update(sessionSegments)
        .set({ transcript: null, transcriptionStatus: "failed", error: NOT_FOUND })
        .where(
          and(
            eq(sessionSegments.sessionId, made.sessionId),
            eq(sessionSegments.segmentId, "clip-2"),
          ),
        );
      await db.update(sessionArtifacts).set({ gapSegmentIds: ["clip-2"] });
      return made;
    }

    async function rebuild(sessionId: string, missing: string[]) {
      const keys = await Promise.all(missing.map((id) => keyOf(sessionId, id)));
      const result = await startTranscriptRebuild(sessionId, keys);
      if (result.kind !== "started") throw new Error(result.kind);
      return result.runId;
    }

    it("puts a lost transcript together again from the clips' text", async () => {
      const { sessionId } = await publishedWithGap();
      const queued = (await jobs(JOB_QUEUES.transcribeSegment)).length;
      const rebuilt = await rebuild(sessionId, ["clip-2", "clip-3"]);
      expect((await run(rebuilt)).status).toBe("aggregating");
      expect((await jobs(JOB_QUEUES.transcribeSegment)).length).toBe(queued);
      // The lost file isn't read for the clip without text, which is a gap.
      expect(await getPublishedLinesToKeep(rebuilt)).toBeNull();
      expect((await getTranscriptSegments(rebuilt)).map(({ text }) => text)).toEqual([
        OLD[0],
        OLD[2],
      ]);
      expect(await getTranscriptGaps(sessionId, rebuilt)).toEqual([
        expect.objectContaining({ reason: "audio_missing" }),
      ]);
      // Another request meanwhile starts nothing.
      await expect(startTranscriptRebuild(sessionId, [])).rejects.toThrow(
        "already being processed",
      );

      // It failed, and the file is back after all: a later run may read it.
      await failProcessingRun(rebuilt, "stopped");
      await db.transaction((tx) => takeOverClips(tx, sessionId, rebuilt));
      expect((await getPublishedLinesToKeep(rebuilt))?.segmentIds).toEqual(["clip-2"]);
      expect((await segment(sessionId, "clip-2"))!.error).toBe(NOT_FOUND);
    });

    it("still says that the audio is missing once that is done", async () => {
      const { sessionId } = await publishedWithGap();
      const rebuilt = await rebuild(sessionId, ["clip-2"]);
      await storeAggregatedTranscript(rebuilt, artifactWrite("transcript"));
      await finish(sessionId, rebuilt);
      expect(await getTranscriptGapSummary(sessionId)).toMatchObject({ clips: 1, notFound: 1 });
      expect(await listed(sessionId)).toEqual([
        expect.objectContaining({
          failedClips: 1,
          clipFailures: notFound(1),
          audioBucket: "wrong",
        }),
      ]);
    });

    // A clip that lost its text to older code: still finished, or given up on
    // since by a run that found no audio.
    it.each([
      { transcriptionStatus: "completed" as const, error: null },
      { transcriptionStatus: "failed" as const, error: NOT_FOUND, transcriptionRunId: null },
    ])(
      "doesn't give up lines that only the lost transcript had ($transcriptionStatus)",
      async (left) => {
        const { sessionId } = await published();
        await loseTexts(sessionId);
        await db.update(sessionSegments).set(left).where(eq(sessionSegments.sessionId, sessionId));
        await db
          .update(sessionSegments)
          .set({ transcript: { text: OLD[0] } as never, transcriptionStatus: "completed" })
          .where(
            and(eq(sessionSegments.sessionId, sessionId), eq(sessionSegments.segmentId, "clip-1")),
          );
        const missing = [await keyOf(sessionId, "clip-1"), await keyOf(sessionId, "clip-3")];
        expect(await startTranscriptRebuild(sessionId, missing)).toEqual({ kind: "text-lost" });
        // The clips that lost theirs still have their audio.
        expect(await startTranscriptRebuild(sessionId, [missing[0]!])).toEqual({
          kind: "needs-transcribing",
        });
        expect(await session(sessionId)).toMatchObject({ status: "done", activeRunId: null });
        expect(await runsOf(sessionId)).toHaveLength(1);
      },
    );

    it("names the bucket that was asked for the clips it lists", async () => {
      const { sessionId, runId } = await recorded();
      await transcribeClip(sessionId, "clip-1");
      await failClip(sessionId, "clip-2", NOT_FOUND);
      await failClip(sessionId, "clip-3", NOT_FOUND);
      await storeAggregatedTranscript(runId, artifactWrite("transcript"));
      await finish(sessionId, runId);
      await db
        .update(sessionSegments)
        .set({ error: clipAudioNotFound("zebra") })
        .where(
          and(eq(sessionSegments.sessionId, sessionId), eq(sessionSegments.segmentId, "clip-1")),
        );
      expect((await listed(sessionId))[0]).toMatchObject({ audioBucket: "wrong" });
    });
  });

  it("isn't counted as kept for a clip that a stopped run never got to", async () => {
    const { sessionId } = await neverPublished();
    const stopped = await again(sessionId);
    await failProcessingRun(stopped, "stopped");
    const next = await startFailedTranscriptionRetry(sessionId);
    await db.transaction((tx) => takeOverClips(tx, sessionId, next));
    expect(await texts(sessionId)).toEqual(OLD);
    expect(await countKeptTexts(sessionId)).toEqual({ failed: 0, silent: 0 });
  });

  it("is found again after a worker from before this gave the clip up", async () => {
    const { sessionId } = await neverPublished();
    const old = await again(sessionId);
    await db
      .update(sessionSegments)
      .set({ transcriptionStatus: "failed", transcribedAt: new Date(), error: "NoSuchKey" })
      .where(eq(sessionSegments.sessionId, sessionId));
    await failProcessingRun(old, "No clip could be transcribed");
    const next = await startFailedTranscriptionRetry(sessionId);
    for (const id of CLIPS) await failClip(sessionId, id, "NoSuchKey");
    expect((await run(next)).status).toBe("aggregating");
    expect((await getTranscriptSegments(next)).map(({ text }) => text)).toEqual(OLD);
  });

  it("needs no transcription when only the transcript could not be stored", async () => {
    const { sessionId } = await neverPublished();
    expect(await canContinueFromClips(sessionId)).toBe(true);
    const next = await startFailedTranscriptionRetry(sessionId);
    expect((await run(next)).status).toBe("aggregating");
    expect((await getTranscriptSegments(next)).map(({ text }) => text)).toEqual(OLD);
    expect(
      (await jobs(JOB_QUEUES.transcribeSegment)).filter((job) => job.data.runId === next),
    ).toEqual([]);

    const done = await published();
    expect(await canContinueFromClips(done.sessionId)).toBe(false);
    await expect(startFailedTranscriptionRetry(done.sessionId)).rejects.toThrow(
      "no failed transcriptions",
    );
  });
});
