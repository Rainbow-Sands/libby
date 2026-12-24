import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import {
  completeProcessingRun,
  enqueueRecapLinkNotice,
  exhaustProcessingRun,
  failProcessingRun,
  getProcessingRun,
  markNotificationComplete,
  markNotificationFailed,
  reconcilePendingJobs,
  recordProcessingRunError,
  startInferenceRegeneration,
  storeAggregatedTranscript,
  storeRunLedger,
  storeRunRecap,
  storeRunTitle,
  waitProcessingRun,
} from "./processing-runs.ts";
import { settleNoSpeechNotice } from "./run-failure.ts";
import { failureNoticeJobId, recapLinkJobId, waitingRunJobId } from "./processing-state.ts";
import {
  clearProcessingRunWait,
  interruptProcessingRunWait,
  markProcessingRunWaiting,
} from "./run-waiting.ts";
import {
  beginClosingSession,
  createRecordingSession,
  finishClosingSession,
  registerRecordingSegment,
} from "./recording.ts";
import {
  processingRuns,
  sessionArtifacts,
  sessionSegments,
  sessions,
  worldUpdates,
} from "./schema.ts";
import { nextBackfillStep } from "./backfill.ts";
import type { SessionRecap } from "./session-notes.ts";
import {
  artifactWrite,
  artifactsOf,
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
  type RecordingFixture,
  takeRunJob,
} from "./testing/fixtures.ts";
import {
  getAudioSegmentRefs,
  startFailedTranscriptionRetry,
  startTranscriptRegeneration,
} from "./transcription.ts";
import {
  getWorldUpdateRetry,
  listFailedWorldUpdates,
  nextWorldStep,
  recordWorldUpdate,
  recordWorldUpdateFailure,
  waitWorldUpdate,
  worldVersion,
} from "./world-store.ts";
import {
  getFailedRegeneration,
  getPreviousSessionNotes,
  getSessionDetail,
  getSessionProgress,
  listAiSettingsWaits,
} from "./queries.ts";

const recapSections = {
  version: 1,
  sections: {},
  stats: { durationSeconds: 60, speakers: [] },
} as unknown as SessionRecap;

// A closed session whose only clip is transcribed, so its run is aggregating.
async function startsLater(runId: string): Promise<boolean | undefined> {
  const [job] = await db.execute<{ later: boolean }>(sql`
    select start_after > now() + interval '30 seconds' as later
    from pgboss.job where id = ${recapLinkJobId(runId)}`);
  return job?.later;
}

async function aggregatingSession(
  options: { notificationChannelId?: string } = {},
): Promise<RecordingFixture> {
  const recording = await startRecording(options);
  await recordClip(recording, "clip-1");
  await transcribeClip(recording.sessionId, "clip-1");
  await beginClosingSession(recording.sessionId, recording.runId);
  await finishClosingSession(recording.sessionId, recording.runId);
  return recording;
}

// Walks a run through every inference stage that is still ahead of it.
async function finishRun(runId: string, name: string): Promise<void> {
  const { status } = await run(runId);
  if (status === "aggregating") {
    expect(await storeAggregatedTranscript(runId, artifactWrite(`${name}-transcript`))).toBe(true);
  }
  expect(await storeRunLedger(runId, artifactWrite(`${name}-ledger`))).toBe(true);
  expect(await storeRunRecap(runId, `${name} recap`, recapSections)).toBe(true);
  expect(await storeRunTitle(runId, `${name} title`)).toBe(true);
  expect(await completeProcessingRun(runId)).toBe(true);
}

// A session recorded after the given one, in the same campaign.
async function laterSessionIn(recording: RecordingFixture): Promise<string> {
  const id = `later-${randomUUID().slice(0, 8)}`;
  await createRecordingSession({
    id,
    campaignId: recording.campaignId,
    channelId: "channel-1",
    sessionDir: `/media/${id}`,
  });
  return id;
}

async function currentArtifacts(sessionId: string) {
  return (await artifactsOf(sessionId))
    .filter((artifact) => artifact.isCurrent)
    .map((artifact) => [artifact.kind, artifact.objectKey])
    .toSorted();
}

describe("a processing run", () => {
  it("publishes its recap, title and artifacts when it completes", async () => {
    const recording = await aggregatingSession();

    await finishRun(recording.runId, "first");

    expect(await session(recording.sessionId)).toMatchObject({
      status: "done",
      activeRunId: null,
      recap: "first recap",
      title: "first title",
    });
    expect(await run(recording.runId)).toMatchObject({ status: "done", error: null });
    expect(await currentArtifacts(recording.sessionId)).toEqual([
      ["session_ledger", "artifacts/first-ledger.json"],
      ["transcript", "artifacts/first-transcript.json"],
    ]);
    const data = await getProcessingRun(recording.runId);
    expect(data).toMatchObject({
      campaignId: recording.campaignId,
      generatedTranscriptArtifact: expect.objectContaining({ kind: "transcript" }),
      generatedLedgerArtifact: expect.objectContaining({ kind: "session_ledger" }),
    });
  });

  it("does each step once when its job is redelivered", async () => {
    const recording = await aggregatingSession();
    await finishRun(recording.runId, "first");

    expect(await storeAggregatedTranscript(recording.runId, artifactWrite("again"))).toBe(false);
    expect(await storeRunLedger(recording.runId, artifactWrite("again"))).toBe(false);
    expect(await storeRunRecap(recording.runId, "again", recapSections)).toBe(false);
    expect(await storeRunTitle(recording.runId, "again")).toBe(false);
    expect(await completeProcessingRun(recording.runId)).toBe(false);
    expect((await session(recording.sessionId)).title).toBe("first title");
  });

  it("publishes a first transcript as soon as it is aggregated", async () => {
    const recording = await aggregatingSession();

    await storeAggregatedTranscript(recording.runId, artifactWrite("first-transcript"));

    expect(await currentArtifacts(recording.sessionId)).toEqual([
      ["transcript", "artifacts/first-transcript.json"],
    ]);
    expect(await session(recording.sessionId)).toMatchObject({
      status: "summarizing",
      activeRunId: recording.runId,
    });
  });

  it("fails once, keeping its first error, and queues one notice", async () => {
    const recording = await aggregatingSession({ notificationChannelId: "notify-1" });

    await failProcessingRun(recording.runId, "The recap model is unreachable");
    await failProcessingRun(recording.runId, "a later failure");

    expect(await run(recording.runId)).toMatchObject({
      status: "failed",
      error: "The recap model is unreachable",
    });
    expect(await session(recording.sessionId)).toMatchObject({
      status: "failed",
      activeRunId: null,
    });
    expect(
      (await jobs(JOB_QUEUES.advanceProcessingRun)).filter(
        (job) => job.id === failureNoticeJobId(recording.runId),
      ),
    ).toHaveLength(1);
  });

  it("keeps the last retryable error when it runs out of retries", async () => {
    const recording = await aggregatingSession();
    expect(await recordProcessingRunError(recording.runId, "503 from the provider")).toBe(true);

    await exhaustProcessingRun({ runId: recording.runId }, "Libby gave up on the recap");

    expect(await run(recording.runId)).toMatchObject({
      status: "failed",
      error: "Libby gave up on the recap: 503 from the provider",
    });
    expect(await recordProcessingRunError(recording.runId, "too late")).toBe(false);
  });

  it("keeps a finished run's recap when a job runs out of retries after it", async () => {
    const recording = await aggregatingSession({ notificationChannelId: "notify-1" });
    await finishRun(recording.runId, "first");

    await exhaustProcessingRun({ runId: recording.runId }, "Processing exhausted its retry limit");

    expect(await run(recording.runId)).toMatchObject({
      status: "done",
      notificationStatus: "pending",
    });
    expect(await session(recording.sessionId)).toMatchObject({ status: "done" });
    expect(
      (await jobs(JOB_QUEUES.advanceProcessingRun)).find(
        (job) => job.id === recapLinkJobId(recording.runId),
      )?.data,
    ).toEqual({ runId: recording.runId, notice: "ready" });

    await exhaustProcessingRun(
      { runId: recording.runId, notice: "ready" },
      "Processing exhausted its retry limit",
    );
    expect(await run(recording.runId)).toMatchObject({
      status: "done",
      notificationStatus: "failed",
    });
  });
});

