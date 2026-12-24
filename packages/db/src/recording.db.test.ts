import { setTimeout as pause } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db, isDataError } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import { failureNoticeJobId } from "./processing-state.ts";
import {
  beginClosingSession,
  finishClosingSession,
  getAudioSegmentsForRecovery,
  getSegmentAudioStatuses,
  getDeletedSessionIds,
  getRecoverableSessionsForGuild,
  createRecordingSession,
  getClosedSessionDirs,
  getSessionPeople,
  getClipStarts,
  isRecordingOpen,
  isRecordedElsewhere,
  RecordingAlreadyOpenError,
  RecordingIdUsedError,
  removeEmptyRecording,
  saveRecordingChannel,
  markSegmentAudioFailed,
  markSegmentDiscarded,
  recordRecordingHeartbeat,
  markSegmentReady,
  LATE_CLIP_MESSAGE,
  registerLateSegments,
  registerRecordingSegment,
  SessionNotRecordingError,
  removeRecordedSegments,
} from "./recording.ts";
import {
  clipEnd,
  clipRef,
  createCampaign,
  jobs,
  recordClip,
  run,
  segment,
  session,
  startRecording,
  transcribeClip,
  transcriptOf,
} from "./testing/fixtures.ts";
import {
  completeSegmentTranscription,
  countFailedTranscriptions,
  getFailedSessionClips,
  failSegmentTranscription,
  getTranscriptGaps,
  getTranscriptGapSummary,
  startFailedTranscriptionRetry,
} from "./transcription.ts";
import { listSessionProblems } from "./session-problems.ts";
import {
  forgetUsedObjects,
  listOrphanedAudioObjects,
  listOrphanedObjects,
} from "./orphaned-objects.ts";
import { deleteSession } from "./session-deletion.ts";
import { campaignMembers, sessionSegments, users } from "./schema.ts";

async function orphans() {
  return (await listOrphanedObjects()).map(({ kind, bucket, objectKey }) => ({
    kind,
    bucket,
    objectKey,
  }));
}

async function closeSession(sessionId: string, runId: string) {
  await beginClosingSession(sessionId, runId);
  await finishClosingSession(sessionId, runId);
}

const input = (id: string, campaignId: string, guildId = "guild-1") => ({
  id,
  campaignId,
  guildId,
  channelId: "channel-1",
  sessionDir: `/media/${id}`,
});

describe("starting a recording", () => {
  it("opens one of several started at once, and tells the others why not", async () => {
    const campaignId = await createCampaign();
    const starts = await Promise.allSettled(
      ["a", "b", "c", "d"].map((id) => createRecordingSession(input(id, campaignId))),
    );
    const refused = starts.flatMap((start) => (start.status === "rejected" ? [start.reason] : []));
    expect(refused).toHaveLength(3);
    for (const reason of refused) expect(reason).toBeInstanceOf(RecordingAlreadyOpenError);
    expect(await getRecoverableSessionsForGuild("guild-1")).toHaveLength(1);
  });

  it("opens one while earlier ones are still closing, which each finish by themselves", async () => {
    const campaignId = await createCampaign();
    const runs = new Map<string, string>();
    for (const id of ["a", "b"]) {
      runs.set(id, await createRecordingSession(input(id, campaignId)));
      await beginClosingSession(id, runs.get(id)!);
    }
    await createRecordingSession(input("c", campaignId));
    await expect(createRecordingSession(input("d", campaignId))).rejects.toBeInstanceOf(
      RecordingAlreadyOpenError,
    );
    await finishClosingSession("a", runs.get("a")!);
    const open = await getRecoverableSessionsForGuild("guild-1");
    expect(open.map(({ id, status }) => [id, status]).toSorted()).toEqual([
      ["b", "closing"],
      ["c", "recording"],
    ]);
  });

  it("doesn't take another conflict for an open recording", async () => {
    const campaignId = await createCampaign();
    await createRecordingSession(input("a", campaignId));
    const again = createRecordingSession(input("a", campaignId, "guild-2"));
    await expect(again).rejects.toBeInstanceOf(RecordingIdUsedError);
  });

  it("says that a session exists already though the server records another one", async () => {
    const campaignId = await createCampaign();
    const runId = await createRecordingSession(input("a", campaignId));
    await beginClosingSession("a", runId);
    await createRecordingSession(input("b", campaignId));
    await expect(createRecordingSession(input("a", campaignId))).rejects.toBeInstanceOf(
      RecordingIdUsedError,
    );
  });

  it("closes only the session of the run it is asked to close", async () => {
    const { sessionId, runId } = await startRecording({ guildId: "guild-1" });
    const otherRun = "00000000-0000-4000-8000-000000000001";
    await closeSession(sessionId, otherRun);
    expect((await session(sessionId)).status).toBe("recording");
    expect((await run(runId)).status).toBe("recording");
  });
});

describe("recording a clip", () => {
  it("queues its transcription in the transaction that saves its audio", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");

    const clip = await segment(recording.sessionId, "clip-1");
    expect(clip).toMatchObject({
      audioStatus: "ready",
      transcriptionStatus: "pending",
      transcriptionRunId: recording.runId,
      endedAt: clipEnd(0),
    });
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toEqual([
      expect.objectContaining({
        id: clip!.transcriptionJobId,
        data: {
          jobId: clip!.transcriptionJobId,
          sessionId: recording.sessionId,
          runId: recording.runId,
          segmentId: "clip-1",
        },
      }),
    ]);
  });

  it("queues nothing more when the save is repeated", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    const before = await segment(recording.sessionId, "clip-1");

    await markSegmentReady(recording.sessionId, recording.runId, "clip-1");

    expect((await segment(recording.sessionId, "clip-1"))!.transcriptionJobId).toBe(
      before!.transcriptionJobId,
    );
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toHaveLength(1);
  });

  it("refuses a clip once the session is closing and registers nothing", async () => {
    const recording = await startRecording();
    await beginClosingSession(recording.sessionId, recording.runId);

    await expect(
      registerRecordingSegment(recording.sessionId, recording.runId, clipRef("late")),
    ).rejects.toThrow("no longer accepting");
    expect(await segment(recording.sessionId, "late")).toBeUndefined();
  });

  it("refuses a clip for a run that is no longer the session's", async () => {
    const recording = await startRecording();
    await expect(
      registerRecordingSegment(recording.sessionId, crypto.randomUUID(), clipRef("stray")),
    ).rejects.toThrow("no longer accepting");
  });

  it("never discards a clip that was already saved", async () => {
    const recording = await startRecording();
    await recordClip(recording, "saved");
    // Another caller found its file gone, because the clip had just been saved.
    await markSegmentDiscarded(recording.sessionId, recording.runId, "saved", "no file");
    expect(await segment(recording.sessionId, "saved")).toMatchObject({
      audioStatus: "ready",
      transcriptionStatus: "pending",
    });
  });

  it("keeps a discarded clip out of the barrier", async () => {
    const recording = await startRecording();
    await recordClip(recording, "kept");
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("noise", 1));
    await markSegmentDiscarded(recording.sessionId, recording.runId, "noise", "too short");
    await transcribeClip(recording.sessionId, "kept");

    await closeSession(recording.sessionId, recording.runId);

    expect((await run(recording.runId)).status).toBe("aggregating");
  });
});

