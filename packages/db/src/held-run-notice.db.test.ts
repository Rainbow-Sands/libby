import { eq, sql, type SQL } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { JOB_QUEUES } from "./jobs.ts";
import { db } from "./client.ts";
import { getCampaignDetail, getSessionDetail, getSessionProgress } from "./queries.ts";
import {
  completeProcessingRun,
  startInferenceRegeneration,
  storeAggregatedTranscript,
  storeRunLedger,
  storeRunRecap,
  storeRunTitle,
} from "./processing-runs.ts";
import {
  beginClosingSession,
  finishClosingSession,
  recordRecordingHeartbeat,
  registerRecordingSegment,
} from "./recording.ts";
import { processingRuns, sessionSegments, sessions, users } from "./schema.ts";
import type { SessionRecap } from "./session-notes.ts";
import {
  countOpenSessionProblems,
  listSessionProblems,
  markSessionProblemHandled,
} from "./session-problems.ts";
import { restartStuckRun } from "./stuck-runs.ts";
import {
  completeSpeakerDetection,
  createRoomRecordingSession,
  waitSpeakerDetection,
} from "./speakers.ts";
import { LostHoldMemo, lostHolds, runsWithoutLiveJob } from "./stuck-run-check.ts";
import {
  artifactWrite,
  clipRef,
  createCampaign,
  jobs,
  recordClip,
  startRecording,
  transcribeClip,
  takeRunJob,
} from "./testing/fixtures.ts";

// What players and DMs are told about a held session, on every path that
// tells them: the campaign page's list (getCampaignDetail), the session page
// (getSessionDetail) and its status stream (getSessionProgress). A held run
// whose job was lost is stuck, as /admin/failures says, so none of them may
// still say Libby will pick it back up.

const threeHoursAgo = sql`now() - interval '3 hours'`;

// A closed session with one clip still to transcribe, held for the AI
// settings, whose run and clip last changed three hours ago (past
// STUCK_PROCESSING_MS). Its clip's transcription job is still queued.
async function quietHeldSession() {
  const recording = await startRecording();
  await recordClip(recording, "clip-1");
  await beginClosingSession(recording.sessionId, recording.runId);
  await finishClosingSession(recording.sessionId, recording.runId);
  await db
    .update(processingRuns)
    .set({
      waitingFor: "transcription_no_model",
      waitingSince: threeHoursAgo,
      updatedAt: threeHoursAgo,
    })
    .where(eq(processingRuns.id, recording.runId));
  await db
    .update(sessionSegments)
    .set({ updatedAt: threeHoursAgo })
    .where(eq(sessionSegments.sessionId, recording.sessionId));
  return recording;
}

// Fails the run's jobs, and forgets what the shared memo knew about them, as
// a minute passing would.
async function loseJobs(runId: string, options: { forget: boolean } = { forget: true }) {
  await db.execute(
    sql`update pgboss.job set state = 'failed', completed_on = now() where data->>'runId' = ${runId}`,
  );
  if (options.forget) lostHolds.clear();
}

// The hold each surface reports for the session.
async function holds(session: { sessionId: string; campaignId: string }) {
  const campaign = await getCampaignDetail(session.campaignId);
  return {
    list: campaign?.sessions.find((row) => row.id === session.sessionId)?.waitingFor,
    page: (await getSessionDetail(session.sessionId))?.waitingFor,
    stream: (await getSessionProgress(session.sessionId))?.waitingFor,
  };
}

// Whether each surface says Libby stopped partway through the session.
async function stalls(session: { sessionId: string; campaignId: string }) {
  const campaign = await getCampaignDetail(session.campaignId);
  return {
    list: campaign?.sessions.find((row) => row.id === session.sessionId)?.stalled,
    page: (await getSessionDetail(session.sessionId))?.stalled,
    stream: (await getSessionProgress(session.sessionId))?.stalled,
  };
}

const everywhere = (value: boolean) => ({ list: value, page: value, stream: value });

const stuckRuns = async () =>
  (await listSessionProblems()).filter((p) => p.kind === "stuck").map((p) => p.runId);

const recapSections = {
  version: 1,
  sections: {},
  stats: { durationSeconds: 60, speakers: [] },
} as unknown as SessionRecap;