describe("regenerating after a failed first run", () => {
  it("regenerates the recap from the first run's transcript without transcribing again", async () => {
    const recording = await aggregatingSession();
    await storeAggregatedTranscript(recording.runId, artifactWrite("first-transcript"));
    await failProcessingRun(recording.runId, "The ledger model timed out");
    const transcript = (await artifactsOf(recording.sessionId))[0]!;

    const runId = await startInferenceRegeneration(recording.sessionId);

    expect(await run(runId)).toMatchObject({
      kind: "inference",
      status: "summarizing",
      sourceTranscriptArtifactId: transcript.id,
    });
    expect(await session(recording.sessionId)).toMatchObject({
      status: "summarizing",
      activeRunId: runId,
    });
    expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: runId })]),
    );
    expect((await getProcessingRun(runId))?.sourceTranscriptArtifact?.id).toBe(transcript.id);

    await finishRun(runId, "second");

    expect(await session(recording.sessionId)).toMatchObject({
      status: "done",
      recap: "second recap",
    });
    expect(await currentArtifacts(recording.sessionId)).toEqual([
      ["session_ledger", "artifacts/second-ledger.json"],
      ["transcript", "artifacts/first-transcript.json"],
    ]);
  });

  it("cannot regenerate a run that failed before its transcript was made", async () => {
    const recording = await aggregatingSession();
    await failProcessingRun(recording.runId, "aggregation failed");

    await expect(startInferenceRegeneration(recording.sessionId)).rejects.toThrow("no transcript");
    expect(await runsOf(recording.sessionId)).toHaveLength(1);
  });

  it("starts one regeneration when two are asked for at once", async () => {
    const recording = await aggregatingSession();
    await finishRun(recording.runId, "first");

    const results = await Promise.allSettled([
      startInferenceRegeneration(recording.sessionId),
      startInferenceRegeneration(recording.sessionId),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")?.reason).toMatchObject({
      message: expect.stringContaining("already being processed"),
    });
  });

  it("stays failed when a regeneration of a session that never finished fails", async () => {
    const recording = await aggregatingSession();
    await storeAggregatedTranscript(recording.runId, artifactWrite("first-transcript"));
    await failProcessingRun(recording.runId, "The ledger model timed out");
    const runId = await startInferenceRegeneration(recording.sessionId);

    await failProcessingRun(runId, "The ledger model timed out again");

    expect(await session(recording.sessionId)).toMatchObject({
      status: "failed",
      activeRunId: null,
    });
    expect(await getFailedRegeneration(recording.sessionId)).toBeNull();
  });

  it("keeps the old results when a re-transcription fails", async () => {
    const recording = await aggregatingSession();
    await finishRun(recording.runId, "first");
    const runId = await startTranscriptRegeneration(
      recording.sessionId,
      await getAudioSegmentRefs(recording.sessionId),
    );
    await transcribeClip(recording.sessionId, "clip-1");
    await storeAggregatedTranscript(runId, artifactWrite("second-transcript"));

    await failProcessingRun(runId, "The ledger model timed out");

    expect(await session(recording.sessionId)).toMatchObject({
      status: "done",
      activeRunId: null,
      recap: "first recap",
      title: "first title",
    });
    expect(await run(runId)).toMatchObject({
      status: "failed",
      error: "The ledger model timed out",
    });
    expect(await currentArtifacts(recording.sessionId)).toEqual([
      ["session_ledger", "artifacts/first-ledger.json"],
      ["transcript", "artifacts/first-transcript.json"],
    ]);
  });
});