describe("a clip whose upload failed", () => {
  it("can still be saved while the session records, and is then queued", async () => {
    const recording = await startRecording();
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("clip-1"));
    await markSegmentAudioFailed(recording.sessionId, recording.runId, "clip-1", "S3 down");
    expect(await segment(recording.sessionId, "clip-1")).toMatchObject({
      audioStatus: "failed",
      transcriptionStatus: "failed",
      error: "S3 down",
    });

    await markSegmentReady(recording.sessionId, recording.runId, "clip-1", clipEnd(0));

    expect(await segment(recording.sessionId, "clip-1")).toMatchObject({
      audioStatus: "ready",
      transcriptionStatus: "pending",
      error: null,
    });
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toHaveLength(1);
  });

  it("can still be saved while the session is closing", async () => {
    const recording = await startRecording();
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("clip-1"));
    await markSegmentAudioFailed(recording.sessionId, recording.runId, "clip-1", "S3 down");
    await beginClosingSession(recording.sessionId, recording.runId);

    await markSegmentReady(recording.sessionId, recording.runId, "clip-1");

    expect((await segment(recording.sessionId, "clip-1"))!.audioStatus).toBe("ready");
  });

  it("is kept as a failed clip once the transcript is being made", async () => {
    const recording = await startRecording();
    await recordClip(recording, "kept");
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("lost", 1));
    await markSegmentAudioFailed(recording.sessionId, recording.runId, "lost", "S3 down");
    await transcribeClip(recording.sessionId, "kept");
    await closeSession(recording.sessionId, recording.runId);
    expect((await run(recording.runId)).status).toBe("aggregating");

    expect(await markSegmentReady(recording.sessionId, recording.runId, "lost", clipEnd(1))).toBe(
      "saved",
    );

    // Its audio is saved, so "Transcribe failed clips" can pick it up later.
    expect(await segment(recording.sessionId, "lost")).toMatchObject({
      audioStatus: "ready",
      transcriptionStatus: "failed",
      transcriptionRunId: recording.runId,
      transcriptionJobId: null,
      error: LATE_CLIP_MESSAGE,
      endedAt: clipEnd(1),
    });
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toHaveLength(1);
    expect(await orphans()).toEqual([]);
  });

  it("joins the transcription while the session's run is still transcribing", async () => {
    const recording = await startRecording();
    await recordClip(recording, "slow");
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("late", 1));
    await markSegmentAudioFailed(recording.sessionId, recording.runId, "late", "S3 down");
    await closeSession(recording.sessionId, recording.runId);
    expect((await run(recording.runId)).status).toBe("transcribing");

    expect(await markSegmentReady(recording.sessionId, recording.runId, "late")).toBe("queued");
    await transcribeClip(recording.sessionId, "slow");

    // The barrier waits for the late clip, then moves on with it.
    expect((await run(recording.runId)).status).toBe("transcribing");
    await transcribeClip(recording.sessionId, "late");
    expect((await run(recording.runId)).status).toBe("aggregating");
    expect(await getTranscriptGaps(recording.sessionId, recording.runId)).toEqual([]);
  });

  it("is kept for the DM to transcribe once the session failed", async () => {
    const recording = await startRecording();
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("late"));
    await markSegmentAudioFailed(recording.sessionId, recording.runId, "late", "S3 down");
    await closeSession(recording.sessionId, recording.runId);
    expect((await run(recording.runId)).status).toBe("failed");
    expect(await countFailedTranscriptions(recording.sessionId)).toBe(0);
    const clips = {
      retryable: 0,
      late: 0,
      transcribed: 0,
      silent: 0,
      unsplit: 0,
      unsaved: 1,
      gone: 0,
      empty: 0,
      unread: 0,
      read: 0,
      start: "waiting",
    };
    expect(await getFailedSessionClips(recording.sessionId)).toEqual(clips);
    expect(await listSessionProblems()).toMatchObject([{ lostClips: 1, lateClips: 0 }]);

    expect(await markSegmentReady(recording.sessionId, recording.runId, "late")).toBe("saved");

    expect(await countFailedTranscriptions(recording.sessionId)).toBe(1);
    expect(await getFailedSessionClips(recording.sessionId)).toEqual({
      ...clips,
      retryable: 1,
      late: 1,
      unsaved: 0,
      read: 1,
      start: "soon",
    });
    expect(await listSessionProblems()).toMatchObject([
      { lostClips: 0, failedClips: 1, lateClips: 1, lateClipStart: "soon" },
    ]);
    const retryRunId = await startFailedTranscriptionRetry(recording.sessionId);
    // Once a run has tried it, it is an ordinary failed clip.
    expect((await getFailedSessionClips(recording.sessionId)).late).toBe(0);
    expect(await segment(recording.sessionId, "late")).toMatchObject({
      transcriptionRunId: retryRunId,
      transcriptionStatus: "pending",
    });
  });

  it("waits for a retry that is starting, and joins it", async () => {
    const recording = await startRecording();
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("late"));
    await markSegmentAudioFailed(recording.sessionId, recording.runId, "late", "S3 down");
    await closeSession(recording.sessionId, recording.runId);
    expect((await run(recording.runId)).status).toBe("failed");

    // A retry holds the session row while it starts its run.
    const retryRunId = crypto.randomUUID();
    let commit!: () => void;
    const committed = new Promise<void>((resolve) => (commit = resolve));
    let started!: () => void;
    const starting = new Promise<void>((resolve) => (started = resolve));
    const retry = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from sessions where id = ${recording.sessionId} for update`);
      await tx.execute(sql`insert into processing_runs (id, session_id, kind, status)
        values (${retryRunId}, ${recording.sessionId}, 'retranscription', 'transcribing')`);
      await tx.execute(sql`update sessions set active_run_id = ${retryRunId}, status = 'transcribing'
        where id = ${recording.sessionId}`);
      started();
      await committed;
    });
    await starting;
    const late = markSegmentReady(recording.sessionId, recording.runId, "late");
    await new Promise((resolve) => setTimeout(resolve, 200));
    commit();
    await retry;

    expect(await late).toBe("queued");
    expect(await segment(recording.sessionId, "late")).toMatchObject({
      transcriptionRunId: retryRunId,
      transcriptionStatus: "pending",
    });
  });

  it("never deadlocks with a writer that holds the run and then updates the session", async () => {
    const recording = await startRecording();
    await recordClip(recording, "slow");
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("late", 1));
    await markSegmentAudioFailed(recording.sessionId, recording.runId, "late", "S3 down");
    await closeSession(recording.sessionId, recording.runId);

    // As failRun, storeAggregatedTranscript and completeProcessingRun do:
    // the run FOR UPDATE, then a plain update of the session.
    let proceed!: () => void;
    const go = new Promise<void>((resolve) => (proceed = resolve));
    let locked!: () => void;
    const runLocked = new Promise<void>((resolve) => (locked = resolve));
    const writer = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from processing_runs where id = ${recording.runId} for update`);
      locked();
      await go;
      await tx.execute(
        sql`update sessions set title = 'Into the Mirrorways' where id = ${recording.sessionId}`,
      );
    });
    await runLocked;
    const late = markSegmentReady(recording.sessionId, recording.runId, "late");
    await new Promise((resolve) => setTimeout(resolve, 200));
    proceed();

    await expect(writer).resolves.toBeUndefined();
    expect(await late).toBe("queued");
  });

  it("joins a later run that is transcribing the session", async () => {
    const recording = await startRecording();
    await recordClip(recording, "garbled");
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("late", 1));
    await markSegmentAudioFailed(recording.sessionId, recording.runId, "late", "S3 down");
    const garbled = await segment(recording.sessionId, "garbled");
    await failSegmentTranscription(
      garbled!.transcriptionJobId!,
      recording.runId,
      recording.sessionId,
      "garbled",
      "Whisper gave up",
    );
    await closeSession(recording.sessionId, recording.runId);
    expect((await run(recording.runId)).status).toBe("failed");
    const retryRunId = await startFailedTranscriptionRetry(recording.sessionId);

    expect(await markSegmentReady(recording.sessionId, recording.runId, "late")).toBe("queued");

    expect(await segment(recording.sessionId, "late")).toMatchObject({
      audioStatus: "ready",
      transcriptionRunId: retryRunId,
      transcriptionStatus: "pending",
    });
    await transcribeClip(recording.sessionId, "garbled");
    expect((await run(retryRunId)).status).toBe("transcribing");
    await transcribeClip(recording.sessionId, "late");
    expect((await run(retryRunId)).status).toBe("aggregating");
  });

  it("never discards a clip that was already saved", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");

    await markSegmentDiscarded(recording.sessionId, recording.runId, "clip-1", "no file");

    expect((await segment(recording.sessionId, "clip-1"))!.audioStatus).toBe("ready");
  });

  it("doesn't count failing again as progress of its run", async () => {
    const recording = await startRecording();
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("clip-1"));
    await markSegmentAudioFailed(recording.sessionId, recording.runId, "clip-1", "S3 down");
    const first = await segment(recording.sessionId, "clip-1");

    await markSegmentAudioFailed(recording.sessionId, recording.runId, "clip-1", "S3 still down");

    const again = await segment(recording.sessionId, "clip-1");
    expect(again!.error).toBe("S3 still down");
    expect(again!.updatedAt).toEqual(first!.updatedAt);
  });

  it("never undoes a clip that was already saved", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");

    await markSegmentAudioFailed(recording.sessionId, recording.runId, "clip-1", "late failure");

    expect(await segment(recording.sessionId, "clip-1")).toMatchObject({
      audioStatus: "ready",
      transcriptionStatus: "pending",
      error: null,
    });
  });
});

