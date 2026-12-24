import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import {
  beginClosingSession,
  getAudioSegmentsForRecovery,
  EMPTY_CLIP_MESSAGE,
  LOST_CLIP_MESSAGE,
  LATE_CLIP_MESSAGE,
  UNSAVED_CLIP_MESSAGE,
  finishClosingSession,
  getOverdueClips,
  getRecentlyStoppedRecordings,
  getRecordingNotice,
  setRecordingNoticeMessage,
  markSegmentAudioFailed,
  markSegmentReady,
  registerLateSegments,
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
import { listSessionProblems } from "./session-problems.ts";
import { restartStuckRun } from "./stuck-runs.ts";
import { aggregate, writeUp } from "./testing/room-fixtures.ts";
import {
  canFinishWithGaps,
  failRunWithoutSpeech,
  noteUnsavedAudioTold,
  failSegmentTranscription,
  getFailedSessionClips,
  getSessionsMissingOnlyLateClips,
  getTranscriptGapSummary,
  canContinueFromClips,
  startFailedTranscriptionRetry,
  startLateClipTranscription,
  startTranscriptRegeneration,
  waitsForMissingClips,
} from "./transcription.ts";

// Both count as lost.
const LOST = [LOST_CLIP_MESSAGE, EMPTY_CLIP_MESSAGE];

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

  it("tells clips saved after the transcript from ones it couldn't transcribe", async () => {
    const recording = await startRecording();
    const { sessionId, runId } = recording;
    await recordClip(recording, "kept");
    await missClip(recording, "late", 1);
    await transcribeClip(sessionId, "kept");
    await close(recording);
    await aggregate(runId);
    await writeUp(runId);
    expect(await getTranscriptGapSummary(sessionId)).toMatchObject({ clips: 1, late: 0 });

    await markSegmentReady(sessionId, runId, "late");

    expect(await getTranscriptGapSummary(sessionId)).toMatchObject({ clips: 1, late: 1 });
    expect(await listSessionProblems()).toMatchObject([
      { kind: "partial", failedClips: 1, lateClips: 1 },
    ]);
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
    expect((await getFailedSessionClips(sessionId)).start).toBe(starts ? "waiting" : "never");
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

  it("waits for a clip that is still being recorded", async () => {
    const recording = await failedForStorage("late", "open");
    const { sessionId, runId } = recording;
    await markSegmentReady(sessionId, runId, "late");
    await db.execute(sql`update session_segments set error = ${LOST_CLIP_MESSAGE}
      where session_id = ${sessionId} and segment_id = 'open'`);
    expect((await getFailedSessionClips(sessionId)).start).toBe("soon");
    await db.execute(sql`update session_segments set audio_status = 'recording', error = null
      where session_id = ${sessionId} and segment_id = 'open'`);
    expect((await getFailedSessionClips(sessionId)).start).toBe("waiting");
    expect(await listed()).toEqual([]);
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
    await transcribeClip(recording.sessionId, "silent", null);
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
    expect(await start(recording)).toBe("soon");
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
    await transcribeClip(recording.sessionId, "silent", null);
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

  it.each(LOST)(
    "tells the channel it failed when the missing clip is gone (%s)",
    async (message) => {
      const recording = await silentBesides(async (made) => {
        await registerRecordingSegment(made.sessionId, made.runId, clipRef("gone", 1));
        await markSegmentAudioFailed(made.sessionId, made.runId, "gone", message);
      });
      expect((await run(recording.runId)).notificationStatus).toBe("pending");
      expect(await noticeJobs(recording.runId)).toHaveLength(1);
    },
  );

  it("listens to its silent clips again, in case the transcription service was broken", async () => {
    const { sessionId } = await silentBesides(async (made) => {
      await registerRecordingSegment(made.sessionId, made.runId, clipRef("gone", 1));
      await markSegmentAudioFailed(made.sessionId, made.runId, "gone", LOST_CLIP_MESSAGE);
    });

    const runId = await startTranscriptRegeneration(sessionId, [clipRef("silent")]);
    await transcribeClip(sessionId, "silent");

    expect((await run(runId)).status).toBe("aggregating");
    expect(await segment(sessionId, "silent")).toMatchObject({
      transcriptionStatus: "completed",
      transcript: expect.anything(),
    });
  });

  it.each(LOST)(
    "can't be finished without its missing clips, gone or not (%s)",
    async (message) => {
      const recording = await silentBesides(async (made) => {
        await missClip(made, "late", 1);
        await registerRecordingSegment(made.sessionId, made.runId, clipRef("gone", 2));
        await markSegmentAudioFailed(made.sessionId, made.runId, "gone", message);
      });

      expect(await canFinishWithGaps(recording.sessionId)).toBe(false);
      expect(await canContinueFromClips(recording.sessionId)).toBe(false);
      await expect(startFailedTranscriptionRetry(recording.sessionId)).rejects.toThrow(
        "no failed transcriptions",
      );
      expect(await runsOf(recording.sessionId)).toHaveLength(1);
      expect(await getFailedSessionClips(recording.sessionId)).toMatchObject({
        transcribed: 0,
        silent: 1,
        unsaved: 2,
        gone: 1,
        unread: 0,
      });
      expect(await listSessionProblems()).toMatchObject([
        {
          transcribedClips: 0,
          silentClips: 1,
          lostClips: 2,
          goneClips: 1,
          emptyClips: message === EMPTY_CLIP_MESSAGE ? 1 : 0,
        },
      ]);
      const known = await getAudioSegmentsForRecovery(recording.sessionId);
      expect(
        known.filter(({ error }) => error === message).map(({ segmentId }) => segmentId),
      ).toEqual(["gone"]);
    },
  );

  it("goes on from its silent clips when it failed for another reason and none is missing", async () => {
    const recording = await startRecording();
    await recordClip(recording, "silent");
    await transcribeClip(recording.sessionId, "silent", null);
    await close(recording);
    await failProcessingRun(recording.runId, "storage away");
    expect(await canContinueFromClips(recording.sessionId)).toBe(true);
    const runId = await startFailedTranscriptionRetry(recording.sessionId);
    expect((await run(runId)).status).toBe("aggregating");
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

const start = async (recording: RecordingFixture) => {
  const { start: answer } = await getFailedSessionClips(recording.sessionId);
  // The failures page answers the same.
  const problems = await listSessionProblems();
  expect(problems.find((p) => p.sessionId === recording.sessionId)?.lateClipStart).toBe(answer);
  return answer;
};

describe("whether Libby starts by herself", () => {
  it("waits for the rest, starts soon once all are in, and never long after", async () => {
    const recording = await failedForStorage("late", "later");
    const other = await failedForStorage("other");
    expect(await start(recording)).toBe("waiting");
    await markSegmentReady(recording.sessionId, recording.runId, "late");
    expect(await start(recording)).toBe("waiting");
    await markSegmentReady(recording.sessionId, recording.runId, "later");
    expect(await start(recording)).toBe("soon");
    expect(await start(other)).toBe("waiting");

    await db.execute(sql`update session_segments set transcribed_at = now() - interval '8 days'`);
    expect(await start(recording)).toBe("never");
  });

  it.each(LOST)("doesn't wait for clips that are gone (%s)", async (message) => {
    const recording = await failedForStorage("late", "later");
    const gone = (id: string) =>
      markSegmentAudioFailed(recording.sessionId, recording.runId, id, message);
    await gone("later");
    expect(await start(recording)).toBe("waiting");
    await markSegmentReady(recording.sessionId, recording.runId, "late");
    expect(await start(recording)).toBe("soon");
    expect(await startLateClipTranscription(recording.sessionId)).not.toBeNull();

    const lost = await failedForStorage("one");
    await markSegmentAudioFailed(lost.sessionId, lost.runId, "one", message);
    expect(await start(lost)).toBe("never");
  });

  it("doesn't start after a run an admin made with nobody speaking in it", async () => {
    const recording = await failedForStorage("late", "later");
    await markSegmentReady(recording.sessionId, recording.runId, "late");
    const retry = await startFailedTranscriptionRetry(recording.sessionId);
    await transcribeClip(recording.sessionId, "late", null);
    await failRunWithoutSpeech(retry);
    expect(await getFailedSessionClips(recording.sessionId)).toMatchObject({
      retryable: 0,
      silent: 1,
      unsaved: 1,
      gone: 0,
    });
    expect(await start(recording)).toBe("never");
  });

  it("never starts after another run", async () => {
    const recording = await failedForStorage("late", "later");
    await markSegmentReady(recording.sessionId, recording.runId, "late");
    const retry = await startFailedTranscriptionRetry(recording.sessionId);
    await failProcessingRun(retry, "No transcription model");
    await markSegmentReady(recording.sessionId, recording.runId, "later");

    expect(await start(recording)).toBe("never");
    expect(await startLateClipTranscription(recording.sessionId)).toBeNull();
  });
});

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
      UNSAVED_CLIP_MESSAGE,
    );
    // A gap that nothing has looked for is still tried.
    expect(await overdue()).toEqual(["waiting"]);
    await markSegmentAudioFailed(
      recording.sessionId,
      recording.runId,
      "waiting",
      EMPTY_CLIP_MESSAGE,
    );
    expect(await overdue()).toEqual([]);
  });

  it("doesn't call a clip lost that the bot reports once nothing waits for it", async () => {
    const recording = await startRecording();
    await recordClip(recording, "saved");
    await close(recording);
    await transcribeClip(recording.sessionId, "saved");
    await registerLateSegments(recording.sessionId, recording.runId, [clipRef("late", 1)]);
    expect(await segment(recording.sessionId, "late")).toMatchObject({
      audioStatus: "failed",
      error: UNSAVED_CLIP_MESSAGE,
    });
  });

  // The pages say that she still tries them, so that has to end.
  it.each(["done", "failed"] as const)(
    "lists failed clips of a session that is %s until they are lost, and one that turns up is offered",
    async (status) => {
      const recording = await startRecording();
      const { sessionId, runId } = recording;
      await recordClip(recording, "saved");
      await missClip(recording, "failed", 1);
      await close(recording);
      await transcribeClip(sessionId, "saved");
      if (status === "done") {
        await aggregate(runId);
        await writeUp(runId);
      } else {
        await failProcessingRun(runId, "boom");
      }
      expect((await session(sessionId)).status).toBe(status);
      await endedAgo(sessionId, 23);
      expect(await overdue()).toEqual([]);
      await endedAgo(sessionId, 25);
      expect(await overdue()).toEqual(["failed"]);

      await markSegmentAudioFailed(sessionId, runId, "failed", LOST_CLIP_MESSAGE);
      expect(await overdue()).toEqual([]);
      expect((await session(sessionId)).status).toBe(status);
      expect(await listSessionProblems()).toMatchObject([{ lostClips: 1, goneClips: 1 }]);

      expect(await markSegmentReady(sessionId, runId, "failed")).toBe("saved");
      expect(await listSessionProblems()).toMatchObject([
        { lostClips: 0, goneClips: 0, failedClips: 1 },
      ]);
      await startFailedTranscriptionRetry(sessionId);
      await transcribeClip(sessionId, "failed");
      expect((await segment(sessionId, "failed"))!.transcriptionStatus).toBe("completed");
    },
  );

  it("ends a session whose clips are all gone as failed, and still saves one that turns up", async () => {
    const recording = await startRecording();
    await registerRecordingSegment(recording.sessionId, recording.runId, clipRef("gone"));
    await close(recording);
    expect((await session(recording.sessionId)).status).toBe("transcribing");
    await markSegmentAudioFailed(
      recording.sessionId,
      recording.runId,
      "gone",
      UNSAVED_CLIP_MESSAGE,
    );
    expect((await session(recording.sessionId)).status).toBe("failed");
    expect(await markSegmentReady(recording.sessionId, recording.runId, "gone")).toBe("saved");
    expect(await listed()).toEqual([recording.sessionId]);
  });
});

const hoursLater = async () => {
  await db.execute(sql`update processing_runs set updated_at = now() - interval '3 hours'`);
  await db.execute(sql`update session_segments set updated_at = now() - interval '3 hours'`);
};
const stuck = async () =>
  (await listSessionProblems()).find((problem) => problem.kind === "stuck")!;

describe("a stuck run that waits for clips the bot hasn't saved", () => {
  // As the worker leaves it: every job it had is done.
  const waiting = async (...saved: string[]) => {
    const recording = await startRecording();
    const { sessionId, runId } = recording;
    for (const id of saved) await recordClip(recording, id);
    await registerRecordingSegment(sessionId, runId, clipRef("late", 5));
    await close(recording);
    for (const id of saved) await transcribeClip(sessionId, id);
    await db.execute(sql`delete from pgboss.job`);
    await hoursLater();
    return recording;
  };
  const goOn = async ({ runId }: RecordingFixture) =>
    expect(await restartStuckRun(runId, (await stuck()).at.getTime())).toMatchObject({
      kind: "restarted",
    });

  it("counts them, unless something is left to transcribe too", async () => {
    const recording = await waiting("saved");
    expect(await stuck()).toMatchObject({ step: "transcribing", waitingClips: 1 });

    await db.execute(sql`update session_segments set transcription_status = 'pending'
      where session_id = ${recording.sessionId} and segment_id = 'saved'`);
    expect((await stuck()).waitingClips).toBe(0);
  });

  it("counts none while the run waits for billing", async () => {
    const { runId } = await waiting("saved");
    await db.execute(sql`update processing_runs set billing_waiting_since = now()
      where id = ${runId}`);
    expect((await stuck()).waitingClips).toBe(0);
  });

  it("counts no uploaded recording, which the worker cuts", async () => {
    const { sessionId } = await waiting();
    await db.execute(sql`update sessions set source = 'tracks' where id = ${sessionId}`);
    expect((await stuck()).waitingClips).toBe(0);
  });

  it("can be told to go on, and a clip that turns up later can still be transcribed", async () => {
    const recording = await waiting("saved");
    const { sessionId, runId } = recording;
    await goOn(recording);
    // Nothing has looked for it, so it isn't lost.
    expect((await segment(sessionId, "late"))!.error).toBe(UNSAVED_CLIP_MESSAGE);
    await aggregate(runId);
    await writeUp(runId);
    expect((await session(sessionId)).status).toBe("done");

    expect(await markSegmentReady(sessionId, runId, "late")).toBe("saved");
    expect((await listSessionProblems())[0]).toMatchObject({ kind: "partial", failedClips: 1 });
    await startFailedTranscriptionRetry(sessionId);
    await transcribeClip(sessionId, "late");
    expect(await segment(sessionId, "late")).toMatchObject({
      audioStatus: "ready",
      transcriptionStatus: "completed",
    });
  });

  it("fails when there is no other clip, and starts once one turns up", async () => {
    const recording = await waiting();
    const { sessionId, runId } = recording;
    await goOn(recording);
    expect((await session(sessionId)).status).toBe("failed");

    expect(await markSegmentReady(sessionId, runId, "late")).toBe("saved");
    expect(await startLateClipTranscription(sessionId)).not.toBeNull();
  });
});