describe("a failed regeneration of a finished session", () => {
  it("keeps the session done with its recap, title and artifacts, and keeps the failed run", async () => {
    const recording = await aggregatingSession();
    await finishRun(recording.runId, "first");
    const runId = await startInferenceRegeneration(recording.sessionId);
    await storeRunLedger(runId, artifactWrite("second-ledger"));

    await failProcessingRun(runId, "The recap model is unreachable");

    expect(await session(recording.sessionId)).toMatchObject({
      status: "done",
      activeRunId: null,
      recap: "first recap",
      recapSections,
      title: "first title",
    });
    expect(await currentArtifacts(recording.sessionId)).toEqual([
      ["session_ledger", "artifacts/first-ledger.json"],
      ["transcript", "artifacts/first-transcript.json"],
    ]);
    expect(await run(runId)).toMatchObject({
      status: "failed",
      error: "The recap model is unreachable",
    });
    expect((await runsOf(recording.sessionId)).map((row) => row.status).toSorted()).toEqual([
      "done",
      "failed",
    ]);
    expect(await getFailedRegeneration(recording.sessionId)).toMatchObject({
      kind: "inference",
      error: "The recap model is unreachable",
    });
    // The next session's prompt still reads it as the previous session.
    expect(await getPreviousSessionNotes(await laterSessionIn(recording))).toMatchObject({
      title: "first title",
      recap: "first recap",
    });
  });

  it("keeps the session done when the regeneration runs out of retries", async () => {
    const recording = await aggregatingSession();
    await finishRun(recording.runId, "first");
    const runId = await startInferenceRegeneration(recording.sessionId);
    await recordProcessingRunError(runId, "503 from the provider");

    await exhaustProcessingRun({ runId }, "Libby gave up on the recap");

    expect(await session(recording.sessionId)).toMatchObject({
      status: "done",
      activeRunId: null,
      recap: "first recap",
    });
    expect(await run(runId)).toMatchObject({
      status: "failed",
      error: "Libby gave up on the recap: 503 from the provider",
    });
  });

  it("is passed over by the recap backfill instead of retried forever", async () => {
    const recording = await aggregatingSession();
    await finishRun(recording.runId, "first");
    // A session from before the ledger and sectioned recaps, which the
    // backfill redoes.
    await db
      .update(sessions)
      .set({ recapSections: null })
      .where(eq(sessions.id, recording.sessionId));
    await db
      .update(sessionArtifacts)
      .set({ isCurrent: false })
      .where(
        and(
          eq(sessionArtifacts.sessionId, recording.sessionId),
          eq(sessionArtifacts.kind, "session_ledger"),
        ),
      );
    expect(await nextWorldStep(recording.campaignId)).toEqual({
      kind: "needs-recap",
      sessionId: recording.sessionId,
    });
    expect(await nextBackfillStep(recording.campaignId)).toEqual({
      kind: "next",
      sessionId: recording.sessionId,
    });

    await failProcessingRun(
      await startInferenceRegeneration(recording.sessionId),
      "The recap model is unreachable",
    );

    expect(await session(recording.sessionId)).toMatchObject({ status: "done" });
    expect(await nextBackfillStep(recording.campaignId)).toEqual({ kind: "finished" });
    // The world chain the backfill then starts skips it rather than stop on it.
    expect(await nextWorldStep(recording.campaignId)).toEqual({
      kind: "skip",
      sessionId: recording.sessionId,
    });
  });

  it("lets the session be regenerated again", async () => {
    const recording = await aggregatingSession();
    await finishRun(recording.runId, "first");
    await failProcessingRun(
      await startInferenceRegeneration(recording.sessionId),
      "The recap model is unreachable",
    );

    await finishRun(await startInferenceRegeneration(recording.sessionId), "third");

    expect(await session(recording.sessionId)).toMatchObject({
      status: "done",
      recap: "third recap",
    });
    expect(await getFailedRegeneration(recording.sessionId)).toBeNull();
  });
});

describe("regenerating a finished session", () => {
  it("keeps the session done with its recap while the regeneration runs or waits", async () => {
    const recording = await aggregatingSession();
    await finishRun(recording.runId, "first");
    expect(await getSessionDetail(recording.sessionId)).toMatchObject({ regeneration: null });

    const runId = await startInferenceRegeneration(recording.sessionId);

    expect(await session(recording.sessionId)).toMatchObject({
      status: "done",
      activeRunId: runId,
      recap: "first recap",
      title: "first title",
    });
    expect(await getSessionDetail(recording.sessionId)).toMatchObject({
      status: "done",
      recap: "first recap",
      waitingFor: null,
      regeneration: {
        kind: "inference",
        step: "summarizing",
        startedAt: (await run(runId)).createdAt,
      },
    });
    // Players keep the previous notes, and nothing asks for the recap again.
    expect(await getPreviousSessionNotes(await laterSessionIn(recording))).toMatchObject({
      recap: "first recap",
    });

    // Held for days by an outage, the session is still done and readable.
    await waitProcessingRun(
      runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, runId),
      "recaps_unreachable",
      "503",
      60,
    );
    const held = {
      status: "done",
      waitingFor: "recaps_unreachable",
      regeneration: { kind: "inference", step: "summarizing" },
    };
    expect(await getSessionDetail(recording.sessionId)).toMatchObject({
      ...held,
      recap: "first recap",
    });
    expect(await getSessionProgress(recording.sessionId)).toMatchObject(held);
    expect(await currentArtifacts(recording.sessionId)).toEqual([
      ["session_ledger", "artifacts/first-ledger.json"],
      ["transcript", "artifacts/first-transcript.json"],
    ]);

    await finishRun(runId, "second");

    expect(await getSessionDetail(recording.sessionId)).toMatchObject({
      status: "done",
      recap: "second recap",
      waitingFor: null,
      regeneration: null,
    });
  });

  it("keeps the session done through a re-transcription, following the run's step", async () => {
    const recording = await aggregatingSession();
    await finishRun(recording.runId, "first");

    const runId = await startTranscriptRegeneration(
      recording.sessionId,
      await getAudioSegmentRefs(recording.sessionId),
    );

    expect(await session(recording.sessionId)).toMatchObject({
      status: "done",
      activeRunId: runId,
    });
    expect(await getSessionDetail(recording.sessionId)).toMatchObject({
      status: "done",
      regeneration: { kind: "retranscription", step: "transcribing" },
    });

    await transcribeClip(recording.sessionId, "clip-1");
    expect((await run(runId)).status).toBe("aggregating");
    expect(await getSessionProgress(recording.sessionId)).toMatchObject({
      status: "done",
      regeneration: { step: "transcribing" },
    });

    await storeAggregatedTranscript(runId, artifactWrite("second-transcript"));
    expect(await session(recording.sessionId)).toMatchObject({ status: "done" });
    expect(await getSessionDetail(recording.sessionId)).toMatchObject({
      regeneration: { kind: "retranscription", step: "summarizing" },
      // The old transcript stays current until the run publishes.
      transcriptArtifact: { objectKey: "artifacts/first-transcript.json" },
    });

    await finishRun(runId, "second");
    expect(await getSessionDetail(recording.sessionId)).toMatchObject({
      status: "done",
      regeneration: null,
      transcriptArtifact: { objectKey: "artifacts/second-transcript.json" },
    });
  });

  it("keeps the session done through a failed-clip retry", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1", 0);
    await recordClip(recording, "clip-2", 1);
    await transcribeClip(recording.sessionId, "clip-1");
    await db
      .update(sessionSegments)
      .set({ transcriptionStatus: "failed" })
      .where(
        and(
          eq(sessionSegments.sessionId, recording.sessionId),
          eq(sessionSegments.segmentId, "clip-2"),
        ),
      );
    await beginClosingSession(recording.sessionId, recording.runId);
    await finishClosingSession(recording.sessionId, recording.runId);
    await finishRun(recording.runId, "first");

    const runId = await startFailedTranscriptionRetry(recording.sessionId);

    expect(await session(recording.sessionId)).toMatchObject({
      status: "done",
      activeRunId: runId,
      recap: "first recap",
    });
    expect(await getSessionDetail(recording.sessionId)).toMatchObject({
      regeneration: { kind: "retranscription", step: "transcribing" },
    });
  });

  it("still shows a session that never finished as being processed", async () => {
    const recording = await aggregatingSession();
    await storeAggregatedTranscript(recording.runId, artifactWrite("first-transcript"));
    await failProcessingRun(recording.runId, "The ledger model timed out");

    const runId = await startInferenceRegeneration(recording.sessionId);

    expect(await session(recording.sessionId)).toMatchObject({
      status: "summarizing",
      activeRunId: runId,
    });
    expect(await getSessionDetail(recording.sessionId)).toMatchObject({ regeneration: null });
  });
});

