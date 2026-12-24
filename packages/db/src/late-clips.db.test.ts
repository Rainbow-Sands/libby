import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import {
  beginClosingSession,
  LATE_CLIP_MESSAGE,
  LOST_CLIP_MESSAGE,
  finishClosingSession,
  getOverdueClips,
  getRecentlyStoppedRecordings,
  getRecordingNotice,
  setRecordingNoticeMessage,
  markSegmentAudioFailed,
  markSegmentReady,
  registerRecordingSegment,
  removeRecordedSegments,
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
import { failureNoticeJobId } from "./processing-state.ts";
import {
  failProcessingRun,
  getProcessingRun,
  markNotificationComplete,
} from "./processing-runs.ts";
import { SESSION_AUDIO_EXPIRED, settleFailureNotice } from "./run-failure.ts";
import {
  failRunWithoutSpeech,
  noteUnsavedAudioTold,
  failSegmentTranscription,
  getSessionsMissingOnlyLateClips,
  startFailedTranscriptionRetry,
  startLateClipTranscription,
  waitsForMissingClips,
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
  return failedInChannel(null, ...clips);
}

async function failedInChannel(
  notificationChannelId: string | null,
  ...clips: string[]
): Promise<RecordingFixture> {
  const recording = await startRecording(notificationChannelId ? { notificationChannelId } : {});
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

  it("leaves out a stranger's clip, removed before or after it was saved", async () => {
    const recording = await failedForStorage("own", "early", "late");
    const { sessionId, runId } = recording;
    await removeRecordedSegments(sessionId, [clipRef("early")], "a stranger");
    for (const clip of ["own", "early", "late"]) await markSegmentReady(sessionId, runId, clip);
    await removeRecordedSegments(sessionId, [clipRef("late")], "a stranger");

    const started = await startLateClipTranscription(sessionId);

    expect(started).toEqual(expect.any(String));
    expect((await jobs(JOB_QUEUES.transcribeSegment)).map(({ data }) => data)).toEqual([
      expect.objectContaining({ segmentId: "own" }),
    ]);
    for (const clip of ["early", "late"]) {
      expect(await segment(sessionId, clip)).toMatchObject({
        audioStatus: "discarded",
        transcriptionStatus: null,
      });
    }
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

  it.each([
    [["The model said no", `${SESSION_AUDIO_EXPIRED}: gone`], true],
    [[`${SESSION_AUDIO_EXPIRED}: gone`, "The model said no"], false],
  ])("goes by why the newest run failed: %j", async (errors, starts) => {
    const recording = await failedForStorage("late", "lost");
    const { sessionId, runId } = recording;
    await db.execute(sql`update processing_runs set error = ${errors[0]!} where id = ${runId}`);
    await db.execute(sql`insert into processing_runs (id, session_id, kind, status, error, created_at)
      values (gen_random_uuid(), ${sessionId}, 'retranscription', 'failed', ${errors[1]!}, now() + interval '1 minute')`);
    await markSegmentReady(sessionId, runId, "late");
    expect(await listed()).toEqual(starts ? [sessionId] : []);
    expect((await startLateClipTranscription(sessionId)) !== null).toBe(starts);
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

describe("a recording whose saved clips hold no speech while others are missing", () => {
  // One clip without speech, one that missed storage, and what became of it.
  async function silentBesides(
    minute2: (recording: RecordingFixture) => Promise<unknown>,
    { told = true } = {},
  ) {
    const recording = await startRecording({ notificationChannelId: "notify-1" });
    await recordClip(recording, "silent");
    await minute2(recording);
    await transcribeClip(recording.sessionId, "silent");
    await close(recording);
    expect((await run(recording.runId)).status).toBe("aggregating");
    if (told) await noteUnsavedAudioTold(recording.sessionId);
    expect((await run(recording.runId)).notificationStatus).toBe("pending");
    await failRunWithoutSpeech(recording.runId);
    expect((await session(recording.sessionId)).status).toBe("failed");
    return recording;
  }

  it("is started once its clips are saved, only once, and stays quiet until then", async () => {
    const recording = await silentBesides((made) => missClip(made, "late", 1));
    expect((await run(recording.runId)).notificationStatus).toBeNull();
    expect(await waitsForMissingClips(recording.sessionId)).toBe(true);
    expect(await listed()).toEqual([]);

    await markSegmentReady(recording.sessionId, recording.runId, "late");
    expect(await listed()).toEqual([recording.sessionId]);
    const runId = await startLateClipTranscription(recording.sessionId);
    expect(await startLateClipTranscription(recording.sessionId)).toBeNull();
    // Only the late clip is transcribed again.
    expect((await segment(recording.sessionId, "silent"))!.transcriptionStatus).toBe("completed");
    expect((await run(runId!)).notificationStatus).toBe("pending");

    // Whatever comes of that run, it is the last Libby starts by herself.
    await transcribeClip(recording.sessionId, "late");
    await failRunWithoutSpeech(runId!);
    expect((await run(runId!)).notificationStatus).toBe("pending");
    expect(await noticeJobs(runId!)).toHaveLength(1);
    expect(await listed()).toEqual([]);
    expect(await startLateClipTranscription(recording.sessionId)).toBeNull();
  });

  it("tells the channel it failed when no message could say that audio isn't saved", async () => {
    const recording = await silentBesides((made) => missClip(made, "late", 1), { told: false });
    expect((await run(recording.runId)).notificationStatus).toBe("pending");
    expect(await noticeJobs(recording.runId)).toHaveLength(1);

    // A message that says so after all, before the notice is posted.
    await noteUnsavedAudioTold(recording.sessionId);
    expect((await run(recording.runId)).notificationStatus).toBeNull();
  });

  it("stays quiet when the channel is told at the moment it fails", async () => {
    const recording = await startRecording({ notificationChannelId: "notify-1" });
    await recordClip(recording, "silent");
    await missClip(recording, "late", 1);
    await transcribeClip(recording.sessionId, "silent");
    await close(recording);
    await Promise.all([
      failRunWithoutSpeech(recording.runId),
      noteUnsavedAudioTold(recording.sessionId),
    ]);
    expect((await run(recording.runId)).notificationStatus).toBeNull();
  });

  it("stays quiet when a clip came in just before it failed", async () => {
    const recording = await silentBesides(async (made) => {
      await missClip(made, "other", 1);
      await db.execute(sql`update session_segments set audio_status = 'ready',
        transcription_status = 'failed', transcribed_at = now(), error = ${LATE_CLIP_MESSAGE}
        where segment_id = 'other'`);
    });
    expect((await run(recording.runId)).notificationStatus).toBeNull();
    expect(await listed()).toEqual([recording.sessionId]);
  });

  it("tells the channel it failed when the missing clip is gone", async () => {
    const recording = await silentBesides(async (made) => {
      await registerRecordingSegment(made.sessionId, made.runId, clipRef("gone", 1));
      await markSegmentAudioFailed(made.sessionId, made.runId, "gone", LOST_CLIP_MESSAGE);
    });
    expect((await run(recording.runId)).notificationStatus).toBe("pending");
    expect(await noticeJobs(recording.runId)).toHaveLength(1);
  });

  it("tells the channel it failed, and starts nothing, when Whisper gave up on a clip", async () => {
    const recording = await silentBesides(async (made) => {
      await missClip(made, "late", 2);
      await recordClip(made, "garbled", 1);
      const garbled = await segment(made.sessionId, "garbled");
      await failSegmentTranscription(
        garbled!.transcriptionJobId!,
        made.runId,
        made.sessionId,
        "garbled",
        "Whisper gave up",
      );
    });
    expect((await run(recording.runId)).notificationStatus).toBe("pending");
    expect(await noticeJobs(recording.runId)).toHaveLength(1);

    await markSegmentReady(recording.sessionId, recording.runId, "late");
    expect(await startLateClipTranscription(recording.sessionId)).toBeNull();
  });
});

const noticeJobs = async (runId: string) =>
  (await jobs(JOB_QUEUES.advanceProcessingRun)).filter(
    (job) => job.id === failureNoticeJobId(runId),
  );

async function giveUp(recording: RecordingFixture, runId: string) {
  const late = await segment(recording.sessionId, "late");
  await failSegmentTranscription(
    late!.transcriptionJobId!,
    runId,
    recording.sessionId,
    "late",
    "Whisper gave up",
  );
}

describe("the failure notice of a recording whose clips were missing", () => {
  it("waits, so the bot can take it back", async () => {
    const recording = await failedInChannel("notify-1", "late");
    const rows = await db.execute<{
      waits: boolean;
    }>(sql`select start_after > now() + interval '30 seconds' as waits
      from pgboss.job where id = ${failureNoticeJobId(recording.runId)}`);
    expect([...rows]).toEqual([{ waits: true }]);
    expect(await waitsForMissingClips(recording.sessionId)).toBe(true);
  });

  it("gives its channel to a run started before it was posted", async () => {
    const recording = await failedInChannel("notify-1", "late");
    await markSegmentReady(recording.sessionId, recording.runId, "late");
    expect(await listed()).toEqual([recording.sessionId]);

    const runId = await startLateClipTranscription(recording.sessionId);

    // Its job finds nothing left to post; the later run speaks for both.
    expect((await run(recording.runId)).notificationStatus).toBeNull();
    expect(await getProcessingRun(runId!)).toMatchObject({
      notificationChannelId: "notify-1",
      notificationStatus: "pending",
    });
    await giveUp(recording, runId!);
    expect((await run(runId!)).notificationStatus).toBe("pending");
    expect(await noticeJobs(runId!)).toHaveLength(1);
  });

  it("is posted by the later run when Libby gives up on the audio, once", async () => {
    // Another campaign's session in the same state changes nothing here.
    const other = await failedInChannel("notify-2", "other");
    await settleFailureNotice(other.sessionId, "waiting");
    const recording = await failedInChannel("notify-1", "late");
    await settleFailureNotice(recording.sessionId, "waiting");
    expect((await run(recording.runId)).notificationStatus).toBeNull();

    await markSegmentReady(recording.sessionId, recording.runId, "late");
    const runId = await startLateClipTranscription(recording.sessionId);
    expect(await getProcessingRun(runId!)).toMatchObject({
      notificationChannelId: "notify-1",
      notificationStatus: "pending",
      failureNoticePosted: false,
    });
    await giveUp(recording, runId!);
    expect((await run(runId!)).notificationStatus).toBe("pending");
    expect(await noticeJobs(runId!)).toHaveLength(1);
    await markNotificationComplete(runId!);

    const retry = await startFailedTranscriptionRetry(recording.sessionId);
    await failProcessingRun(retry, "Whisper gave up again");
    expect((await run(retry)).notificationStatus).toBeNull();
    expect(await noticeJobs(retry)).toHaveLength(0);
  });

  it("counts as posted once the channel was told the session failed", async () => {
    const other = await failedInChannel("notify-2", "other");
    await settleFailureNotice(other.sessionId, "waiting");
    const recording = await failedInChannel("notify-1", "late");
    await settleFailureNotice(recording.sessionId, "told");
    expect((await run(recording.runId)).notificationStatus).toBe("completed");

    await markSegmentReady(recording.sessionId, recording.runId, "late");
    const runId = await startLateClipTranscription(recording.sessionId);
    expect(await getProcessingRun(runId!)).toMatchObject({
      notificationChannelId: "notify-1",
      failureNoticePosted: true,
    });
    await giveUp(recording, runId!);
    expect((await run(runId!)).notificationStatus).toBeNull();
    expect(await noticeJobs(runId!)).toHaveLength(0);
  });
});

describe("setRecordingNoticeMessage", () => {
  it("takes the session's messages along when the notice is in another channel", async () => {
    const { runId } = await startRecording({ notificationChannelId: "text-1" });
    await setRecordingNoticeMessage(runId, "notice-1");
    expect(await getRecordingNotice(runId)).toMatchObject({
      channelId: "text-1",
      messageId: "notice-1",
    });
    await setRecordingNoticeMessage(runId, "notice-2", "voice-1");
    expect(await getRecordingNotice(runId)).toMatchObject({
      channelId: "voice-1",
      messageId: "notice-2",
    });
  });
});

describe("getRecentlyStoppedRecordings", () => {
  it("lists recordings with a notice that stopped within a day", async () => {
    const recording = await failedForStorage("late");
    await failedForStorage("no-notice");
    const open = await startRecording();
    await setRecordingNoticeMessage(recording.runId, "notice-1");
    await setRecordingNoticeMessage(open.runId, "notice-2");

    expect(await getRecentlyStoppedRecordings()).toEqual([
      expect.objectContaining({ runId: recording.runId, sessionId: recording.sessionId }),
    ]);

    await db.execute(sql`update processing_runs set updated_at = now() - interval '2 days'`);
    expect(await getRecentlyStoppedRecordings()).toEqual([]);
  });
});

const endedAgo = (sessionId: string, hours: number) =>
  db.execute(
    sql`update sessions set ended_at = now() - make_interval(hours => ${hours}) where id = ${sessionId}`,
  );

describe("getOverdueClips", () => {
  const DAY = 24 * 60 * 60_000;
  const overdue = async () => (await getOverdueClips(DAY)).map(({ segmentId }) => segmentId);

  it("lists what a closed session still waits for a day later, until it is a gap", async () => {
    const recording = await startRecording();
    await recordClip(recording, "saved");
    await missClip(recording, "failed", 1);
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("waiting", 2));
    await endedAgo(recording.sessionId, 25);
    // Still open.
    expect(await overdue()).toEqual([]);

    await close(recording);
    await endedAgo(recording.sessionId, 23);
    expect(await overdue()).toEqual([]);
    await endedAgo(recording.sessionId, 25);
    // The one whose upload failed too, until it is known to be lost.
    expect((await overdue()).toSorted()).toEqual(["failed", "waiting"]);
    await markSegmentAudioFailed(recording.sessionId, recording.runId, "failed", LOST_CLIP_MESSAGE);
    expect(await getOverdueClips(DAY)).toEqual([
      {
        sessionId: recording.sessionId,
        sessionDir: `/media/${recording.sessionId}`,
        recordingsDisk: null,
        runId: recording.runId,
        segmentId: "waiting",
        timestamp: clipRef("waiting", 2).timestamp,
      },
    ]);

    await markSegmentAudioFailed(
      recording.sessionId,
      recording.runId,
      "waiting",
      LOST_CLIP_MESSAGE,
    );
    expect(await overdue()).toEqual([]);
  });

  it("leaves out failed clips of a session that nothing waits for any more", async () => {
    const recording = await startRecording();
    await recordClip(recording, "saved");
    await missClip(recording, "failed", 1);
    await close(recording);
    await endedAgo(recording.sessionId, 25);
    expect(await overdue()).toEqual(["failed"]);
    for (const status of ["done", "failed"]) {
      await db.execute(
        sql`update sessions set status = ${status} where id = ${recording.sessionId}`,
      );
      expect(await overdue()).toEqual([]);
    }
  });

  it("ends a session whose clips are all gone as failed, and still saves one that turns up", async () => {
    const recording = await startRecording();
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("gone"));
    await close(recording);
    expect((await session(recording.sessionId)).status).toBe("transcribing");
    await markSegmentAudioFailed(recording.sessionId, recording.runId, "gone", LOST_CLIP_MESSAGE);
    expect((await session(recording.sessionId)).status).toBe("failed");
    expect(await markSegmentReady(recording.sessionId, recording.runId, "gone")).toBe("saved");
    expect(await listed()).toEqual([recording.sessionId]);
  });
});
