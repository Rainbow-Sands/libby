import { describe, expect, it } from "vitest";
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
import { getTranscriptGaps, getTranscriptGapSummary } from "./transcription.ts";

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

  it("stays a gap once the session has closed", async () => {
    const recording = await startRecording();
    await recordClip(recording, "kept");
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("lost", 1));
    await markSegmentAudioFailed(recording.sessionId, recording.runId, "lost", "S3 down");
    await transcribeClip(recording.sessionId, "kept");
    await closeSession(recording.sessionId, recording.runId);

    await markSegmentReady(recording.sessionId, recording.runId, "lost");

    expect((await segment(recording.sessionId, "lost"))!.audioStatus).toBe("failed");
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toHaveLength(1);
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