describe("waiting for the AI settings", () => {
  it("keeps the run at its stage and checks it again under a derived job", async () => {
    const recording = await aggregatingSession();
    await storeAggregatedTranscript(recording.runId, artifactWrite("transcript"));
    const before = Date.now();
    const hold = async () => {
      const attempt = await takeRunJob(JOB_QUEUES.advanceProcessingRun, recording.runId);
      const { runId } = recording;
      await waitProcessingRun(runId, attempt, "recaps_no_model", "No recap model is set", 600);
      return attempt;
    };

    const first = await hold();
    const firstWait = (await run(recording.runId)).waitingSince;
    const check = (await jobs(JOB_QUEUES.advanceProcessingRun)).find(
      (job) => job.id === waitingRunJobId(first.id),
    );
    expect(check?.data).toEqual({ runId: recording.runId });
    expect(check!.startAfter.getTime()).toBeGreaterThanOrEqual(before + 599_000);

    // Held again, under the job derived from that one.
    expect(await hold()).toMatchObject({ id: check!.id });
    expect(await run(recording.runId)).toMatchObject({
      status: "summarizing",
      waitingFor: "recaps_no_model",
      waitingSince: firstWait,
      error: "No recap model is set",
    });
    expect(firstWait).toBeInstanceOf(Date);
  });

  it("queues nothing once the run has finished", async () => {
    const recording = await aggregatingSession();
    const attempt = await takeRunJob(JOB_QUEUES.advanceProcessingRun, recording.runId);
    await failProcessingRun(recording.runId, "stopped");
    const before = (await jobs(JOB_QUEUES.advanceProcessingRun)).length;
    await waitProcessingRun(recording.runId, attempt, "recaps_no_model", "No model", 60);
    expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toHaveLength(before);
    expect(await run(recording.runId)).toMatchObject({ error: "stopped", waitingFor: null });
  });

  it("stops waiting when the run meets an ordinary failure, keeping the hold's time", async () => {
    const recording = await aggregatingSession();
    await waitProcessingRun(
      recording.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, recording.runId),
      "recaps_busy",
      "429",
      60,
    );
    const { waitingSince } = await run(recording.runId);

    await recordProcessingRunError(recording.runId, "503 from the provider");

    expect(await run(recording.runId)).toMatchObject({
      waitingFor: null,
      waitingSince,
      error: "503 from the provider",
    });
  });

  // An ordinary failure ends the hold's reason but not its time, so held
  // again before the work gets past it, the give-up clock goes on from the
  // first hold. Once the work gets past it (a clip transcribes, a stage
  // completes) the time goes too, and a later hold starts a new clock.
  it("keeps a hold's time through an ordinary failure, and starts anew after progress", async () => {
    const recording = await aggregatingSession();
    const runId = recording.runId;
    expect(await markProcessingRunWaiting(db, runId, "recaps_busy", "429")).toBe("began");
    await db
      .update(processingRuns)
      .set({ waitingSince: sql`now() - interval '3 days'` })
      .where(eq(processingRuns.id, runId));
    const { waitingSince: firstHold } = await run(runId);

    await interruptProcessingRunWait(runId, "500 Internal Server Error");
    expect(await run(runId)).toMatchObject({
      waitingFor: null,
      waitingSince: firstHold,
      error: "500 Internal Server Error",
    });
    // A second ordinary failure, with no wait left to end, changes nothing.
    await interruptProcessingRunWait(runId, "another 500");
    expect((await run(runId)).error).toBe("500 Internal Server Error");

    // Held again: a new wait (so a settings wait is logged again, once), on
    // the first hold's clock.
    expect(await markProcessingRunWaiting(db, runId, "recaps_busy", "429 again")).toBe("began");
    const held = await run(runId);
    expect(held).toMatchObject({ waitingFor: "recaps_busy", waitingSince: firstHold });
    // The reason's own time starts with the new hold, for the failures page.
    expect(held.waitingReasonSince!.getTime()).toBeGreaterThan(firstHold!.getTime());
    expect(await markProcessingRunWaiting(db, runId, "recaps_busy", "429 again")).toBe("continued");

    // Got past it after an ordinary failure: the kept time goes as well.
    await interruptProcessingRunWait(runId, "500 Internal Server Error");
    await clearProcessingRunWait(runId);
    expect(await run(runId)).toMatchObject({ waitingFor: null, waitingSince: null, error: null });

    expect(await markProcessingRunWaiting(db, runId, "recaps_busy", "429")).toBe("began");
    expect((await run(runId)).waitingSince!.getTime()).toBeGreaterThan(firstHold!.getTime());
  });

  // Clips of one run waiting at the same moment: the old reason is read
  // from the row the statement locks, so only one reports the wait began.
  it("begins a wait once when several mark it at the same moment", async () => {
    const { runId } = await aggregatingSession();
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        markProcessingRunWaiting(db, runId, "transcription_no_model", "No model"),
      ),
    );
    expect(results.filter((result) => result === "began")).toHaveLength(1);
    expect(results.filter((result) => result === "continued")).toHaveLength(4);
  });

  it("does not wait, or check again, once the run has finished", async () => {
    const recording = await aggregatingSession();
    await failProcessingRun(recording.runId, "stopped");

    await waitProcessingRun(
      recording.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, recording.runId),
      "recaps_no_model",
      "No model",
      60,
    );

    expect(await run(recording.runId)).toMatchObject({
      status: "failed",
      waitingFor: null,
      error: "stopped",
    });
    expect(
      (await jobs(JOB_QUEUES.advanceProcessingRun)).some(
        (job) => job.id === waitingRunJobId("job-1-id"),
      ),
    ).toBe(false);
  });

  it("clears the wait when the run fails", async () => {
    const recording = await aggregatingSession();
    await waitProcessingRun(
      recording.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, recording.runId),
      "recaps_no_model",
      "No model",
      60,
    );

    await failProcessingRun(recording.runId, "Libby gave up");

    expect(await run(recording.runId)).toMatchObject({ waitingFor: null, waitingSince: null });
  });

  it("holds a world update until a model is set, keeping when it began", async () => {
    const recording = await aggregatingSession();
    await finishRun(recording.runId, "first");
    const step = steppedClock();

    const first = await waitWorldUpdate(
      recording.campaignId,
      recording.sessionId,
      "recaps_no_model",
      "No model",
    );
    expect(first).toMatchObject({ began: true, since: expect.any(Date) });
    step();
    expect(
      await waitWorldUpdate(
        recording.campaignId,
        recording.sessionId,
        "recaps_no_model",
        "No model",
      ),
    ).toMatchObject({ began: false, since: first!.since });
    const [update] = await db
      .select()
      .from(worldUpdates)
      .where(eq(worldUpdates.sessionId, recording.sessionId));
    expect(update).toMatchObject({ status: "pending", waitingFor: "recaps_no_model" });
  });

  it("keeps a run's hold time across reasons, and shows when the current reason began", async () => {
    const recording = await aggregatingSession();
    await storeAggregatedTranscript(recording.runId, artifactWrite("transcript"));
    const step = steppedClock();

    await waitProcessingRun(
      recording.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, recording.runId),
      "recaps_no_model",
      "No model",
      60,
    );
    const first = await run(recording.runId);
    expect(first.waitingReasonSince).toEqual(first.waitingSince);
    step();
    await waitProcessingRun(
      recording.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, recording.runId),
      "recaps_no_model",
      "No model",
      60,
    );
    expect(await run(recording.runId)).toMatchObject({
      waitingSince: first.waitingSince,
      waitingReasonSince: first.waitingSince,
    });
    step();
    await waitProcessingRun(
      recording.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, recording.runId),
      "recaps_busy",
      "429",
      60,
    );
    const busy = await run(recording.runId);
    expect(busy.waitingSince).toEqual(first.waitingSince);
    expect(busy.waitingReasonSince!.getTime()).toBeGreaterThan(first.waitingSince!.getTime());
    step();
    await waitProcessingRun(
      recording.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, recording.runId),
      "recaps_busy",
      "429",
      60,
    );
    expect(await run(recording.runId)).toMatchObject({
      waitingSince: first.waitingSince,
      waitingReasonSince: busy.waitingReasonSince,
    });
    // The failures page's "waiting since" is the current reason's.
    const [wait] = await listAiSettingsWaits();
    expect(wait).toMatchObject({ reason: "recaps_busy", since: busy.waitingReasonSince });

    await clearProcessingRunWait(recording.runId);
    expect(await run(recording.runId)).toMatchObject({
      waitingSince: null,
      waitingReasonSince: null,
    });
  });

  it("keeps a world update's hold time across reasons, and shows when the current reason began", async () => {
    const recording = await aggregatingSession();
    await finishRun(recording.runId, "first");
    const step = steppedClock();

    const first = await waitWorldUpdate(
      recording.campaignId,
      recording.sessionId,
      "recaps_no_model",
      "No model",
    );
    step();
    expect(
      await waitWorldUpdate(recording.campaignId, recording.sessionId, "recaps_busy", "429"),
    ).toMatchObject({ began: false, since: first!.since });
    const [update] = await db
      .select()
      .from(worldUpdates)
      .where(eq(worldUpdates.sessionId, recording.sessionId));
    expect(update!.waitingSince).toEqual(first!.since);
    expect(update!.waitingReasonSince!.getTime()).toBeGreaterThan(first!.since.getTime());
    const [wait] = await listAiSettingsWaits();
    expect(wait).toMatchObject({ stage: "world", since: update!.waitingReasonSince });
  });

  // The worker gives up on held work once it, and the provider's outage, are
  // older than AI_OUTAGE_MAX_HOLD_HOURS (heldTooLong, worker outage.ts),
  // counting from waiting_since. A llama-swap that answers 503 while it
  // swaps models and 429 at its concurrency limit moves the hold between two
  // reasons for as long as it lasts; the clock must not restart with them.
  it("keeps the give-up clock of a run and a world update that flap between two held reasons", async () => {
    const recording = await aggregatingSession();
    await storeAggregatedTranscript(recording.runId, artifactWrite("transcript"));
    const world = await aggregatingSession();
    await finishRun(world.runId, "first");
    steppedClock();
    const start = Date.now();
    const maxHoldMs = 7 * 24 * 60 * 60 * 1000;

    const reasons = ["recaps_unreachable", "recaps_busy"] as const;
    let worldSince: Date | undefined;
    for (let hour = 0; hour <= 7 * 24 + 1; hour++) {
      vi.setSystemTime(start + hour * 60 * 60 * 1000);
      const reason = reasons[hour % 2]!;
      await waitProcessingRun(
        recording.runId,
        await takeRunJob(JOB_QUEUES.advanceProcessingRun, recording.runId),
        reason,
        reason,
        60,
      );
      worldSince = (await waitWorldUpdate(world.campaignId, world.sessionId, reason, reason))!
        .since;
    }

    const held = await run(recording.runId);
    expect(held.waitingSince!.getTime()).toBe(start);
    expect(worldSince!.getTime()).toBe(start);
    // As heldTooLong reads it: older than the bound, so the worker gives up.
    expect(Date.now() - held.waitingSince!.getTime()).toBeGreaterThan(maxHoldMs);
    expect(Date.now() - worldSince!.getTime()).toBeGreaterThan(maxHoldMs);
    // Only the reason's own time follows the flapping.
    expect(held.waitingReasonSince!.getTime()).toBe(Date.now());
  });
});