describe("the hold players and DMs see", () => {
  it("keeps a held run with a live job on hold everywhere", async () => {
    const held = await quietHeldSession();

    expect(await holds(held)).toEqual({
      list: "transcription_no_model",
      page: "transcription_no_model",
      stream: "transcription_no_model",
    });
    expect(await stalls(held)).toEqual(everywhere(false));
    expect(await stuckRuns()).toEqual([]);
  });

  it("drops the hold everywhere once the held run's job is lost, as the failures page lists it stuck", async () => {
    const held = await quietHeldSession();
    await loseJobs(held.runId);

    expect(await holds(held)).toEqual({ list: null, page: null, stream: null });

    expect(await stalls(held)).toEqual(everywhere(true));
    expect(await stuckRuns()).toEqual([held.runId]);
  });

  it("keeps a recent hold on hold while its job is lost, as the failures page doesn't list it yet", async () => {
    const held = await quietHeldSession();
    await loseJobs(held.runId);
    await db
      .update(processingRuns)
      .set({ updatedAt: sql`now()` })
      .where(eq(processingRuns.id, held.runId));

    expect(await holds(held)).toEqual({
      list: "transcription_no_model",
      page: "transcription_no_model",
      stream: "transcription_no_model",
    });
    expect(await stuckRuns()).toEqual([]);
  });

  it("tells each session in a campaign list apart", async () => {
    const lost = await quietHeldSession();
    await loseJobs(lost.runId);
    const live = await quietHeldSession();

    expect((await holds(lost)).list).toBeNull();
    expect((await holds(live)).list).toBe("transcription_no_model");
  });

  it("drops the hold of a held regeneration of a finished session whose job is lost", async () => {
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
      .set({ waitingFor: "recaps_busy", waitingSince: threeHoursAgo, updatedAt: threeHoursAgo })
      .where(eq(processingRuns.id, runId));
    const session = { sessionId: recording.sessionId, campaignId: recording.campaignId };

    expect(await holds(session)).toEqual({
      list: "recaps_busy",
      page: "recaps_busy",
      stream: "recaps_busy",
    });

    await loseJobs(runId);
    expect(await holds(session)).toEqual({ list: null, page: null, stream: null });
    expect(await stalls(session)).toEqual(everywhere(true));
    // Still a regeneration of a done session: the page shows its step.
    expect((await getSessionProgress(recording.sessionId))?.regeneration?.step).toBe("summarizing");
    expect(await stuckRuns()).toEqual([runId]);
  });

  it("drops the hold of a room recording held finding its speakers once its detection job is lost", async () => {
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
      .set({ updatedAt: threeHoursAgo })
      .where(eq(processingRuns.id, runId));
    const session = { sessionId: "room-held", campaignId };

    expect((await holds(session)).stream).toBe("diarization_refused");
    await loseJobs(runId);
    expect(await holds(session)).toEqual({ list: null, page: null, stream: null });
    expect(await stalls(session)).toEqual(everywhere(true));
    expect(await stuckRuns()).toEqual([runId]);
  });

  it("reads the job table once a minute at most per run, whoever asks", async () => {
    const held = await quietHeldSession();
    const memo = new LostHoldMemo(60_000);
    const start = Date.now();

    expect(await memo.lost([held.runId], start)).toEqual(new Set());
    await loseJobs(held.runId);
    // Within the minute it still has the first answer.
    expect(await memo.lost([held.runId], start + 30_000)).toEqual(new Set());
    expect(await memo.lost([held.runId], start + 60_000)).toEqual(new Set([held.runId]));
  });

  it("shares one answer between the pages and the stream for a minute", async () => {
    const held = await quietHeldSession();
    expect((await holds(held)).page).toBe("transcription_no_model");

    // The pages asked a moment ago, so they keep that answer for now.
    await loseJobs(held.runId, { forget: false });
    expect(await holds(held)).toEqual({
      list: "transcription_no_model",
      page: "transcription_no_model",
      stream: "transcription_no_model",
    });

    lostHolds.clear();
    expect(await holds(held)).toEqual({ list: null, page: null, stream: null });
    expect(await stalls(held)).toEqual(everywhere(true));
  });
});

// A closed session with one clip still to transcribe, with no hold.
async function closedSession() {
  const recording = await startRecording();
  await recordClip(recording, "clip-1");
  await beginClosingSession(recording.sessionId, recording.runId);
  await finishClosingSession(recording.sessionId, recording.runId);
  return recording;
}

