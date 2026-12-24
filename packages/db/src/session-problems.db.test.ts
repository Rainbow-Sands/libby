import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { updateAiBusy, type AiBusy } from "./ai-busy.ts";
import { beginAiOutage } from "./ai-outages.ts";
import { JOB_QUEUES } from "./jobs.ts";
import { db } from "./client.ts";
import {
  completeProcessingRun,
  startInferenceRegeneration,
  storeAggregatedTranscript,
  storeRunLedger,
  storeRunRecap,
  storeRunTitle,
  waitProcessingRun,
} from "./processing-runs.ts";
import type { SessionRecap } from "./session-notes.ts";
import { beginClosingSession, finishClosingSession } from "./recording.ts";
import { aiProviders, processingRuns, sessionSegments, sessions, users } from "./schema.ts";
import {
  countOpenSessionProblems,
  listHandledWorldUpdates,
  listSessionProblems,
  markWorldUpdateHandled,
  reopenWorldUpdate,
} from "./session-problems.ts";
import { createRoomRecordingSession, waitSpeakerDetection } from "./speakers.ts";
import {
  artifactWrite,
  createCampaign,
  recordClip,
  startRecording,
  transcribeClip,
  takeRunJob,
} from "./testing/fixtures.ts";
import {
  listFailedWorldUpdates,
  recordWorldUpdateFailure,
  retryWorldUpdate,
} from "./world-store.ts";

// A closed session with one clip still to transcribe, whose run and clip last
// changed three hours ago: past STUCK_PROCESSING_MS.
async function quietTranscribingSession(): Promise<{ sessionId: string; runId: string }> {
  const recording = await startRecording();
  await recordClip(recording, "clip-1");
  await beginClosingSession(recording.sessionId, recording.runId);
  await finishClosingSession(recording.sessionId, recording.runId);
  const longAgo = sql`now() - interval '3 hours'`;
  await db
    .update(processingRuns)
    .set({ updatedAt: longAgo })
    .where(eq(processingRuns.id, recording.runId));
  await db
    .update(sessionSegments)
    .set({ updatedAt: longAgo })
    .where(eq(sessionSegments.sessionId, recording.sessionId));
  return recording;
}

async function holdRun(
  runId: string,
  reason: "transcription_unreachable" | "transcription_busy" | "recaps_no_model",
) {
  // As waitSegmentTranscription and waitProcessingRun leave it, but keeping
  // the old activity time, so only the wait tells it from a stuck run.
  await db
    .update(processingRuns)
    .set({ waitingFor: reason, waitingSince: sql`now() - interval '3 hours'` })
    .where(eq(processingRuns.id, runId));
}

async function outage(name: string, jobs: ("transcription" | "recaps")[] = ["transcription"]) {
  const [provider] = await db
    .insert(aiProviders)
    .values({ name, kind: "openai-compatible", baseUrl: `http://${name}.local/v1` })
    .returning({ id: aiProviders.id });
  for (const job of jobs) {
    await beginAiOutage({
      providerId: provider!.id,
      job,
      baseUrl: `http://${name}.local/v1`,
      error: "connect ECONNREFUSED",
      startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      nextProbeAt: new Date(Date.now() + 60_000),
    });
  }
}

// A provider answering 429s: past a single strike when `held`, last turned
// away `minutesAgo` minutes ago with its hold and turns long past then.
async function busy(name: string, options: { held: boolean; minutesAgo?: number }) {
  const [provider] = await db
    .insert(aiProviders)
    .values({ name, kind: "openai-compatible", baseUrl: `http://${name}.local/v1` })
    .returning({ id: aiProviders.id });
  const at = new Date(Date.now() - (options.minutesAgo ?? 0) * 60_000);
  const row: AiBusy = {
    providerId: provider!.id,
    job: "transcription",
    baseUrl: `http://${name}.local/v1`,
    error: "429 Too Many Requests",
    strikes: options.held ? 2 : 1,
    holds: options.held ? 1 : 0,
    lastRejectedAt: at,
    heldSince: options.held ? at : null,
    busyUntil: options.held ? new Date(at.getTime() + 15_000) : null,
    releaseAt: null,
    queuedUntil: null,
  };
  await updateAiBusy(provider!.id, "transcription", () => ({ next: row, result: null }));
}

const recapSections = {
  version: 1,
  sections: {},
  stats: { durationSeconds: 60, speakers: [] },
} as unknown as SessionRecap;