describe("waiting out a provider outage", () => {
  it("holds a run and a world update for an unreachable provider, listed as outages", async () => {
    const held = await aggregatingSession();
    await storeAggregatedTranscript(held.runId, artifactWrite("transcript"));
    const done = await aggregatingSession();
    await finishRun(done.runId, "done");

    await waitProcessingRun(
      held.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, held.runId),
      "recaps_unreachable",
      "Couldn't reach Home GPU/qwen: connect ECONNREFUSED",
      30,
    );
    const world = await waitWorldUpdate(
      done.campaignId,
      done.sessionId,
      "recaps_unreachable",
      "Couldn't reach Home GPU/qwen (503)",
    );

    expect(await run(held.runId)).toMatchObject({
      status: "summarizing",
      waitingFor: "recaps_unreachable",
      waitingSince: expect.any(Date),
    });
    expect(world).toMatchObject({ began: true, since: expect.any(Date) });
    expect((await getProcessingRun(held.runId))?.waitingSince).toBeInstanceOf(Date);
    const waits = await listAiSettingsWaits();
    expect(waits.map((wait) => [wait.stage, wait.reason, wait.cause]).toSorted()).toEqual([
      ["run", "recaps_unreachable", "outage"],
      ["world", "recaps_unreachable", "outage"],
    ]);
  });

  it("tells settings waits from outages", async () => {
    const recording = await aggregatingSession();
    await waitProcessingRun(
      recording.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, recording.runId),
      "recaps_no_model",
      "No model",
      60,
    );

    expect(await listAiSettingsWaits()).toEqual([
      expect.objectContaining({ reason: "recaps_no_model", cause: "settings" }),
    ]);
  });
});