async function quiet(recording: { sessionId: string; runId: string }) {
  await db
    .update(processingRuns)
    .set({ updatedAt: threeHoursAgo })
    .where(eq(processingRuns.id, recording.runId));
  await db
    .update(sessionSegments)
    .set({ updatedAt: threeHoursAgo })
    .where(eq(sessionSegments.sessionId, recording.sessionId));
}

// A room recording whose voices were found: three clips, one per speaker.
async function detectedRoom(id: string) {
  const campaignId = await createCampaign();
  const runId = await createRoomRecordingSession({
    id,
    campaignId,
    startedAt: new Date(Date.now() - 4 * 60 * 60 * 1000),
    recordingObjectKey: `uploads/${id}.ogg`,
    expectedSpeakers: 3,
  });
  const start = Date.now() - 4 * 60 * 60 * 1000;
  const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
  const speakers = [1, 2, 3].map((n) => ({
    label: `speaker:${n}`,
    position: n,
    talkSeconds: 10,
    turns: [[n * 10, n * 10 + 9]] as [number, number][],
    samples: [],
    embedding: null,
  }));
  const clips = [1, 2, 3].map((n) => ({
    segmentId: `turn-0000${n}`,
    audioObjectKey: `audio/${id}-${n}.ogg`,
    timestamp: at(n * 10),
    endedAt: at(n * 10 + 9),
    label: `speaker:${n}`,
    username: `Speaker ${n}`,
  }));
  expect(await completeSpeakerDetection(id, runId, speakers, clips)).toBe(true);
  return { sessionId: id, runId, campaignId };
}