describe("session problems and the failures badge", () => {
  it("lists a quiet regeneration of a finished session as stuck", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    await transcribeClip(recording.sessionId, "clip-1");
    await beginClosingSession(recording.sessionId, recording.runId);
    await finishClosingSession(recording.sessionId, recording.runId);
    await storeAggregatedTranscript(recording.runId, artifactWrite("transcript"));
    await storeRunLedger(recording.runId, artifactWrite("ledger"));
    await storeRunRecap(recording.runId, "recap", recapSections);
    await storeRunTitle(recording.runId, "title");
    await completeProcessingRun(recording.runId);
    const runId = await startInferenceRegeneration(recording.sessionId);
    await db
      .update(processingRuns)
      .set({ updatedAt: sql`now() - interval '3 hours'` })
      .where(eq(processingRuns.id, runId));

    // The session stays done while the regeneration runs.
    expect((await listSessionProblems()).map((p) => [p.kind, p.runId, p.sessionStatus])).toEqual([
      ["stuck", runId, "done"],
    ]);
    expect((await listSessionProblems())[0]).toMatchObject({ hasTranscript: true, hasRecap: true });
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it("lists a run that went quiet without a hold as stuck", async () => {
    const quiet = await quietTranscribingSession();

    expect((await listSessionProblems()).map((p) => [p.kind, p.sessionId])).toEqual([
      ["stuck", quiet.sessionId],
    ]);
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it("lists a room recording as stuck only once no speaker-detection job is left", async () => {
    const campaignId = await createCampaign();
    const runId = await createRoomRecordingSession({
      id: "room-1",
      campaignId,
      startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      recordingObjectKey: "uploads/room-1.ogg",
      expectedSpeakers: 4,
    });
    await db
      .update(processingRuns)
      .set({ updatedAt: sql`now() - interval '3 hours'` })
      .where(eq(processingRuns.id, runId));
    // Its detection job is still queued: a long recording waiting its turn.
    expect(await listSessionProblems()).toEqual([]);
    expect(await countOpenSessionProblems()).toBe(0);

    // The job finished without moving the run on.
    await db.execute(
      sql`update pgboss.job set state = 'completed', completed_on = now() where data->>'runId' = ${runId}`,
    );
    expect(
      (await listSessionProblems()).map((p) => [p.kind, p.runId, p.step, p.sessionStatus]),
    ).toEqual([["stuck", runId, "detecting", "detecting"]]);
    expect(await countOpenSessionProblems()).toBe(1);
  });

  // Held once, then its delayed job lost: nothing will wake it, so it is
  // stuck, and counted once, as stuck rather than also as a settings hold.
  it("lists a room recording held for the settings whose job was lost as stuck, once", async () => {
    const campaignId = await createCampaign();
    const runId = await createRoomRecordingSession({
      id: "room-held",
      campaignId,
      startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      recordingObjectKey: "uploads/room-held.ogg",
      expectedSpeakers: 4,
    });
    await waitSpeakerDetection(
      { sessionId: "room-held", runId },
      await takeRunJob(JOB_QUEUES.detectSpeakers, runId),
      "diarization_refused",
      "401 Unauthorized",
      300,
    );
    await db
      .update(processingRuns)
      .set({ updatedAt: sql`now() - interval '3 hours'` })
      .where(eq(processingRuns.id, runId));
    // Its first job finished into the hold; the hold's delayed job waits.
    await db.execute(
      sql`update pgboss.job set state = 'completed', completed_on = now()
        where data->>'runId' = ${runId} and start_after <= now()`,
    );
    expect(await listSessionProblems()).toEqual([]);
    expect(await countOpenSessionProblems()).toBe(1);

    await db.execute(
      sql`update pgboss.job set state = 'failed', completed_on = now() where data->>'runId' = ${runId}`,
    );
    expect((await listSessionProblems()).map((p) => [p.kind, p.runId, p.step])).toEqual([
      ["stuck", runId, "detecting"],
    ]);
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it("lists a run held for a busy provider whose jobs were lost as stuck", async () => {
    const quiet = await quietTranscribingSession();
    await holdRun(quiet.runId, "transcription_busy");
    expect(await listSessionProblems()).toEqual([]);
    await db.execute(
      sql`update pgboss.job set state = 'failed', completed_on = now() where data->>'runId' = ${quiet.runId}`,
    );
    expect((await listSessionProblems()).map((p) => [p.kind, p.runId, p.step])).toEqual([
      ["stuck", quiet.runId, "transcribing"],
    ]);
  });

  it("never calls a run held through an outage stuck, and counts the outage once", async () => {
    const first = await quietTranscribingSession();
    const second = await quietTranscribingSession();
    await holdRun(first.runId, "transcription_unreachable");
    await holdRun(second.runId, "transcription_unreachable");
    expect(await listSessionProblems()).toEqual([]);
    expect(await countOpenSessionProblems()).toBe(0);

    await outage("gpu");
    // One outage, however many sessions it holds.
    expect(await countOpenSessionProblems()).toBe(1);
    await outage("cloud");
    expect(await countOpenSessionProblems()).toBe(2);
    // A provider down for two jobs is two outages, one per job.
    await outage("harbour", ["transcription", "recaps"]);
    expect(await countOpenSessionProblems()).toBe(4);
  });

  it("never calls a run held for a busy provider stuck, and counts the busy provider once", async () => {
    const first = await quietTranscribingSession();
    const second = await quietTranscribingSession();
    await holdRun(first.runId, "transcription_busy");
    await holdRun(second.runId, "transcription_busy");
    expect(await listSessionProblems()).toEqual([]);

    // A single strike holds nothing, and a row nothing has touched for ten
    // minutes is stale (the worker drops it on the next request).
    await busy("strike", { held: false });
    await busy("stale", { held: true, minutesAgo: 11 });
    expect(await countOpenSessionProblems()).toBe(0);

    await busy("gpu", { held: true });
    // One busy provider, however many sessions it holds, beside an outage.
    expect(await countOpenSessionProblems()).toBe(1);
    await outage("cloud");
    expect(await countOpenSessionProblems()).toBe(2);
  });

  it("counts each session held for the AI settings beside an outage", async () => {
    const outageHeld = await quietTranscribingSession();
    await holdRun(outageHeld.runId, "transcription_unreachable");
    await outage("gpu");
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    await transcribeClip(recording.sessionId, "clip-1");
    await beginClosingSession(recording.sessionId, recording.runId);
    await finishClosingSession(recording.sessionId, recording.runId);
    await waitProcessingRun(
      recording.runId,
      await takeRunJob(JOB_QUEUES.advanceProcessingRun, recording.runId),
      "recaps_no_model",
      "No model",
      60,
    );

    expect(await listSessionProblems()).toEqual([]);
    // The settings hold and the outage, once each.
    expect(await countOpenSessionProblems()).toBe(2);
  });

  it("counts a failed world update until it is marked handled, and again once it fails anew", async () => {
    const recording = await startRecording();
    await db
      .update(sessions)
      .set({ status: "done", activeRunId: null })
      .where(eq(sessions.id, recording.sessionId));
    await db.insert(users).values({ id: "1000", username: "Mira", isAdmin: true });
    await recordWorldUpdateFailure(recording.campaignId, recording.sessionId, "model fell over", 1);

    expect((await listFailedWorldUpdates()).map((update) => update.sessionId)).toEqual([
      recording.sessionId,
    ]);
    expect(await listSessionProblems()).toEqual([]);
    expect(await countOpenSessionProblems()).toBe(1);

    await markWorldUpdateHandled(recording.sessionId, "1000");
    // Marking it twice keeps the first.
    await markWorldUpdateHandled(recording.sessionId, "1000");
    expect(await listHandledWorldUpdates()).toEqual([
      { sessionId: recording.sessionId, handledAt: expect.any(Date), handledBy: "Mira" },
    ]);
    expect(await countOpenSessionProblems()).toBe(0);

    await reopenWorldUpdate(recording.sessionId);
    expect(await countOpenSessionProblems()).toBe(1);
    await markWorldUpdateHandled(recording.sessionId, "1000");

    // A retry that fails again is a new failure, open until marked again.
    expect((await retryWorldUpdate(recording.sessionId)).kind).toBe("queued");
    expect(await countOpenSessionProblems()).toBe(0);
    await recordWorldUpdateFailure(recording.campaignId, recording.sessionId, "fell over again", 1);
    expect(await listHandledWorldUpdates()).toEqual([]);
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it("marks nothing handled for a world update that hasn't failed", async () => {
    const recording = await startRecording();
    await db.insert(users).values({ id: "1000", username: "Mira", isAdmin: true });
    await markWorldUpdateHandled(recording.sessionId, "1000");
    expect(await listHandledWorldUpdates()).toEqual([]);
  });
});