describe("waiting for a busy provider", () => {
  it("holds a run and a world update for a provider answering 429, listed as busy", async () => {
    const held = await aggregatingSession();
    await storeAggregatedTranscript(held.runId, artifactWrite("transcript"));
    const done = await aggregatingSession();
    await finishRun(done.runId, "done");

    await waitProcessingRun(
      held.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, held.runId),
      "recaps_busy",
      "Home GPU/qwen is busy (429)",
      15,
    );
    const world = await waitWorldUpdate(
      done.campaignId,
      done.sessionId,
      "recaps_busy",
      "Home GPU/qwen is busy (429)",
    );

    expect(await run(held.runId)).toMatchObject({
      status: "summarizing",
      waitingFor: "recaps_busy",
      waitingSince: expect.any(Date),
    });
    expect(world).toMatchObject({ began: true, since: expect.any(Date) });
    expect(await getSessionProgress(held.sessionId)).toMatchObject({ waitingFor: "recaps_busy" });
    const waits = await listAiSettingsWaits();
    expect(waits.map((wait) => [wait.stage, wait.reason, wait.cause]).toSorted()).toEqual([
      ["run", "recaps_busy", "busy"],
      ["world", "recaps_busy", "busy"],
    ]);
    expect(waits[0]!.detail).toBe("Home GPU/qwen is busy (429)");
  });
});

describe("reconcilePendingJobs", () => {
  it("re-queues lost transcription jobs and gives a clip without one a job", async () => {
    const recording = await startRecording();
    await recordClip(recording, "queued", 0);
    await recordClip(recording, "unqueued", 1);
    await db
      .update(sessionSegments)
      .set({ transcriptionJobId: null })
      .where(eq(sessionSegments.segmentId, "unqueued"));
    await db.execute("truncate pgboss.job");

    await reconcilePendingJobs();

    const queued = await segment(recording.sessionId, "queued");
    const unqueued = await segment(recording.sessionId, "unqueued");
    expect(unqueued!.transcriptionJobId).not.toBeNull();
    expect((await jobs(JOB_QUEUES.transcribeSegment)).map((job) => job.id).toSorted()).toEqual(
      [queued!.transcriptionJobId, unqueued!.transcriptionJobId].toSorted(),
    );
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: {
            jobId: unqueued!.transcriptionJobId,
            sessionId: recording.sessionId,
            runId: recording.runId,
            segmentId: "unqueued",
          },
        }),
      ]),
    );
  });

  it("re-queues runs in inference and runs whose success notice is unsent", async () => {
    const summarizing = await aggregatingSession();
    await storeAggregatedTranscript(summarizing.runId, artifactWrite("transcript"));
    const aggregating = await aggregatingSession();
    const notified = await aggregatingSession({ notificationChannelId: "notify-1" });
    await finishRun(notified.runId, "notified");
    const quiet = await aggregatingSession();
    await finishRun(quiet.runId, "quiet");
    const failed = await aggregatingSession();
    await failProcessingRun(failed.runId, "stopped");
    await db.execute("truncate pgboss.job");

    await reconcilePendingJobs();

    expect(
      (await jobs(JOB_QUEUES.advanceProcessingRun)).map((job) => job.data.runId).toSorted(),
    ).toEqual([summarizing.runId, aggregating.runId, notified.runId].toSorted());
  });

  it("gives a run whose job finished without moving it a job under a fresh id", async () => {
    const recording = await aggregatingSession();
    // pg-boss keeps a finished job's row, so the run's own id is taken.
    await db.execute(
      sql`update pgboss.job set state = 'completed' where id = ${recording.runId}::uuid`,
    );

    await reconcilePendingJobs();

    const queued = (await jobs(JOB_QUEUES.advanceProcessingRun)).filter(
      (job) => job.data.runId === recording.runId,
    );
    expect(queued).toHaveLength(2);
    expect(queued.find((job) => job.id !== recording.runId)?.data).toEqual({
      runId: recording.runId,
    });
  });

  it("advances a transcribing run whose clips all finished", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    await transcribeClip(recording.sessionId, "clip-1");
    await beginClosingSession(recording.sessionId, recording.runId);
    // The run reached transcribing without the barrier running, as after a
    // crash between the two.
    await db
      .update(processingRuns)
      .set({ status: "transcribing" })
      .where(eq(processingRuns.id, recording.runId));

    await reconcilePendingJobs();

    expect((await run(recording.runId)).status).toBe("aggregating");
    expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toEqual([
      expect.objectContaining({ id: recording.runId }),
    ]);
  });

  it("leaves clips of runs that are no longer active alone", async () => {
    const recording = await startRecording();
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("clip-1"));
    await recordClip(recording, "clip-2", 1);
    await failProcessingRun(recording.runId, "stopped");
    await db.execute("truncate pgboss.job");

    await reconcilePendingJobs();

    expect(await jobs(JOB_QUEUES.transcribeSegment)).toEqual([]);
    expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toEqual([]);
  });

  it("queues nothing twice when run again", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    const summarizing = await aggregatingSession();
    await storeAggregatedTranscript(summarizing.runId, artifactWrite("transcript"));

    await reconcilePendingJobs();
    const first = await jobs(JOB_QUEUES.transcribeSegment);
    await reconcilePendingJobs();

    expect(await jobs(JOB_QUEUES.transcribeSegment)).toEqual(first);
    expect(
      (await jobs(JOB_QUEUES.advanceProcessingRun)).filter(
        (job) => job.data.runId === summarizing.runId,
      ),
    ).toHaveLength(1);
  });
});

