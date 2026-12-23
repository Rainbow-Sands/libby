import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import { failureNoticeJobId } from "./processing-state.ts";
import {
  beginClosingSession,
  finishClosingSession,
  getAudioSegmentsForRecovery,
  getRecoverableSessionsForGuild,
  hasOpenRecordingForGuild,
  markSegmentAudioFailed,
  markSegmentDiscarded,
  markSegmentReady,
  LATE_CLIP_MESSAGE,
  registerRecordingSegment,
} from "./recording.ts";
import {
  clipEnd,
  clipRef,
  jobs,
  recordClip,
  run,
  segment,
  session,
  startRecording,
  transcribeClip,
} from "./testing/fixtures.ts";
import {
  countFailedTranscriptions,
  failSegmentTranscription,
  getTranscriptGaps,
  getTranscriptGapSummary,
  startFailedTranscriptionRetry,
} from "./transcription.ts";
import { listOrphanedObjects } from "./orphaned-objects.ts";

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

    expect(await markSegmentReady(recording.sessionId, recording.runId, "late")).toBe("saved");

    expect(await countFailedTranscriptions(recording.sessionId)).toBe(1);
    const retryRunId = await startFailedTranscriptionRetry(recording.sessionId);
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

describe("a clip refused for good", () => {
  it("lists a discarded clip's upload for removal, once however often it is refused", async () => {
    const recording = await startRecording();
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("noise"));
    await markSegmentDiscarded(recording.sessionId, recording.runId, "noise", "too short");

    expect(await markSegmentReady(recording.sessionId, recording.runId, "noise")).toBe("refused");
    expect(await markSegmentReady(recording.sessionId, recording.runId, "noise")).toBe("refused");

    expect((await segment(recording.sessionId, "noise"))!.audioStatus).toBe("discarded");
    expect(await orphans()).toEqual([
      { kind: "audio", bucket: null, objectKey: "audio/noise.ogg" },
    ]);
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

  it("only closes a session that is recording under that run", async () => {
    const recording = await startRecording();
    await beginClosingSession(recording.sessionId, crypto.randomUUID());
    expect((await session(recording.sessionId)).status).toBe("recording");

    // Finishing without beginning leaves the session recording.
    await finishClosingSession(recording.sessionId, recording.runId);
    expect((await session(recording.sessionId)).status).toBe("recording");
  });
});

describe("recovery after a crash", () => {
  it("finds the guild's recording and closing sessions with their clips", async () => {
    const recording = await startRecording({ guildId: "guild-1" });
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("open"));
    await recordClip(recording, "saved", 1);
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("noise", 2));
    await markSegmentDiscarded(recording.sessionId, recording.runId, "noise");
    const other = await startRecording({ guildId: "guild-2" });
    await closeSession(other.sessionId, other.runId);

    expect(await hasOpenRecordingForGuild("guild-1")).toBe(true);
    expect(await hasOpenRecordingForGuild("guild-2")).toBe(false);
    expect(await getRecoverableSessionsForGuild("guild-1")).toEqual([
      expect.objectContaining({
        id: recording.sessionId,
        runId: recording.runId,
        status: "recording",
      }),
    ]);
    expect(await getRecoverableSessionsForGuild("guild-2")).toEqual([]);

    const clips = await getAudioSegmentsForRecovery(recording.sessionId);
    expect(clips.map((clip) => [clip.segmentId, clip.audioStatus]).toSorted()).toEqual([
      ["open", "recording"],
      ["saved", "ready"],
    ]);
  });

  it("allows only one open recording per guild", async () => {
    await startRecording({ guildId: "guild-1" });
    await expect(startRecording({ guildId: "guild-1" })).rejects.toThrow();
  });
});

describe("races", () => {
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