const late = (id: string, timestamp: string) => ({ ...clipRef(id), timestamp });
const before = () => new Date(Date.now() - 60_000).toISOString();
const ACCEPTED = { refused: [], unusable: [] };
const after = () => new Date(Date.now() + 60_000).toISOString();

const refusal = (sessionId: string, runId: string) =>
  registerRecordingSegment(sessionId, runId, clipRef("new")).catch((error: unknown) => error);

describe("a clip recorded while the database was down", () => {
  it("is registered once however often it is tried, even after the session closed", async () => {
    const recording = await startRecording();
    const register = () =>
      registerRecordingSegment(recording.sessionId, recording.runId, clipRef("retried"));
    await register();
    await register();
    // The answer to the first try was lost and the session closed since.
    await beginClosingSession(recording.sessionId, recording.runId);
    await register();
    expect((await segment(recording.sessionId, "retried"))!.audioStatus).toBe("recording");
    await expect(
      registerRecordingSegment(recording.sessionId, recording.runId, clipRef("new")),
    ).rejects.toBeInstanceOf(SessionNotRecordingError);
  });

  it("is refused with whether its session is there and has ended", async () => {
    const { sessionId, runId } = await startRecording();
    expect(await refusal("missing", runId)).toMatchObject({ ended: false });
    expect(await refusal(sessionId, crypto.randomUUID())).toMatchObject({ ended: false });
    await beginClosingSession(sessionId, runId);
    expect(await refusal(sessionId, runId)).toMatchObject({ ended: true });
    await finishClosingSession(sessionId, runId);
    expect(await refusal(sessionId, runId)).toMatchObject({ ended: true });
    await db.execute(sql`delete from sessions where id = ${sessionId}`);
    expect(await refusal(sessionId, runId)).toMatchObject({ ended: false });
  });

  it.each(["recording", "closing"])("is registered while the session is %s", async (status) => {
    const recording = await startRecording();
    if (status === "closing") await beginClosingSession(recording.sessionId, recording.runId);

    const refs = [{ ...late("a", before()), endedAt: clipEnd(1) }, late("b", before())];
    expect(await registerLateSegments(recording.sessionId, recording.runId, refs)).toEqual(
      ACCEPTED,
    );
    expect(await registerLateSegments(recording.sessionId, recording.runId, refs)).toEqual(
      ACCEPTED,
    );

    expect(await segment(recording.sessionId, "a")).toMatchObject({
      audioStatus: "recording",
      endedAt: clipEnd(1),
      transcriptionRunId: recording.runId,
      username: "Libby",
    });
    expect(await markSegmentReady(recording.sessionId, recording.runId, "a")).toBe("queued");
  });

  it("joins the transcription when the session closed but still transcribes", async () => {
    const recording = await startRecording();
    await recordClip(recording, "slow");
    await closeSession(recording.sessionId, recording.runId);

    const refs = [late("late", before())];
    expect(await registerLateSegments(recording.sessionId, recording.runId, refs)).toEqual(
      ACCEPTED,
    );
    await transcribeClip(recording.sessionId, "slow");
    // The barrier waits for its audio.
    expect((await run(recording.runId)).status).toBe("transcribing");
    expect(await markSegmentReady(recording.sessionId, recording.runId, "late")).toBe("queued");
    await transcribeClip(recording.sessionId, "late");
    expect((await run(recording.runId)).status).toBe("aggregating");
  });

  it("is kept as a clip to transcribe later once the transcript is being made", async () => {
    const recording = await startRecording();
    await recordClip(recording, "heard");
    await transcribeClip(recording.sessionId, "heard");
    await closeSession(recording.sessionId, recording.runId);
    expect((await run(recording.runId)).status).toBe("aggregating");

    const refs = [late("late", before())];
    expect(await registerLateSegments(recording.sessionId, recording.runId, refs)).toEqual(
      ACCEPTED,
    );
    // A gap until its audio is saved, so it never holds a later run.
    expect(await segment(recording.sessionId, "late")).toMatchObject({
      audioStatus: "failed",
      transcriptionStatus: "failed",
    });
    expect(await markSegmentReady(recording.sessionId, recording.runId, "late")).toBe("saved");
    expect(await segment(recording.sessionId, "late")).toMatchObject({
      audioStatus: "ready",
      transcriptionStatus: "failed",
      error: LATE_CLIP_MESSAGE,
    });
  });

  // A clock was set: the bot takes no clip once it has ended a recording.
  it("is kept though it seems to have begun after the bot ended the session", async () => {
    const recording = await startRecording();
    await recordClip(recording, "slow");
    await closeSession(recording.sessionId, recording.runId);

    const refs = [late("in-time", before()), late("clock-set-back", after())];
    expect(await registerLateSegments(recording.sessionId, recording.runId, refs)).toEqual(
      ACCEPTED,
    );
    // Else a run that is stuck would seem to go on until then.
    const { updatedAt } = (await segment(recording.sessionId, "clock-set-back"))!;
    expect(updatedAt.getTime()).toBeLessThanOrEqual(Date.now());
    for (const { segmentId } of refs) {
      expect(await markSegmentReady(recording.sessionId, recording.runId, segmentId)).toBe(
        "queued",
      );
    }
  });

  it("is refused once its session was deleted, but not when the session is merely unknown", async () => {
    const recording = await startRecording();
    const refs = [late("late", before())];
    await db.execute(
      sql`update sessions set status = 'done', active_run_id = null where id = ${recording.sessionId}`,
    );
    await deleteSession(recording.campaignId, recording.sessionId, "dm", []);
    expect(await registerLateSegments(recording.sessionId, recording.runId, refs)).toEqual({
      refused: ["late"],
      unusable: [],
    });
    // The wrong database, or a new one: nobody may delete audio over that.
    await expect(registerLateSegments("elsewhere", recording.runId, refs)).rejects.toThrow(
      "not in this database",
    );
    expect(await getDeletedSessionIds([recording.sessionId, "elsewhere"])).toEqual([
      recording.sessionId,
    ]);
  });

  it("has no place in a session that never had its run", async () => {
    const recording = await startRecording();
    const other = await startRecording();
    const refs = [late("late", before())];
    for (const runId of [other.runId, crypto.randomUUID()]) {
      expect(await registerLateSegments(recording.sessionId, runId, refs)).toEqual({
        refused: [],
        unusable: ["late"],
      });
    }
  });

  it("fails with a data error when Postgres rejects its details", async () => {
    const recording = await startRecording();
    const bad = { ...late("bad", before()), username: "nul\u0000" };
    const failure = await registerLateSegments(recording.sessionId, recording.runId, [
      late("good", before()),
      bad,
    ]).catch((error: unknown) => error);
    expect(isDataError(failure)).toBe(true);
    expect(isDataError(new Error("connection refused"))).toBe(false);
    expect(await segment(recording.sessionId, "good")).toBeUndefined();
  });

  it("never deadlocks with a writer that holds the run and then updates the session", async () => {
    const recording = await startRecording();
    await beginClosingSession(recording.sessionId, recording.runId);
    let proceed!: () => void;
    const go = new Promise<void>((resolve) => (proceed = resolve));
    let locked!: () => void;
    const runLocked = new Promise<void>((resolve) => (locked = resolve));
    // As finishClosingSession and stopLostRecording do.
    const writer = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from processing_runs where id = ${recording.runId} for update`);
      locked();
      await go;
      await tx.execute(sql`update processing_runs set status = 'aggregating'
        where id = ${recording.runId}`);
      await tx.execute(sql`update sessions set status = 'transcribing', ended_at = now()
        where id = ${recording.sessionId}`);
    });
    await runLocked;
    const registering = registerLateSegments(recording.sessionId, recording.runId, [
      late("late", before()),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    proceed();

    await expect(writer).resolves.toBeUndefined();
    expect(await registering).toEqual(ACCEPTED);
    // It waited for the close, and saw it.
    expect((await segment(recording.sessionId, "late"))!.audioStatus).toBe("failed");
  });

  it("is registered whole on either side of a concurrent close", async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const recording = await startRecording();
      await recordClip(recording, "slow");
      await beginClosingSession(recording.sessionId, recording.runId);
      const [answer] = await Promise.all([
        registerLateSegments(recording.sessionId, recording.runId, [late("late", before())]),
        finishClosingSession(recording.sessionId, recording.runId),
      ]);
      expect(answer).toEqual(ACCEPTED);
      expect(await markSegmentReady(recording.sessionId, recording.runId, "late")).toBe("queued");
      await transcribeClip(recording.sessionId, "slow");
      expect((await run(recording.runId)).status).toBe("transcribing");
    }
  });
});

describe("a clip refused for good", () => {
  it("lists a discarded clip's upload for removal each time it is refused", async () => {
    const recording = await startRecording();
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("noise"));
    await markSegmentDiscarded(recording.sessionId, recording.runId, "noise", "too short");

    expect(await markSegmentReady(recording.sessionId, recording.runId, "noise")).toBe("refused");
    expect(await markSegmentReady(recording.sessionId, recording.runId, "noise")).toBe("refused");

    expect((await segment(recording.sessionId, "noise"))!.audioStatus).toBe("discarded");
    // The sweep may be about to forget an earlier entry, so each adds its own.
    const upload = { kind: "audio", bucket: null, objectKey: "audio/noise.ogg" };
    expect(await orphans()).toEqual([upload, upload]);
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toEqual([]);
  });

  it("refuses a clip whose row is gone, listing nothing", async () => {
    const recording = await startRecording();

    expect(await markSegmentReady(recording.sessionId, recording.runId, "unknown")).toBe("refused");

    expect(await orphans()).toEqual([]);
  });

  it("never refuses a clip that was already saved, even under another run", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");

    expect(await markSegmentReady(recording.sessionId, crypto.randomUUID(), "clip-1")).toBe(
      "saved",
    );
    expect(await orphans()).toEqual([]);
  });
});

describe("closing a session", () => {
  it("moves on to aggregation with lost audio as gaps", async () => {
    const recording = await startRecording();
    await recordClip(recording, "kept", 0);
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("lost", 1));
    await markSegmentAudioFailed(
      recording.sessionId,
      recording.runId,
      "lost",
      "S3 down",
      clipEnd(1),
    );
    await transcribeClip(recording.sessionId, "kept");

    await closeSession(recording.sessionId, recording.runId);

    expect(await session(recording.sessionId)).toMatchObject({
      status: "transcribing",
      activeRunId: recording.runId,
    });
    expect((await session(recording.sessionId)).endedAt).toBeInstanceOf(Date);
    expect((await run(recording.runId)).status).toBe("aggregating");
    expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toEqual([
      expect.objectContaining({ id: recording.runId, data: { runId: recording.runId } }),
    ]);
    expect(await getTranscriptGaps(recording.sessionId, recording.runId)).toEqual([
      expect.objectContaining({ segmentId: "lost", reason: "audio_missing", end: clipEnd(1) }),
    ]);
    expect(await getTranscriptGapSummary(recording.sessionId)).toEqual({
      clips: 1,
      seconds: 30,
      unknownLength: 0,
      goneTracks: [],
      breakingTracks: 0,
      transcribed: 0,
      transcribedLength: { seconds: 0, unknownLength: 0 },
      notFound: 0,
      expired: 0,
      late: 0,
      unread: 0,
    });
  });

  it("waits for clips still being transcribed", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");

    await closeSession(recording.sessionId, recording.runId);

    expect((await run(recording.runId)).status).toBe("transcribing");
    expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toEqual([]);
  });

  it("waits for a clip whose audio is still being saved, and a lost one then releases it", async () => {
    const recording = await startRecording();
    await recordClip(recording, "kept");
    await transcribeClip(recording.sessionId, "kept");
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("open", 1));

    await closeSession(recording.sessionId, recording.runId);
    expect((await run(recording.runId)).status).toBe("transcribing");

    await markSegmentAudioFailed(recording.sessionId, recording.runId, "open", "file vanished");
    expect((await run(recording.runId)).status).toBe("aggregating");
  });

  it("ends when the recording stopped, not when the database heard of it", async () => {
    const recording = await startRecording();
    const stoppedAt = new Date(Date.now() - 2 * 60 * 60_000);
    await beginClosingSession(recording.sessionId, recording.runId);
    await finishClosingSession(recording.sessionId, recording.runId, stoppedAt);
    expect((await session(recording.sessionId)).endedAt).toEqual(stoppedAt);
  });

  it("fails the run, and queues one notice, when every clip was lost", async () => {
    const recording = await startRecording({ notificationChannelId: "notify-1" });
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("lost"));
    await markSegmentAudioFailed(recording.sessionId, recording.runId, "lost", "S3 down");

    await closeSession(recording.sessionId, recording.runId);
    // A repeated close changes nothing.
    await finishClosingSession(recording.sessionId, recording.runId);

    expect(await run(recording.runId)).toMatchObject({
      status: "failed",
      error: "No clip could be transcribed",
    });
    expect(await session(recording.sessionId)).toMatchObject({
      status: "failed",
      activeRunId: null,
    });
    expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toEqual([
      expect.objectContaining({ id: failureNoticeJobId(recording.runId) }),
    ]);
  });

  it("is open only while it records under that run, and asking leaves no sign of life", async () => {
    const { sessionId, runId } = await startRecording();
    const { runId: otherRunId } = await startRecording({ guildId: "guild-2" });
    expect(await isRecordingOpen(sessionId, runId)).toBe(true);
    expect((await session(sessionId)).lastHeartbeatAt).toBeNull();
    expect(await isRecordingOpen(sessionId, otherRunId)).toBe(false);
    expect(await isRecordingOpen("no-such-session", runId)).toBe(false);

    await beginClosingSession(sessionId, runId);
    expect(await isRecordingOpen(sessionId, runId)).toBe(false);
  });

  it("saves the channel she was moved to while it records, without a sign of life", async () => {
    const { sessionId, runId } = await startRecording();
    const { runId: otherRunId } = await startRecording({ guildId: "guild-2" });
    await saveRecordingChannel(sessionId, runId, "voice-2");
    expect(await session(sessionId)).toMatchObject({ channelId: "voice-2", lastHeartbeatAt: null });
    await saveRecordingChannel(sessionId, otherRunId, "voice-3");
    await beginClosingSession(sessionId, runId);
    await saveRecordingChannel(sessionId, runId, "voice-3");
    expect((await session(sessionId)).channelId).toBe("voice-2");
  });

  it("only closes a session that is recording under that run", async () => {
    const recording = await startRecording();
    await beginClosingSession(recording.sessionId, crypto.randomUUID());
    expect((await session(recording.sessionId)).status).toBe("recording");

    // Finishing without beginning leaves the session recording.
    await finishClosingSession(recording.sessionId, recording.runId);
    expect((await session(recording.sessionId)).status).toBe("recording");
  });
});

const clipTimes = () =>
  db
    .select({
      id: sessionSegments.segmentId,
      at: sessionSegments.recordedAt,
      end: sessionSegments.endedAt,
    })
    .from(sessionSegments)
    .orderBy(sessionSegments.segmentId);

describe("recovery after a crash", () => {
  it("finds a guild's closed sessions, with the disk they were recorded on", async () => {
    const guildId = "guild-1";
    const { sessionId, runId } = await startRecording({ guildId });
    const disk = "0b8f1a52-6f0e-4d7c-9a3b-2f1c5d6e7a80";
    await db.execute(sql`update sessions set recordings_disk = ${disk} where id = ${sessionId}`);
    expect(await getClosedSessionDirs(guildId, [sessionId])).toEqual([]);
    await beginClosingSession(sessionId, runId);
    await finishClosingSession(sessionId, runId);
    expect(await getClosedSessionDirs(guildId, [sessionId])).toEqual([
      { id: sessionId, sessionDir: expect.any(String), recordingsDisk: disk },
    ]);
  });

  it("knows a session's people: everyone heard, and the campaign's members", async () => {
    const recording = await startRecording();
    expect(await getSessionPeople(recording.sessionId)).toEqual({
      userIds: [],
      lastClipAt: null,
      recordingsDisk: null,
    });
    const disk = "0b8f1a52-6f0e-4d7c-9a3b-2f1c5d6e7a80";
    await db.execute(sql`update sessions set recordings_disk = ${disk}
      where id = ${recording.sessionId}`);

    await db.insert(users).values([
      { id: "quiet-player", username: "quiet" },
      { id: "elsewhere", username: "elsewhere" },
    ]);
    await db.insert(campaignMembers).values([
      { campaignId: recording.campaignId, userId: "quiet-player" },
      { campaignId: await createCampaign(), userId: "elsewhere" },
    ]);
    const { sessionId, runId } = recording;
    await registerRecordingSegment(sessionId, runId, { ...clipRef("late", 7), userId: "guest" });
    await registerRecordingSegment(sessionId, runId, clipRef("early", 2));
    await registerRecordingSegment(sessionId, runId, clipRef("again", 3));

    const people = await getSessionPeople(sessionId);
    expect(people.userIds.toSorted()).toEqual(["guest", "quiet-player", "user-1"]);
    expect(people.lastClipAt).toEqual(new Date(clipRef("late", 7).timestamp));
    expect(people.recordingsDisk).toBe(disk);

    // Someone heard only in the bot's own clips isn't one of them yet, also when
    // the clip began while the database was asked.
    const own = new Set<string>();
    const asked = getSessionPeople(sessionId, own);
    own.add("late");
    const earlier = await asked;
    expect(earlier.userIds.toSorted()).toEqual(["quiet-player", "user-1"]);

    // Nor is a stranger, though the recording went on until then.
    const strangers = new Map([
      ["late", "guest"],
      ["again", "user-1"],
    ]);
    const heard = await getSessionPeople(sessionId, new Set(), strangers);
    expect(heard.userIds.toSorted()).toEqual(["quiet-player", "user-1"]);
    expect(heard.lastClipAt).toEqual(people.lastClipAt);
  });

  it("says who began each clip of a session, and when, whatever became of it", async () => {
    const { sessionId, runId } = await startRecording();
    await recordClip(await startRecording({ guildId: "guild-2" }), "elsewhere", 1);
    await registerRecordingSegment(sessionId, runId, { ...clipRef("open", 7), userId: "guest" });
    await registerRecordingSegment(sessionId, runId, clipRef("noise", 2));
    await markSegmentDiscarded(sessionId, runId, "noise");
    const starts = await getClipStarts(sessionId);
    expect(starts.toSorted((a, b) => a.segmentId.localeCompare(b.segmentId))).toEqual([
      { segmentId: "noise", userId: "user-1", recordedAt: clipRef("noise", 2).timestamp },
      { segmentId: "open", userId: "guest", recordedAt: clipRef("open", 7).timestamp },
    ]);
  });

  it("finds the guild's recording and closing sessions with their clips", async () => {
    const recording = await startRecording({ guildId: "guild-1" });
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("open"));
    await recordClip(recording, "saved", 1);
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("noise", 2));
    await markSegmentDiscarded(recording.sessionId, recording.runId, "noise");
    const other = await startRecording({ guildId: "guild-2" });
    await closeSession(other.sessionId, other.runId);

    expect(await getRecoverableSessionsForGuild("guild-2")).toEqual([]);
    const voiceLostAt = new Date("2026-06-01T20:00:00Z");
    await recordRecordingHeartbeat(recording.sessionId, recording.runId, { voiceLostAt });
    expect(await getRecoverableSessionsForGuild("guild-1")).toEqual([
      expect.objectContaining({
        id: recording.sessionId,
        runId: recording.runId,
        campaignName: "The Mirrorways",
        status: "recording",
        voiceLostAt,
      }),
    ]);
    expect(await getRecoverableSessionsForGuild("guild-2")).toEqual([]);

    // Saved late, it moves no clip that is stored already.
    const startedAt = new Date("2026-06-01T19:00:00Z");
    const unmoved = await clipTimes();
    expect(unmoved).not.toEqual([]);
    await recordRecordingHeartbeat(recording.sessionId, recording.runId, { startedAt });
    await recordRecordingHeartbeat(recording.sessionId, recording.runId);
    expect(await getRecoverableSessionsForGuild("guild-1")).toEqual([
      expect.objectContaining({ startedAt, voiceLostAt }),
    ]);
    expect(await clipTimes()).toEqual(unmoved);

    const clips = await getAudioSegmentsForRecovery(recording.sessionId);
    expect(clips.map((clip) => [clip.segmentId, clip.audioStatus]).toSorted()).toEqual([
      ["open", "recording"],
      ["saved", "ready"],
    ]);
    // Each says which disk it was recorded on.
    expect(clips.map((clip) => clip.recordingsDisk)).toEqual([null, null]);
    const disk = "0b8f1a52-6f0e-4d7c-9a3b-2f1c5d6e7a80";
    await db.execute(sql`update sessions set recordings_disk = ${disk}
      where id = ${recording.sessionId}`);
    const again = await getAudioSegmentsForRecovery(recording.sessionId);
    expect(again.map((clip) => clip.recordingsDisk)).toEqual([disk, disk]);
  });

  it("allows only one open recording per guild", async () => {
    await startRecording({ guildId: "guild-1" });
    await expect(startRecording({ guildId: "guild-1" })).rejects.toThrow();
  });
});

describe("removing clips that should not have been recorded", () => {
  it("discards them in every state, with their transcript and audio, and no others", async () => {
    const recording = await startRecording();
    const { sessionId, runId } = recording;
    for (const id of ["kept", "queued", "heard"]) await recordClip(recording, id);
    await transcribeClip(sessionId, "heard");
    await registerRecordingSegment(sessionId, runId, clipRef("open"));

    const keys = await removeRecordedSegments(
      sessionId,
      [clipRef("queued"), clipRef("heard"), clipRef("open")],
      "stranger",
    );

    expect(keys.toSorted()).toEqual(["audio/heard.ogg", "audio/open.ogg", "audio/queued.ogg"]);
    for (const id of ["queued", "heard", "open"]) {
      expect(await segment(sessionId, id)).toMatchObject({
        audioStatus: "discarded",
        transcriptionStatus: null,
        transcriptionJobId: null,
        transcript: null,
        error: "stranger",
      });
    }
    expect((await segment(sessionId, "kept"))!.audioStatus).toBe("ready");
    expect((await orphans()).map(({ objectKey }) => objectKey).toSorted()).toEqual(keys.toSorted());
    // An upload that was still running is refused.
    expect(await markSegmentReady(sessionId, runId, "open")).toBe("refused");
    // Tried again, it changes nothing.
    await removeRecordedSegments(
      sessionId,
      [clipRef("queued"), clipRef("heard"), clipRef("open")],
      "stranger",
    );
    const listed = (await orphans()).map(({ objectKey }) => objectKey);
    expect([...new Set(listed)].toSorted()).toEqual(keys.toSorted());

    await transcribeClip(sessionId, "kept");
    await closeSession(sessionId, runId);
    expect((await run(runId)).status).toBe("aggregating");
  });

  it("has their audio removed though the sweep is dropping an older entry", async () => {
    const recording = await startRecording();
    const { sessionId, runId } = recording;
    const objectKey = `sessions/${sessionId}/activations/stranger.ogg`;
    await registerRecordingSegment(sessionId, runId, {
      ...clipRef("stranger"),
      audioObjectKey: objectKey,
    });
    await markSegmentReady(sessionId, runId, "stranger");
    await listOrphanedAudioObjects([objectKey]);
    const old = await listOrphanedObjects();
    let sweep: ReturnType<typeof forgetUsedObjects>;
    await db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from orphaned_objects for update`);
      // It has seen the clip in use, and waits to drop the entry.
      sweep = forgetUsedObjects(old);
      await pause(200);
      await removeRecordedSegments(sessionId, [clipRef("stranger")], "stranger");
    });
    expect(await sweep!).toEqual([]);
    const left = await listOrphanedObjects();
    expect(left.map((object) => object.objectKey)).toEqual([objectKey]);
    expect(await forgetUsedObjects(left)).toEqual(left);
  });

  it("refuses one the database hears of only later", async () => {
    const recording = await startRecording();
    const { sessionId, runId } = recording;
    // Its row must not hold up anything, nor count as someone who was there.
    await removeRecordedSegments(sessionId, [clipRef("unknown")], "stranger");
    await closeSession(sessionId, runId);
    expect((await run(runId)).status).not.toBe("transcribing");

    // Its sidecar turns up with the disk.
    await registerLateSegments(sessionId, runId, [clipRef("unknown")]);
    expect(await segment(sessionId, "unknown")).toMatchObject({
      audioStatus: "discarded",
      transcriptionRunId: null,
      error: "stranger",
    });
    expect(await getAudioSegmentsForRecovery(sessionId)).toEqual([]);
    expect(await markSegmentReady(sessionId, runId, "unknown")).toBe("refused");
    // Nor one of a session that is gone.
    await removeRecordedSegments("no-session", [clipRef("unknown")], "stranger");
  });

  it("lets a transcript go on that waited for one", async () => {
    const recording = await startRecording();
    for (const id of ["kept", "stranger"]) await recordClip(recording, id);
    await transcribeClip(recording.sessionId, "kept");
    await closeSession(recording.sessionId, recording.runId);
    expect((await run(recording.runId)).status).toBe("transcribing");
    await removeRecordedSegments(recording.sessionId, [clipRef("stranger")], "stranger");
    expect((await run(recording.runId)).status).toBe("aggregating");
  });

  it("wins against an upload or a transcription finishing at the same time", async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const recording = await startRecording();
      const { sessionId, runId } = recording;
      await recordClip(recording, "heard");
      await recordClip(recording, "kept");
      await transcribeClip(sessionId, "kept");
      await registerRecordingSegment(sessionId, runId, clipRef("uploading"));
      await closeSession(sessionId, runId);
      const row = (await segment(sessionId, "heard"))!;
      const results = await Promise.allSettled([
        markSegmentReady(sessionId, runId, "uploading"),
        completeSegmentTranscription(row.transcriptionJobId!, runId, sessionId, "heard", {
          ...transcriptOf(clipRef("heard")),
        }),
        removeRecordedSegments(sessionId, [clipRef("heard"), clipRef("uploading")], "stranger"),
      ]);
      expect(results.filter(({ status }) => status === "rejected")).toEqual([]);
      for (const id of ["heard", "uploading"]) {
        expect(await segment(sessionId, id)).toMatchObject({
          audioStatus: "discarded",
          transcript: null,
        });
      }
      expect((await run(runId)).status).toBe("aggregating");
    }
  });
});