describe("races", () => {
  it("lets either completion or failure win, never both", async () => {
    const outcomes = new Set<string>();
    for (let attempt = 0; attempt < 10; attempt++) {
      const recording = await aggregatingSession();
      await storeAggregatedTranscript(recording.runId, artifactWrite(`t-${attempt}`));
      await storeRunLedger(recording.runId, artifactWrite(`l-${attempt}`));
      // With no title: a run that has one publishes its recap when it fails.
      await storeRunRecap(recording.runId, "recap", recapSections);

      const [completed] = await Promise.all([
        completeProcessingRun(recording.runId),
        failProcessingRun(recording.runId, "stopped"),
      ]);

      const { status } = await run(recording.runId);
      expect(status).toBe(completed ? "done" : "failed");
      expect(await session(recording.sessionId)).toMatchObject({ status, activeRunId: null });
      outcomes.add(status);
    }
    expect(outcomes.size).toBeGreaterThan(0);
  });

  it("does not let a run that lost the session publish over the new one", async () => {
    const recording = await aggregatingSession();
    await finishRun(recording.runId, "first");
    const runId = await startInferenceRegeneration(recording.sessionId);

    // A stale job for an old run finds nothing to do.
    expect(await completeProcessingRun(recording.runId)).toBe(false);
    expect(await completeProcessingRun(randomUUID())).toBe(false);
    expect((await session(recording.sessionId)).activeRunId).toBe(runId);
  });
});

describe("telling the /start channel about a later run", () => {
  // A session whose recording run failed in inference after its transcript
  // was published, with its failure notice posted to the channel.
  async function failedAndNotified(): Promise<RecordingFixture> {
    const recording = await aggregatingSession({ notificationChannelId: "notify-1" });
    await storeAggregatedTranscript(recording.runId, artifactWrite("first-transcript"));
    await failProcessingRun(recording.runId, "The ledger model timed out");
    await markNotificationComplete(recording.runId);
    return recording;
  }

  it("gives a regeneration the recording run's channel and says a failure notice went out", async () => {
    const recording = await failedAndNotified();

    const runId = await startInferenceRegeneration(recording.sessionId);

    expect(await run(runId)).toMatchObject({
      notificationChannelId: "notify-1",
      notificationStatus: "pending",
    });
    expect(await getProcessingRun(runId)).toMatchObject({
      notificationChannelId: "notify-1",
      failureNoticePosted: true,
    });
    expect((await getProcessingRun(recording.runId))?.failureNoticePosted).toBe(false);

    await finishRun(runId, "second");
    // Reconciliation finds the finished run's link still to post.
    await reconcilePendingJobs();
    expect(await run(runId)).toMatchObject({ status: "done", notificationStatus: "pending" });
  });

  it("gives re-transcriptions and failed-clip retries the channel too", async () => {
    const recording = await failedAndNotified();

    const retranscription = await startTranscriptRegeneration(
      recording.sessionId,
      await getAudioSegmentRefs(recording.sessionId),
    );
    expect(await run(retranscription)).toMatchObject({
      notificationChannelId: "notify-1",
      notificationStatus: "pending",
    });
    await failProcessingRun(retranscription, "whisper is down");

    const retry = await startFailedTranscriptionRetry(recording.sessionId);
    expect(await run(retry)).toMatchObject({
      notificationChannelId: "notify-1",
      notificationStatus: "pending",
    });
  });

  it("does not say a failure notice went out when it could not be posted", async () => {
    const recording = await aggregatingSession({ notificationChannelId: "notify-1" });
    await storeAggregatedTranscript(recording.runId, artifactWrite("first-transcript"));
    await failProcessingRun(recording.runId, "The ledger model timed out");
    await markNotificationFailed(recording.runId, null);

    const runId = await startInferenceRegeneration(recording.sessionId);

    expect(await getProcessingRun(runId)).toMatchObject({
      notificationChannelId: "notify-1",
      notificationStatus: "pending",
      failureNoticePosted: false,
    });
  });

  it("posts no second failure notice when a later run fails too", async () => {
    const recording = await failedAndNotified();
    const runId = await startInferenceRegeneration(recording.sessionId);

    await failProcessingRun(runId, "The ledger model timed out again");

    expect(await run(runId)).toMatchObject({
      status: "failed",
      notificationChannelId: "notify-1",
      notificationStatus: null,
    });
    expect(
      (await jobs(JOB_QUEUES.advanceProcessingRun)).filter(
        (job) => job.id === failureNoticeJobId(runId),
      ),
    ).toHaveLength(0);
  });

  it("keeps a regeneration quiet once the session's recap link was posted", async () => {
    const recording = await aggregatingSession({ notificationChannelId: "notify-1" });
    await finishRun(recording.runId, "first");
    await markNotificationComplete(recording.runId);

    const runId = await startInferenceRegeneration(recording.sessionId);

    expect(await run(runId)).toMatchObject({
      notificationChannelId: null,
      notificationStatus: null,
    });
  });

  it("lets a regeneration speak instead of a failure notice still queued", async () => {
    const recording = await aggregatingSession({ notificationChannelId: "notify-1" });
    await storeAggregatedTranscript(recording.runId, artifactWrite("first-transcript"));
    await failProcessingRun(recording.runId, "The ledger model timed out");

    const runId = await startInferenceRegeneration(recording.sessionId);

    expect((await run(recording.runId)).notificationStatus).toBeNull();
    expect(await run(runId)).toMatchObject({
      notificationChannelId: "notify-1",
      notificationStatus: "pending",
    });
  });

  it("gives the bot time to say that nobody spoke, and then says nothing more", async () => {
    const other = await aggregatingSession({ notificationChannelId: "notify-2" });
    await finishRun(other.runId, "other");
    const silent = await aggregatingSession({ notificationChannelId: "notify-1" });
    await silenceClips(silent.sessionId);
    await storeAggregatedTranscript(silent.runId, artifactWrite("empty-transcript"));
    expect(await completeProcessingRun(silent.runId)).toBe(true);
    await enqueueRecapLinkNotice(other.runId);
    await enqueueRecapLinkNotice(silent.runId);
    expect(await startsLater(silent.runId)).toBe(true);
    expect(await startsLater(other.runId)).toBe(false);

    await settleNoSpeechNotice(silent.sessionId);

    expect((await run(silent.runId)).notificationStatus).toBe("completed");
    expect((await run(other.runId)).notificationStatus).toBe("pending");
  });

  it("keeps a done session's regeneration quiet even when its recap link was refused", async () => {
    const recording = await aggregatingSession({ notificationChannelId: "notify-1" });
    await finishRun(recording.runId, "first");
    await markNotificationFailed(recording.runId, "Discord refused (403): Missing Access");

    const runId = await startInferenceRegeneration(recording.sessionId);

    expect(await run(runId)).toMatchObject({
      notificationChannelId: null,
      notificationStatus: null,
    });
  });

  it("gives a later run no channel when /start asked for none", async () => {
    const recording = await aggregatingSession();
    await storeAggregatedTranscript(recording.runId, artifactWrite("first-transcript"));
    await failProcessingRun(recording.runId, "The ledger model timed out");

    const runId = await startInferenceRegeneration(recording.sessionId);

    expect(await run(runId)).toMatchObject({
      notificationChannelId: null,
      notificationStatus: null,
    });
  });
});