describe("a stalled session players and DMs see", () => {
  it("says a moving run has not stalled", async () => {
    const recording = await closedSession();
    expect(await stalls(recording)).toEqual(everywhere(false));
    expect(await stuckRuns()).toEqual([]);
  });

  it("says a run that went quiet without a hold has stalled, as the failures page lists it stuck", async () => {
    const recording = await closedSession();
    await quiet(recording);
    // No hold: nothing but a lost job explains the quiet, so its queued clip
    // job doesn't count, as on the failures page.
    expect(await stalls(recording)).toEqual(everywhere(true));
    expect(await holds(recording)).toEqual({ list: null, page: null, stream: null });
    expect(await stuckRuns()).toEqual([recording.runId]);
  });

  it("says it moves again once a clip is transcribed", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    await recordClip(recording, "clip-2", 1);
    await beginClosingSession(recording.sessionId, recording.runId);
    await finishClosingSession(recording.sessionId, recording.runId);
    await quiet(recording);
    expect((await stalls(recording)).page).toBe(true);

    await transcribeClip(recording.sessionId, "clip-2");
    expect(await stalls(recording)).toEqual(everywhere(false));
    expect(await stuckRuns()).toEqual([]);
  });

  it("says a session still closing long after it started has stalled", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    await beginClosingSession(recording.sessionId, recording.runId);
    expect(await stalls(recording)).toEqual(everywhere(false));

    await db
      .update(sessions)
      .set({ startedAt: sql`now() - interval '13 hours'` })
      .where(eq(sessions.id, recording.sessionId));
    expect(await stalls(recording)).toEqual(everywhere(true));
    expect(await stuckRuns()).toEqual([recording.runId]);
  });

  it("keeps a long recording the bot still beats for recording, however long it runs", async () => {
    const recording = await startRecording();
    await db
      .update(sessions)
      .set({ startedAt: sql`now() - interval '13 hours'` })
      .where(eq(sessions.id, recording.sessionId));
    // No clip for hours (a long break), but the bot is in voice.
    expect(await recordRecordingHeartbeat(recording.sessionId, recording.runId)).toBe(true);
    expect(await stalls(recording)).toEqual(everywhere(false));
    expect(await stuckRuns()).toEqual([]);
  });

  it("says a recording with no clip and no heartbeat for half an hour has stalled", async () => {
    const recording = await startRecording();
    await db
      .update(sessions)
      .set({ startedAt: sql`now() - interval '29 minutes'` })
      .where(eq(sessions.id, recording.sessionId));
    expect(await stalls(recording)).toEqual(everywhere(false));

    await db
      .update(sessions)
      .set({ startedAt: sql`now() - interval '31 minutes'` })
      .where(eq(sessions.id, recording.sessionId));
    expect(await stalls(recording)).toEqual(everywhere(true));
    expect(await stuckRuns()).toEqual([recording.runId]);
    const [problem] = await listSessionProblems();
    expect([problem?.step, problem?.sessionStatus]).toEqual(["recording", "recording"]);
  });

  it("judges a recording by its last clip and heartbeat, not its start", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    await db
      .update(sessions)
      .set({
        startedAt: sql`now() - interval '5 hours'`,
        lastHeartbeatAt: sql`now() - interval '40 minutes'`,
      })
      .where(eq(sessions.id, recording.sessionId));
    // The clip was registered just now: the bot heard someone.
    expect(await stalls(recording)).toEqual(everywhere(false));

    await db
      .update(sessionSegments)
      .set({ createdAt: sql`now() - interval '35 minutes'`, updatedAt: sql`now()` })
      .where(eq(sessionSegments.sessionId, recording.sessionId));
    // Transcribing a clip later (updated_at) is no sign the bot is alive.
    expect(await stalls(recording)).toEqual(everywhere(true));
    const [problem] = await listSessionProblems();
    // Listed from the last sign of life: the clip, newer than the heartbeat.
    expect(Date.now() - problem!.at.getTime()).toBeGreaterThan(34 * 60_000);
    expect(Date.now() - problem!.at.getTime()).toBeLessThan(36 * 60_000);
  });

  it("shows a later stall again after an admin marked an earlier one handled", async () => {
    const recording = await startRecording();
    const stall = () =>
      db
        .update(sessions)
        .set({
          startedAt: sql`now() - interval '3 hours'`,
          lastHeartbeatAt: sql`now() - interval '2 hours'`,
        })
        .where(eq(sessions.id, recording.sessionId));
    await stall();
    await db.insert(users).values({ id: "1000", username: "Mira", isAdmin: true });
    await markSessionProblemHandled(recording.runId, "stuck", "1000");
    expect(await countOpenSessionProblems()).toBe(0);

    // The bot comes back, then is lost again.
    expect(await recordRecordingHeartbeat(recording.sessionId, recording.runId)).toBe(true);
    await stall();
    expect(await stuckRuns()).toEqual([recording.runId]);
    expect((await listSessionProblems())[0]?.handledAt).toBeNull();
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it("goes back to recording by itself when audio or a heartbeat arrives again", async () => {
    const recording = await startRecording();
    const stall = () =>
      db
        .update(sessions)
        .set({
          startedAt: sql`now() - interval '3 hours'`,
          lastHeartbeatAt: sql`now() - interval '2 hours'`,
        })
        .where(eq(sessions.id, recording.sessionId));
    await stall();
    expect(await stalls(recording)).toEqual(everywhere(true));

    // The bot came back (recovery rejoined voice) and beats again.
    expect(await recordRecordingHeartbeat(recording.sessionId, recording.runId)).toBe(true);
    expect(await stalls(recording)).toEqual(everywhere(false));
    expect(await stuckRuns()).toEqual([]);

    // Or someone speaks: the new clip is registered when it starts.
    await stall();
    expect((await stalls(recording)).page).toBe(true);
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("clip-late"));
    expect(await stalls(recording)).toEqual(everywhere(false));
    expect(await stuckRuns()).toEqual([]);
  });

  it("says a quiet regeneration of a finished session has stalled", async () => {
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
    expect((await getSessionDetail(recording.sessionId))?.stalled).toBe(false);

    await db
      .update(processingRuns)
      .set({ updatedAt: threeHoursAgo })
      .where(eq(processingRuns.id, runId));
    const detail = await getSessionDetail(recording.sessionId);
    expect([detail?.status, detail?.regeneration?.step, detail?.stalled]).toEqual([
      "done",
      "summarizing",
      true,
    ]);
    expect((await getSessionProgress(recording.sessionId))?.stalled).toBe(true);
    expect(await stuckRuns()).toEqual([runId]);
  });

  it("says a room recording finding speakers has stalled only once its detection job is gone", async () => {
    const campaignId = await createCampaign();
    const runId = await createRoomRecordingSession({
      id: "room-quiet",
      campaignId,
      startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      recordingObjectKey: "uploads/room-quiet.ogg",
      expectedSpeakers: 4,
    });
    await db
      .update(processingRuns)
      .set({ updatedAt: threeHoursAgo })
      .where(eq(processingRuns.id, runId));
    const session = { sessionId: "room-quiet", campaignId };
    // A long recording waiting its turn: its detection job is still queued.
    expect(await stalls(session)).toEqual(everywhere(false));

    await loseJobs(runId);
    expect(await stalls(session)).toEqual(everywhere(true));
    expect(await stuckRuns()).toEqual([runId]);
  });

  // A held run's job being sent again: the job running now (active, its
  // worker beating) and the delayed one that wakes the hold next (created,
  // starting later). Either keeps the run alive, as on the failures page.
  it("counts an active job with a fresh heartbeat beside a delayed one as live", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    await recordClip(recording, "clip-2", 1);
    await beginClosingSession(recording.sessionId, recording.runId);
    await finishClosingSession(recording.sessionId, recording.runId);
    await quiet(recording);
    await db
      .update(processingRuns)
      .set({ waitingFor: "transcription_busy", waitingSince: threeHoursAgo })
      .where(eq(processingRuns.id, recording.runId));
    const [first, second] = (await jobs("transcribe-segment")).filter(
      (job) => job.data.runId === recording.runId,
    );
    const running = (heartbeat: SQL) => sql`update pgboss.job set state = 'active',
      started_on = now() - interval '10 minutes', heartbeat_on = ${heartbeat},
      heartbeat_seconds = 60 where id = ${first!.id}`;
    await db.execute(running(sql`now()`));
    await db.execute(
      sql`update pgboss.job set start_after = now() + interval '5 minutes' where id = ${second!.id}`,
    );

    expect(await runsWithoutLiveJob([recording.runId])).toEqual(new Set());
    expect(await stalls(recording)).toEqual(everywhere(false));
    expect(await stuckRuns()).toEqual([]);

    // Its worker stopped beating, but the delayed job still wakes the hold.
    await db.execute(running(sql`now() - interval '10 minutes'`));
    lostHolds.clear();
    expect(await stalls(recording)).toEqual(everywhere(false));
    expect(await stuckRuns()).toEqual([]);

    // With the delayed job gone too, nothing will.
    await db.execute(
      sql`update pgboss.job set state = 'cancelled', completed_on = now() where id = ${second!.id}`,
    );
    lostHolds.clear();
    expect(await stalls(recording)).toEqual(everywhere(true));
    expect(await stuckRuns()).toEqual([recording.runId]);
  });

  it("answers readers asking at once alike, from one lookup in flight", async () => {
    const held = await quietHeldSession();
    const memo = new LostHoldMemo();
    const [a, b] = await Promise.all([memo.lost([held.runId]), memo.lost([held.runId])]);
    expect([a, b]).toEqual([new Set(), new Set()]);
  });

  // An admin's "Restart this step" touches the run, so players see the step
  // again at once, without waiting on the shared memo's minute.
  it("clears right after the run is restarted, held or not", async () => {
    const plain = await closedSession();
    await quiet(plain);
    await loseJobs(plain.runId, { forget: false });
    const held = await quietHeldSession();
    await loseJobs(held.runId, { forget: false });
    // The pages asked before the restart, so the memo holds the lost answer.
    expect(await stalls(plain)).toEqual(everywhere(true));
    expect(await stalls(held)).toEqual(everywhere(true));

    for (const problem of await listSessionProblems()) {
      expect(await restartStuckRun(problem.runId, problem.at.getTime())).toMatchObject({
        kind: "restarted",
      });
    }
    expect(await stalls(plain)).toEqual(everywhere(false));
    expect(await stalls(held)).toEqual(everywhere(false));
    expect(await stuckRuns()).toEqual([]);
    // The held run keeps its wait, so it reads as on hold again.
    expect((await holds(held)).page).toBe("transcription_no_model");
  });

  // Players taking hours over Who's who: every clip is transcribed and the
  // barrier holds the run, with no job, until the voices are named.
  it("says a room recording waiting on Who's who has not stalled, however long it waits", async () => {
    const room = await detectedRoom("room-names");
    for (const n of [1, 2, 3]) await transcribeClip(room.sessionId, `turn-0000${n}`);
    await quiet(room);
    await loseJobs(room.runId);

    expect((await getSessionDetail(room.sessionId))?.status).toBe("transcribing");
    expect(await stalls(room)).toEqual(everywhere(false));
    expect(await stuckRuns()).toEqual([]);
  });

  it("says a room recording with clips still to transcribe has stalled once quiet", async () => {
    const room = await detectedRoom("room-clips");
    await transcribeClip(room.sessionId, "turn-00001");
    await quiet(room);
    await loseJobs(room.runId);

    expect(await stalls(room)).toEqual(everywhere(true));
    expect(await stuckRuns()).toEqual([room.runId]);
  });
});