describe("races", () => {
  it("saves or discards a clip when both happen at once, without a deadlock", async () => {
    const recording = await startRecording();
    const { sessionId, runId } = recording;
    const ids = Array.from({ length: 30 }, (_, i) => `clip-${i}`);
    for (const id of ids) await registerRecordingSegment(sessionId, runId, clipRef(id));
    await Promise.all(
      ids.flatMap((id) => [
        markSegmentReady(sessionId, runId, id),
        markSegmentDiscarded(sessionId, runId, id, "no file"),
      ]),
    );
    const statuses = await getSegmentAudioStatuses(sessionId);
    expect(statuses).toHaveLength(30);
    for (const { audioStatus } of statuses) expect(["ready", "discarded"]).toContain(audioStatus);
  });

  it("discards or fails a clip when both happen at once, without a deadlock", async () => {
    const { sessionId, runId } = await startRecording();
    const ids = Array.from({ length: 30 }, (_, i) => `clip-${i}`);
    for (const id of ids) await registerRecordingSegment(sessionId, runId, clipRef(id));
    await Promise.all(
      ids.flatMap((id) => [
        markSegmentDiscarded(sessionId, runId, id, "nothing before the stop"),
        markSegmentAudioFailed(sessionId, runId, id, "no storage"),
      ]),
    );
    const statuses = await getSegmentAudioStatuses(sessionId);
    expect(statuses).toHaveLength(30);
    for (const { audioStatus } of statuses) expect(["discarded", "failed"]).toContain(audioStatus);
  });

  it("registers a clip either before a concurrent close or not at all", async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const recording = await startRecording();
      const [registered] = await Promise.allSettled([
        registerRecordingSegment(recording.sessionId, recording.runId, clipRef(`clip-${attempt}`)),
        beginClosingSession(recording.sessionId, recording.runId),
      ]);
      const clip = await segment(recording.sessionId, `clip-${attempt}`);
      expect(registered.status === "fulfilled").toBe(clip !== undefined);
      expect((await session(recording.sessionId)).status).toBe("closing");
    }
  });

  it("advances the run once when the last clip is lost while the session closes", async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const recording = await startRecording();
      await recordClip(recording, "kept");
      await transcribeClip(recording.sessionId, "kept");
      await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("lost", 1));
      await beginClosingSession(recording.sessionId, recording.runId);

      await Promise.all([
        finishClosingSession(recording.sessionId, recording.runId),
        markSegmentAudioFailed(recording.sessionId, recording.runId, "lost", "S3 down"),
      ]);

      expect((await run(recording.runId)).status).toBe("aggregating");
    }
    expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toHaveLength(10);
  });
});