async function worldUpdateOf(sessionId: string) {
  const [row] = await db.select().from(worldUpdates).where(eq(worldUpdates.sessionId, sessionId));
  return row;
}

describe("a regeneration of a session whose world update failed", () => {
  const noRecap = { epicMoments: [], openThreads: [], newFaces: [] };
  const noPages = { pages: [], possibleDuplicates: [], nameCorrections: [], epicMoments: [] };

  // A finished session whose world update gave up.
  async function failedWorldSession(): Promise<RecordingFixture> {
    const recording = await aggregatingSession();
    await finishRun(recording.runId, "first");
    await recordWorldUpdateFailure(recording.campaignId, recording.sessionId, "model fell over", 1);
    expect(await getWorldUpdateRetry(recording.sessionId)).toBe("available");
    return recording;
  }

  it("puts the world update back in the chain, read from the new ledger, and applies it", async () => {
    const recording = await failedWorldSession();

    await finishRun(await startInferenceRegeneration(recording.sessionId), "second");

    expect(await worldUpdateOf(recording.sessionId)).toMatchObject({
      status: "pending",
      attempts: 0,
      error: null,
    });
    expect(await jobs(JOB_QUEUES.updateCampaignWorld)).toMatchObject([
      { data: { campaignId: recording.campaignId } },
    ]);
    expect(await listFailedWorldUpdates()).toEqual([]);
    expect(await nextWorldStep(recording.campaignId)).toMatchObject({
      kind: "next",
      sessionId: recording.sessionId,
      ledgerArtifact: { objectKey: "artifacts/second-ledger.json" },
    });
    expect(
      await recordWorldUpdate(
        recording.campaignId,
        recording.sessionId,
        noPages,
        noRecap,
        [],
        await worldVersion(db, recording.campaignId),
      ),
    ).toBe("recorded");
    expect(await worldUpdateOf(recording.sessionId)).toMatchObject({ status: "done" });
  });

  it("does the same after a re-transcription", async () => {
    const recording = await failedWorldSession();
    const runId = await startTranscriptRegeneration(
      recording.sessionId,
      await getAudioSegmentRefs(recording.sessionId),
    );
    await transcribeClip(recording.sessionId, "clip-1");

    await finishRun(runId, "second");

    expect(await worldUpdateOf(recording.sessionId)).toMatchObject({ status: "pending" });
    expect(await nextWorldStep(recording.campaignId)).toMatchObject({
      kind: "next",
      sessionId: recording.sessionId,
      ledgerArtifact: { objectKey: "artifacts/second-ledger.json" },
    });
  });

  it("does the same after a failed-clip retry", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1", 0);
    await recordClip(recording, "clip-2", 1);
    await transcribeClip(recording.sessionId, "clip-1");
    await db
      .update(sessionSegments)
      .set({ transcriptionStatus: "failed" })
      .where(
        and(
          eq(sessionSegments.sessionId, recording.sessionId),
          eq(sessionSegments.segmentId, "clip-2"),
        ),
      );
    await beginClosingSession(recording.sessionId, recording.runId);
    await finishClosingSession(recording.sessionId, recording.runId);
    await finishRun(recording.runId, "first");
    await recordWorldUpdateFailure(recording.campaignId, recording.sessionId, "model fell over", 1);
    const runId = await startFailedTranscriptionRetry(recording.sessionId);
    await transcribeClip(recording.sessionId, "clip-2");

    await finishRun(runId, "second");

    expect(await worldUpdateOf(recording.sessionId)).toMatchObject({ status: "pending" });
    expect(await jobs(JOB_QUEUES.updateCampaignWorld)).toHaveLength(1);
  });

  it("leaves it failed when the run wrote no new ledger", async () => {
    const recording = await failedWorldSession();
    const runId = await startTranscriptRegeneration(
      recording.sessionId,
      await getAudioSegmentRefs(recording.sessionId),
    );
    await transcribeClip(recording.sessionId, "clip-1");
    await silenceClips(recording.sessionId);
    // A re-transcription that heard nothing publishes only its transcript.
    await storeAggregatedTranscript(runId, artifactWrite("empty-transcript"));
    expect(await completeProcessingRun(runId)).toBe(true);

    expect(await worldUpdateOf(recording.sessionId)).toMatchObject({ status: "failed" });
    expect(await jobs(JOB_QUEUES.updateCampaignWorld)).toEqual([]);
  });

  it("leaves it failed and listed once a later session has been applied", async () => {
    const recording = await failedWorldSession();
    const later = await laterSessionIn(recording);
    await db
      .update(sessions)
      .set({ status: "done", activeRunId: null })
      .where(eq(sessions.id, later));
    expect(
      await recordWorldUpdate(
        recording.campaignId,
        later,
        noPages,
        noRecap,
        [],
        await worldVersion(db, recording.campaignId),
      ),
    ).toBe("recorded");

    await finishRun(await startInferenceRegeneration(recording.sessionId), "second");

    expect(await worldUpdateOf(recording.sessionId)).toMatchObject({
      status: "failed",
      error: "model fell over",
    });
    expect(await listFailedWorldUpdates()).toMatchObject([
      { sessionId: recording.sessionId, retry: "later-sessions" },
    ]);
    expect(await jobs(JOB_QUEUES.updateCampaignWorld)).toEqual([]);
  });

  it("leaves a world update that did not fail as it was", async () => {
    const recording = await aggregatingSession();
    await finishRun(recording.runId, "first");
    expect(
      await recordWorldUpdate(
        recording.campaignId,
        recording.sessionId,
        noPages,
        noRecap,
        [],
        await worldVersion(db, recording.campaignId),
      ),
    ).toBe("recorded");
    const before = await worldUpdateOf(recording.sessionId);

    await finishRun(await startInferenceRegeneration(recording.sessionId), "second");

    expect(await worldUpdateOf(recording.sessionId)).toEqual(before);
    expect(await jobs(JOB_QUEUES.updateCampaignWorld)).toEqual([]);
  });

  it("queues it once when the completion is redelivered", async () => {
    const recording = await failedWorldSession();
    const runId = await startInferenceRegeneration(recording.sessionId);

    await finishRun(runId, "second");
    expect(await completeProcessingRun(runId)).toBe(false);
    // A later regeneration finds the update pending, not failed.
    await finishRun(await startInferenceRegeneration(recording.sessionId), "third");

    expect(await jobs(JOB_QUEUES.updateCampaignWorld)).toHaveLength(1);
    expect(await worldUpdateOf(recording.sessionId)).toMatchObject({
      status: "pending",
      attempts: 0,
    });
  });
});