const beat = (sessionId: string, ago: string) =>
  db.execute(
    sql`update sessions set last_heartbeat_at = now() - ${ago}::interval where id = ${sessionId}`,
  );

describe("whether another process records a session", () => {
  it("goes by a beat since this process started, and only a recent one", async () => {
    const { sessionId, runId } = await startRecording();
    expect(await isRecordedElsewhere(sessionId, 600)).toBe(false);
    await beat(sessionId, "30 seconds");
    expect(await isRecordedElsewhere(sessionId, 600)).toBe(true);
    // The last beat of the process before this one.
    expect(await isRecordedElsewhere(sessionId, 20.5)).toBe(false);
    await beat(sessionId, "4 minutes");
    expect(await isRecordedElsewhere(sessionId, 600)).toBe(false);
    await beat(sessionId, "1 second");
    await beginClosingSession(sessionId, runId);
    expect(await isRecordedElsewhere(sessionId, 600)).toBe(false);
  });
});

describe("taking away a session in which nobody was recorded", () => {
  it("leaves nothing of it, also not as a deleted session", async () => {
    const { sessionId, runId } = await startRecording();
    await beginClosingSession(sessionId, runId);
    expect(await removeEmptyRecording(sessionId, runId)).toBe(true);
    expect(await session(sessionId)).toBeUndefined();
    expect(await run(runId)).toBeUndefined();
    // The bot deletes the clips of those.
    expect(await getDeletedSessionIds([sessionId])).toEqual([]);
    expect(await removeEmptyRecording(sessionId, runId)).toBe(false);
  });

  it("keeps one that holds a clip, whatever became of it, or that has moved on", async () => {
    const held = await startRecording();
    await registerRecordingSegment(held.sessionId, held.runId, clipRef("clip-1"));
    await markSegmentDiscarded(held.sessionId, held.runId, "clip-1");
    expect(await removeEmptyRecording(held.sessionId, held.runId)).toBe(false);
    expect(await session(held.sessionId)).toBeDefined();

    const other = await startRecording();
    expect(await removeEmptyRecording(other.sessionId, held.runId)).toBe(false);
    await beginClosingSession(other.sessionId, other.runId);
    await finishClosingSession(other.sessionId, other.runId);
    expect(await removeEmptyRecording(other.sessionId, other.runId)).toBe(false);
    expect(await session(other.sessionId)).toBeDefined();
  });

  it.each(["sessions", "processing_runs"])(
    "doesn't wait for someone who holds its row in %s",
    async (table) => {
      const { sessionId, runId } = await startRecording();
      const id = table === "sessions" ? sessionId : runId;
      await db.transaction(async (tx) => {
        await tx.execute(sql`select 1 from ${sql.identifier(table)} where id = ${id} for update`);
        expect(await removeEmptyRecording(sessionId, runId)).toBe(false);
      });
      expect(await removeEmptyRecording(sessionId, runId)).toBe(true);
    },
  );
});
