import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { parkRun, releaseRun } from "./billing-waits.ts";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import {
  completeProcessingRun,
  failProcessingRun,
  getProcessingRun,
  reconcilePendingJobs,
  startInferenceRegeneration,
  storeAggregatedTranscript,
  storeRunLedger,
  storeRunRecap,
  storeRunTitle,
} from "./processing-runs.ts";
import { interruptProcessingRunWait } from "./run-waiting.ts";
import { sessionSegments, users } from "./schema.ts";
import { deleteSession } from "./session-deletion.ts";
import type { SessionRecap } from "./session-notes.ts";
import { listSessionProblems } from "./session-problems.ts";
import {
  completeSpeakerDetection,
  createRoomRecordingSession,
  failSpeakerDetection,
  getRoomProgress,
  getSessionSpeakers,
  getSpeakerDetectionTarget,
  saveSpeakerAssignments,
  startSpeakerReaggregation,
  useNewNames,
  waitSpeakerDetection,
  type DetectedClip,
  type DetectedSpeaker,
  type SpeakerChoice,
} from "./speakers.ts";
import { restartStuckRun } from "./stuck-runs.ts";
import {
  artifactWrite,
  createCampaign,
  jobs,
  run,
  segment,
  session,
  transcribeClip,
} from "./testing/fixtures.ts";
import {
  countFailedTranscriptions,
  failSegmentTranscription,
  getPublishedLinesToKeep,
  getTranscriptGaps,
  keepPublishedLines,
  startFailedTranscriptionRetry,
  getTranscriptGapSummary,
  getTranscriptSegments,
  startTranscriptRegeneration,
} from "./transcription.ts";
import type { TranscriptSegment } from "./transcript.ts";

const PLAYED_AT = new Date("2026-11-28T23:30:00.000Z");
const GM = "100000000000000001";

interface RoomFixture {
  sessionId: string;
  runId: string;
  campaignId: string;
}

async function uploadRoom(): Promise<RoomFixture> {
  const campaignId = await createCampaign();
  const sessionId = `room-${randomUUID().slice(0, 8)}`;
  const runId = await createRoomRecordingSession({
    id: sessionId,
    campaignId,
    startedAt: PLAYED_AT,
    recordingObjectKey: `rooms/${sessionId}/table.m4a`,
    expectedSpeakers: 3,
  });
  return { sessionId, runId, campaignId };
}

function at(seconds: number): string {
  return new Date(PLAYED_AT.getTime() + seconds * 1000).toISOString();
}

// Three voices: the GM, a player, and someone passing through the room.
const SPEAKERS: DetectedSpeaker[] = [
  {
    label: "speaker:1",
    position: 1,
    talkSeconds: 20,
    turns: [[0, 20]],
    samples: ["turn-00001"],
    embedding: [1, 0],
  },
  {
    label: "speaker:2",
    position: 2,
    talkSeconds: 10,
    turns: [[20, 30]],
    samples: ["turn-00002"],
    embedding: [0, 1],
  },
  {
    label: "speaker:3",
    position: 3,
    talkSeconds: 4,
    turns: [[30, 34]],
    samples: [],
    embedding: null,
  },
];

function clip(index: number, label: string, start: number, end: number): DetectedClip {
  const segmentId = `turn-${String(index).padStart(5, "0")}`;
  return {
    segmentId,
    audioObjectKey: `audio/${segmentId}.ogg`,
    timestamp: at(start),
    endedAt: at(end),
    label,
    username: `Speaker ${label.slice(-1)}`,
  };
}

const CLIPS = [
  clip(1, "speaker:1", 0, 20),
  clip(2, "speaker:2", 20, 30),
  clip(3, "speaker:3", 30, 34),
];

async function detected(room: RoomFixture): Promise<void> {
  expect(await completeSpeakerDetection(room.sessionId, room.runId, SPEAKERS, CLIPS)).toBe(true);
}

async function addGm(campaignId: string): Promise<void> {
  await db.insert(users).values({ id: GM, username: "Mira" }).onConflictDoNothing();
  await db.execute(
    sql`insert into campaign_members (campaign_id, user_id, role) values (${campaignId}, ${GM}, 'dm')`,
  );
}

const NAMES = [
  { label: "speaker:1", kind: "member" as const, userId: GM },
  { label: "speaker:2", kind: "guest" as const, name: "Aunt Mae" },
  { label: "speaker:3", kind: "ignore" as const },
];

describe("room recordings", () => {
  it("start by finding voices, with one detection job", async () => {
    const room = await uploadRoom();

    expect((await session(room.sessionId)).status).toBe("detecting");
    expect((await run(room.runId)).status).toBe("detecting");
    expect(await jobs(JOB_QUEUES.detectSpeakers)).toEqual([
      expect.objectContaining({ data: { sessionId: room.sessionId, runId: room.runId } }),
    ]);
    expect(await getSpeakerDetectionTarget(room.sessionId, room.runId)).toMatchObject({
      recordingObjectKey: `rooms/${room.sessionId}/table.m4a`,
      expectedSpeakers: 3,
      startedAt: PLAYED_AT,
    });
  });

  it("register each turn as a clip and queue its transcription, once", async () => {
    const room = await uploadRoom();
    await detected(room);

    expect((await session(room.sessionId)).status).toBe("transcribing");
    expect(await segment(room.sessionId, "turn-00002")).toMatchObject({
      userId: "speaker:2",
      recordedAt: at(20),
      endedAt: at(30),
      audioStatus: "ready",
      transcriptionStatus: "pending",
    });
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toHaveLength(3);
    expect(await getRoomProgress(room.sessionId)).toEqual({
      status: "transcribing",
      speakers: 3,
      turns: 3,
      transcribed: 0,
      speakersConfirmed: false,
    });

    // A redelivered detection job finds the run moved on.
    expect(await completeSpeakerDetection(room.sessionId, room.runId, SPEAKERS, CLIPS)).toBe(false);
    expect(await getSpeakerDetectionTarget(room.sessionId, room.runId)).toBeNull();
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toHaveLength(3);
  });

  it("hold the recap until every voice is named", async () => {
    const room = await uploadRoom();
    await addGm(room.campaignId);
    await detected(room);
    for (const { segmentId } of CLIPS) await transcribeClip(room.sessionId, segmentId);

    expect((await run(room.runId)).status).toBe("transcribing");
    expect((await getRoomProgress(room.sessionId))?.transcribed).toBe(3);

    expect(await saveSpeakerAssignments(room.sessionId, NAMES.slice(0, 2), true)).toEqual({
      status: "incomplete",
    });
    expect(await saveSpeakerAssignments(room.sessionId, NAMES.slice(0, 2), false)).toEqual({
      status: "saved",
    });
    expect((await run(room.runId)).status).toBe("transcribing");
    expect((await getSessionSpeakers(room.sessionId))?.speakers[1]).toMatchObject({
      guestName: "Aunt Mae",
      userId: null,
      ignored: false,
    });

    expect(await saveSpeakerAssignments(room.sessionId, NAMES, true)).toEqual({
      status: "confirmed",
      runId: room.runId,
    });
    expect((await run(room.runId)).status).toBe("aggregating");
    expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toEqual([
      expect.objectContaining({ data: { runId: room.runId } }),
    ]);
  });

  it("aggregate with members, guests and no one in place of the voices", async () => {
    const room = await uploadRoom();
    await addGm(room.campaignId);
    await detected(room);
    await transcribeClip(room.sessionId, "turn-00001");
    await transcribeClip(room.sessionId, "turn-00003");
    const claimed = await segment(room.sessionId, "turn-00002");
    await failSegmentTranscription(
      claimed!.transcriptionJobId!,
      room.runId,
      room.sessionId,
      "turn-00002",
      "whisper gave up",
    );
    await saveSpeakerAssignments(room.sessionId, NAMES, true);

    const lines = await getTranscriptSegments(room.runId);
    expect(lines.map((line) => [line.userId, line.username])).toEqual([[GM, "Mira"]]);
    const gaps = await getTranscriptGaps(room.sessionId, room.runId);
    expect(gaps).toEqual([
      expect.objectContaining({
        segmentId: "turn-00002",
        userId: "guest:aunt mae",
        username: "Aunt Mae",
        start: at(20),
        end: at(30),
      }),
    ]);
  });

  it("fail only while detection is still pending", async () => {
    const failed = await uploadRoom();
    await failSpeakerDetection(failed.sessionId, failed.runId, "ffmpeg failed");
    expect(await run(failed.runId)).toMatchObject({ status: "failed", error: "ffmpeg failed" });
    expect((await session(failed.sessionId)).status).toBe("failed");

    const moved = await uploadRoom();
    await detected(moved);
    await failSpeakerDetection(moved.sessionId, moved.runId, "late failure");
    expect((await run(moved.runId)).status).toBe("transcribing");
  });

  it("leave their whole recording and samples for removal when deleted", async () => {
    const room = await uploadRoom();
    await detected(room);
    await db.execute(
      sql`update sessions set status = 'failed', active_run_id = null where id = ${room.sessionId}`,
    );
    const { objects } = await deleteSession(room.campaignId, room.sessionId, GM, []);
    const prefix = `campaigns/${room.campaignId}/sessions/${room.sessionId}/speakers`;
    expect(objects.map(({ kind, objectKey }) => ({ kind, objectKey }))).toEqual(
      expect.arrayContaining([
        { kind: "audio", objectKey: `rooms/${room.sessionId}/table.m4a` },
        { kind: "audio", objectKey: "audio/turn-00001.ogg" },
        { kind: "artifact", objectKey: `${prefix}/turn-00001.ogg` },
        { kind: "artifact", objectKey: `${prefix}/turn-00002.ogg` },
      ]),
    );
    expect(objects).toHaveLength(6);
  });

  it("wait for the AI settings without spending attempts, and stop waiting once detected", async () => {
    const room = await uploadRoom();
    expect(await waitSpeakerDetection(room, "job-1", "diarization_no_model", "No model", 60)).toBe(
      "began",
    );
    expect(await waitSpeakerDetection(room, "job-1", "diarization_no_model", "No model", 60)).toBe(
      "continued",
    );
    expect(await run(room.runId)).toMatchObject({
      status: "detecting",
      waitingFor: "diarization_no_model",
    });
    // One delayed check, however often the same job is redelivered.
    const queued = await jobs(JOB_QUEUES.detectSpeakers);
    expect(queued).toHaveLength(2);
    expect(queued.filter((job) => job.id !== room.runId)).toHaveLength(1);

    await detected(room);
    expect(await run(room.runId)).toMatchObject({
      status: "transcribing",
      waitingFor: null,
      waitingSince: null,
    });
    // A stale job finds detection over and leaves the run alone.
    expect(
      await waitSpeakerDetection(room, "job-2", "diarization_unreachable", "Down", 30),
    ).toBeNull();
    expect((await run(room.runId)).waitingFor).toBeNull();
  });

  // A settings wait that follows an ordinary failure (which ended the last
  // hold's reason but kept its time) is a new wait: logged again, once.
  it("begin a settings wait again after an ordinary failure, on the first hold's clock", async () => {
    const room = await uploadRoom();
    expect(await waitSpeakerDetection(room, "job-1", "diarization_no_model", "No model", 60)).toBe(
      "began",
    );
    const { waitingSince } = await run(room.runId);
    await interruptProcessingRunWait(room.runId, "500 Internal Server Error");
    expect(await run(room.runId)).toMatchObject({ waitingFor: null, waitingSince });

    expect(await waitSpeakerDetection(room, "job-2", "diarization_no_model", "No model", 60)).toBe(
      "began",
    );
    expect(await waitSpeakerDetection(room, "job-2", "diarization_no_model", "No model", 60)).toBe(
      "continued",
    );
    expect(await run(room.runId)).toMatchObject({
      waitingFor: "diarization_no_model",
      waitingSince,
    });
  });

  it("get a fresh detection job on restart when none is live", async () => {
    const room = await uploadRoom();
    await db.execute(sql`delete from pgboss.job where name = ${JOB_QUEUES.detectSpeakers}`);

    await reconcilePendingJobs();
    await reconcilePendingJobs();

    const queued = await jobs(JOB_QUEUES.detectSpeakers);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.id).not.toBe(room.runId);
    expect(queued[0]!.data).toEqual({ sessionId: room.sessionId, runId: room.runId });
  });

  it("write a finished session again with new names, without transcribing again", async () => {
    const room = await uploadRoom();
    await addGm(room.campaignId);
    await detected(room);
    for (const { segmentId } of CLIPS) await transcribeClip(room.sessionId, segmentId);
    await saveSpeakerAssignments(room.sessionId, NAMES, true);
    await storeAggregatedTranscript(room.runId, artifactWrite("room-transcript"));
    await storeRunLedger(room.runId, artifactWrite("room-ledger"));
    await storeRunRecap(room.runId, "recap", {} as SessionRecap);
    await storeRunTitle(room.runId, "title");
    expect(await completeProcessingRun(room.runId)).toBe(true);

    const renamed = [
      NAMES[0]!,
      { label: "speaker:2", kind: "member" as const, userId: GM },
      NAMES[2]!,
    ];
    expect(await saveSpeakerAssignments(room.sessionId, renamed, true)).toEqual({
      status: "confirmed",
      runId: null,
    });
    const rerun = await startSpeakerReaggregation(room.sessionId);
    expect(rerun).not.toBeNull();
    expect(await run(rerun!)).toMatchObject({ kind: "retranscription", status: "aggregating" });
    // The session keeps its recap and stays done until the run publishes.
    expect((await session(room.sessionId)).status).toBe("done");
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toHaveLength(3);
    expect((await getTranscriptSegments(rerun!)).map((line) => line.username)).toEqual([
      "Mira",
      "Mira",
    ]);

    // Another run now holds the session.
    expect(await startSpeakerReaggregation(room.sessionId)).toBeNull();
  });
});

const RENAMED = [{ ...NAMES[1]!, label: "speaker:1", name: "Late" }, NAMES[1]!, NAMES[2]!];

async function writeUp(runId: string): Promise<void> {
  await storeRunLedger(runId, artifactWrite("ledger"));
  await storeRunRecap(runId, "recap", {} as SessionRecap);
  await storeRunTitle(runId, "title");
  expect(await completeProcessingRun(runId)).toBe(true);
}

const noted = async (sessionId: string) => {
  const { clips, seconds } = await getTranscriptGapSummary(sessionId);
  const partial = (await listSessionProblems()).filter(({ kind }) => kind === "partial");
  expect(partial).toHaveLength(clips > 0 ? 1 : 0);
  return { clips, seconds };
};

// As the worker does before it puts the transcript together.
async function keepLines(runId: string, published: TranscriptSegment[]): Promise<string[]> {
  const kept = await getPublishedLinesToKeep(runId);
  if (!kept) return [];
  const lines = published.filter((line) => kept.segmentIds.includes(line.segmentId));
  await keepPublishedLines(runId, lines);
  return lines.map((line) => line.segmentId);
}

const rename = async (sessionId: string, names: SpeakerChoice[] = RENAMED) => {
  await saveSpeakerAssignments(sessionId, names, true);
  return (await startSpeakerReaggregation(sessionId))!;
};

// Whisper gives up on every clip still to do.
async function giveUp(sessionId: string): Promise<void> {
  const rows = await db
    .select()
    .from(sessionSegments)
    .where(eq(sessionSegments.sessionId, sessionId));
  for (const { transcriptionStatus, transcriptionJobId, transcriptionRunId, segmentId } of rows) {
    if (transcriptionStatus !== "pending") continue;
    await failSegmentTranscription(
      transcriptionJobId!,
      transcriptionRunId!,
      sessionId,
      segmentId,
      "audio gone",
    );
  }
}

const advancing = async (runId: string) =>
  (await jobs(JOB_QUEUES.advanceProcessingRun)).filter(({ data }) => data.runId === runId).length;

describe("new names for a transcript with a gap", () => {
  const gap = expect.objectContaining({ segmentId: "turn-00002", username: "Aunt Mae" });

  // Its second clip is one Whisper gave up on.
  async function withGap() {
    const room = await uploadRoom();
    await addGm(room.campaignId);
    await detected(room);
    await transcribeClip(room.sessionId, "turn-00001");
    await transcribeClip(room.sessionId, "turn-00003");
    const lost = await segment(room.sessionId, "turn-00002");
    await failSegmentTranscription(
      lost!.transcriptionJobId!,
      room.runId,
      room.sessionId,
      "turn-00002",
      "whisper gave up",
    );
    await saveSpeakerAssignments(room.sessionId, NAMES, true);
    await aggregate(room.runId);
    return room;
  }

  it("keep it when a finished session is written again", async () => {
    const { sessionId, runId } = await withGap();
    await writeUp(runId);
    expect(await noted(sessionId)).toEqual({ clips: 1, seconds: 10 });

    await saveSpeakerAssignments(sessionId, RENAMED, true);
    const rerun = (await startSpeakerReaggregation(sessionId))!;
    expect((await run(rerun)).status).toBe("aggregating");
    expect(await getTranscriptGaps(sessionId, rerun)).toEqual([gap]);
    await aggregate(rerun);
    await writeUp(rerun);
    expect(await noted(sessionId)).toEqual({ clips: 1, seconds: 10 });
    expect(await countFailedTranscriptions(sessionId)).toBe(1);
  });

  it("keep it on the old transcript when the rewrite fails", async () => {
    const { sessionId, runId } = await withGap();
    await writeUp(runId);
    await saveSpeakerAssignments(sessionId, RENAMED, true);
    const rerun = (await startSpeakerReaggregation(sessionId))!;
    await aggregate(rerun);
    await failProcessingRun(rerun, "model broke");
    expect(await noted(sessionId)).toEqual({ clips: 1, seconds: 10 });
  });

  it("keep it when a recap rewrite goes back for them", async () => {
    const { sessionId, runId } = await withGap();
    await writeUp(runId);
    const rewrite = await startInferenceRegeneration(sessionId);
    await pause(2);
    await saveSpeakerAssignments(sessionId, RENAMED, true);
    expect(await useNewNames(rewrite)).toBe(true);
    expect(await getTranscriptGaps(sessionId, rewrite)).toEqual([gap]);
    await aggregate(rewrite);
    await writeUp(rewrite);
    expect(await noted(sessionId)).toEqual({ clips: 1, seconds: 10 });
  });

  // Every clip transcribed and published, then a full re-transcription in
  // which only some clips came back before it failed.
  async function halfLost(
    transcribed: string[],
    meanwhile?: (sessionId: string) => Promise<unknown>,
  ) {
    const room = await uploadRoom();
    await addGm(room.campaignId);
    await detected(room);
    for (const { segmentId } of CLIPS) await transcribeClip(room.sessionId, segmentId);
    await saveSpeakerAssignments(room.sessionId, NAMES, true);
    const published = await getTranscriptSegments(room.runId);
    await aggregate(room.runId);
    await writeUp(room.runId);
    const refs = CLIPS.map((ref) => ({ ...ref, userId: ref.label }));
    const again = await startTranscriptRegeneration(room.sessionId, refs);
    for (const segmentId of transcribed) await transcribeClip(room.sessionId, segmentId);
    await meanwhile?.(room.sessionId);
    await failProcessingRun(again, "stopped");
    return { ...room, again, published };
  }

  it.each([[["turn-00001"]], [[]]])(
    "keep the published lines of clips a re-transcription lost, with %j transcribed",
    async (transcribed) => {
      const { sessionId, published } = await halfLost(transcribed as string[]);
      expect(await noted(sessionId)).toEqual({ clips: 0, seconds: 0 });
      const queued = (await jobs(JOB_QUEUES.transcribeSegment)).length;
      const rerun = await rename(sessionId);
      // It waits for nothing, and transcribes nothing.
      expect((await run(rerun)).status).toBe("aggregating");
      expect(await jobs(JOB_QUEUES.transcribeSegment)).toHaveLength(queued);

      const rich = published.map((line) => ({
        ...line,
        whisper: {
          segments: [
            { start: 0, text: "one" },
            { start: 4, text: "two" },
          ],
        },
      }));
      const missing = ["turn-00001", "turn-00002"].filter((id) => !transcribed.includes(id));
      expect(await keepLines(rerun, rich)).toEqual(missing);
      const lines = await getTranscriptSegments(rerun);
      expect(lines.map((line) => [line.segmentId, line.username])).toEqual([
        ["turn-00001", "Late"],
        ["turn-00002", "Aunt Mae"],
      ]);
      // A line is a whole clip: every utterance in it comes back.
      expect(lines[1]).toMatchObject({
        text: published[1]!.text,
        timestamp: published[1]!.timestamp,
        whisper: rich[1]!.whisper,
      });
      // Again, after a restart: nothing twice.
      expect(await keepLines(rerun, rich)).toEqual([]);
      expect(await getTranscriptSegments(rerun)).toEqual(lines);
      expect(await getTranscriptGaps(sessionId, rerun)).toEqual([]);
      await aggregate(rerun);
      await writeUp(rerun);
      expect(await noted(sessionId)).toEqual({ clips: 0, seconds: 0 });
    },
  );

  it.each(["a new name", "Regenerate"])(
    "come in by %s when no clip can be transcribed any more",
    async (by) => {
      const { sessionId, published, again } = await halfLost([], giveUp);
      expect((await run(again)).error).toBe("No clip could be transcribed");
      let rerun: string;
      if (by === "Regenerate") {
        rerun = await startInferenceRegeneration(sessionId);
        await pause(2);
        await saveSpeakerAssignments(sessionId, RENAMED, true);
        expect(await useNewNames(rerun)).toBe(true);
      } else rerun = await rename(sessionId);
      expect((await run(rerun)).status).toBe("aggregating");
      await keepLines(rerun, published);
      expect((await getTranscriptSegments(rerun)).map((line) => line.username)).toEqual([
        "Late",
        "Aunt Mae",
      ]);
      await aggregate(rerun);
      await writeUp(rerun);
      expect(await noted(sessionId)).toEqual({ clips: 0, seconds: 0 });
    },
  );

  it("lose no published line to a retry whose clip fails again", async () => {
    const { sessionId, published } = await halfLost(["turn-00001", "turn-00003"], giveUp);
    const retry = await startFailedTranscriptionRetry(sessionId);
    await giveUp(sessionId);
    expect((await run(retry)).status).toBe("aggregating");
    expect(await keepLines(retry, published)).toEqual(["turn-00002"]);
    expect(await getTranscriptSegments(retry)).toHaveLength(published.length);
    expect(await getTranscriptGaps(sessionId, retry)).toEqual([]);
  });

  it("never put a published line over a new transcription, even an empty one", async () => {
    const { sessionId, published } = await halfLost([], async (id) => {
      const silent = (await segment(id, "turn-00001"))!;
      await db
        .update(sessionSegments)
        .set({
          transcriptionStatus: "completed",
          transcript: { ...CLIPS[0]!, userId: "speaker:1", text: "", noSpeechProb: 1, whisper: {} },
          transcribedAt: new Date(),
        })
        .where(eq(sessionSegments.transcriptionJobId, silent.transcriptionJobId!));
    });
    const rerun = await rename(sessionId);
    expect(await keepLines(rerun, published)).toEqual(["turn-00002"]);
    await keepPublishedLines(rerun, published);
    expect((await getTranscriptSegments(rerun)).map((line) => line.text)).toEqual([
      "",
      published[1]!.text,
    ]);
  });

  it("bring back no line of a voice left out, or of a clip discarded or deleted", async () => {
    const { sessionId, published } = await halfLost([]);
    await db
      .update(sessionSegments)
      .set({ audioStatus: "discarded" })
      .where(eq(sessionSegments.segmentId, "turn-00002"));
    const out = NAMES.map(({ label }) => ({ label, kind: "ignore" as const }));
    const rerun = await rename(sessionId, [RENAMED[0]!, out[1]!, out[2]!]);
    await keepPublishedLines(rerun, published);
    expect((await getTranscriptSegments(rerun)).map((line) => line.segmentId)).toEqual([
      "turn-00001",
    ]);
    await failProcessingRun(rerun, "stopped");

    const without = await rename(sessionId, out);
    await keepPublishedLines(without, published);
    expect(await getTranscriptSegments(without)).toEqual([]);
    await failProcessingRun(without, "stopped");

    await db.delete(sessionSegments).where(eq(sessionSegments.segmentId, "turn-00001"));
    const last = await rename(sessionId);
    await keepPublishedLines(last, published);
    expect(await getTranscriptSegments(last)).toEqual([]);
  });

  it("list a voice brought back as a gap when its clip can't be transcribed", async () => {
    const { sessionId, published } = await halfLost([]);
    const rerun = await rename(
      sessionId,
      NAMES.map(({ label }) => ({ label, kind: "guest" as const, name: "New" })),
    );
    await keepLines(rerun, published);
    expect((await getTranscriptGaps(sessionId, rerun)).map((g) => g.segmentId)).toEqual([
      "turn-00003",
    ]);
    await aggregate(rerun);
    await writeUp(rerun);
    expect((await noted(sessionId)).clips).toBe(1);
  });

  // As a rename used to leave it: only the transcribed clips on the new run.
  async function hung() {
    const { sessionId, again, published } = await halfLost(["turn-00001"]);
    const rerun = await rename(sessionId);
    await db.execute(sql`delete from pgboss.job where data->>'runId' = ${rerun}`);
    await db.execute(sql`update session_segments set transcription_run_id = ${again},
      transcription_status = 'pending' where session_id = ${sessionId}
      and segment_id <> 'turn-00001'`);
    await db.execute(sql`update session_segments set updated_at = now() - interval '3 hours'
      where session_id = ${sessionId}`);
    await db.execute(sql`update processing_runs set status = 'transcribing',
      updated_at = now() - interval '3 hours' where id = ${rerun}`);
    return { sessionId, rerun, published };
  }

  it("that already hung go on when the worker starts", async () => {
    const { rerun, published } = await hung();
    await reconcilePendingJobs();
    expect((await run(rerun)).status).toBe("aggregating");
    expect(await advancing(rerun)).toBe(1);
    expect(await keepLines(rerun, published)).toEqual(["turn-00002"]);
  });

  it("that already hung go on from the failures page", async () => {
    const { rerun } = await hung();
    const stuck = (await listSessionProblems()).find(({ runId }) => runId === rerun);
    expect(stuck?.kind).toBe("stuck");
    expect(await restartStuckRun(rerun, stuck!.at.getTime())).toEqual({
      kind: "restarted",
      step: "transcribing",
    });
    expect((await run(rerun)).status).toBe("aggregating");
    expect(await advancing(rerun)).toBe(1);
  });

  it("leave a re-transcription that still has clips to do alone when the worker starts", async () => {
    const { sessionId } = await halfLost(["turn-00001"]);
    const retry = await startFailedTranscriptionRetry(sessionId);
    await db.execute(sql`update session_segments set transcription_run_id = null
      where session_id = ${sessionId} and segment_id = 'turn-00001'`);
    await reconcilePendingJobs();
    expect((await run(retry)).status).toBe("transcribing");
  });
});

describe("naming voices while the recap waits for billing", () => {
  it.each(["summarizing", "recapping"] as const)(
    "puts the transcript of a run parked at %s together again, with the new names",
    async (step) => {
      const room = await uploadRoom();
      await addGm(room.campaignId);
      await detected(room);
      for (const { segmentId } of CLIPS) await transcribeClip(room.sessionId, segmentId);
      await saveSpeakerAssignments(room.sessionId, NAMES, true);
      await storeAggregatedTranscript(room.runId, artifactWrite("room-transcript"));
      if (step === "recapping") await storeRunLedger(room.runId, artifactWrite("room-ledger"));
      await parkRun(room.runId, step);
      const before = (await jobs(JOB_QUEUES.advanceProcessingRun)).length;

      const renamed = [NAMES[0]!, { ...NAMES[0]!, label: "speaker:2" }, NAMES[2]!];
      await saveSpeakerAssignments(room.sessionId, renamed, true);
      expect(await run(room.runId)).toMatchObject({
        status: "aggregating",
        billingWaitingSince: null,
      });
      expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toHaveLength(before + 1);
      expect((await getTranscriptSegments(room.runId)).map((line) => line.username)).toEqual([
        "Mira",
        "Mira",
      ]);
      expect(await storeAggregatedTranscript(room.runId, artifactWrite("renamed"))).toBe(true);
      expect((await run(room.runId)).status).toBe("summarizing");
    },
  );

  it("turns a parked recap rewrite into one that makes its own transcript", async () => {
    const room = await uploadRoom();
    await addGm(room.campaignId);
    await detected(room);
    for (const { segmentId } of CLIPS) await transcribeClip(room.sessionId, segmentId);
    await saveSpeakerAssignments(room.sessionId, NAMES, true);
    await storeAggregatedTranscript(room.runId, artifactWrite("room-transcript"));
    await storeRunLedger(room.runId, artifactWrite("room-ledger"));
    await storeRunRecap(room.runId, "recap", {} as SessionRecap);
    await storeRunTitle(room.runId, "title");
    await completeProcessingRun(room.runId);
    const rewrite = await startInferenceRegeneration(room.sessionId);
    await parkRun(rewrite, "summarizing");

    await saveSpeakerAssignments(room.sessionId, NAMES, true);
    expect(await run(rewrite)).toMatchObject({
      kind: "retranscription",
      status: "aggregating",
      sourceTranscriptArtifactId: null,
    });
    expect(await getTranscriptSegments(rewrite)).toHaveLength(2);
    expect((await session(room.sessionId)).status).toBe("done");
  });
});

// As the worker does: the run first, then the names, then the transcript.
async function aggregate(runId: string, meanwhile?: () => Promise<unknown>): Promise<void> {
  const read = await getProcessingRun(runId);
  await meanwhile?.();
  const artifact = artifactWrite("transcript");
  expect(await storeAggregatedTranscript(runId, artifact, read!.speakersConfirmedAt)).toBe(true);
}
const changed = async (runId: string) => (await getProcessingRun(runId))!.namesChanged;

describe("names confirmed after the transcript was made", () => {
  const named = (name: string) =>
    NAMES.map((choice) => ({ ...choice, kind: "guest" as const, name }));

  async function aggregated() {
    const room = await uploadRoom();
    await addGm(room.campaignId);
    await detected(room);
    for (const { segmentId } of CLIPS) await transcribeClip(room.sessionId, segmentId);
    await saveSpeakerAssignments(room.sessionId, NAMES, true);
    await aggregate(room.runId);
    return room;
  }
  it("send a run back for them once for each change", async () => {
    const { sessionId, runId } = await aggregated();
    expect(await changed(runId)).toBe(false);
    expect(await useNewNames(runId)).toBe(false);

    await pause(2);
    await saveSpeakerAssignments(sessionId, named("Aunt Mae"), true);
    expect((await run(runId)).status).toBe("summarizing");
    expect(await changed(runId)).toBe(true);
    expect(await useNewNames(runId)).toBe(true);
    expect((await run(runId)).status).toBe("aggregating");
    expect((await getTranscriptSegments(runId)).every((s) => s.username === "Aunt Mae")).toBe(true);
    await aggregate(runId);
    expect(await changed(runId)).toBe(false);
    expect(await useNewNames(runId)).toBe(false);
  });

  it("are found when a second change lands while the first is put together", async () => {
    const { sessionId, runId } = await aggregated();
    await parkRun(runId, "summarizing");
    await pause(2);
    await saveSpeakerAssignments(sessionId, named("First"), true);
    await aggregate(runId, async () => {
      await pause(2);
      await saveSpeakerAssignments(sessionId, named("Second"), true);
    });
    expect(await useNewNames(runId)).toBe(true);
    await aggregate(runId);
    expect(await useNewNames(runId)).toBe(false);
  });

  it("are found after billing came back first, and when the run parks just after", async () => {
    const { sessionId, runId } = await aggregated();
    await parkRun(runId, "summarizing");
    expect(await releaseRun(runId)).toBe(true);
    await pause(2);
    await saveSpeakerAssignments(sessionId, named("Late"), true);
    await parkRun(runId, "summarizing");
    expect(await releaseRun(runId)).toBe(true);
    expect(await useNewNames(runId)).toBe(true);
  });

  it("keep a run from publishing the old ones, and it publishes the new", async () => {
    const { sessionId, runId } = await aggregated();
    const finish = async () => {
      await storeRunLedger(runId, artifactWrite("ledger"));
      await storeRunRecap(runId, "recap", {} as SessionRecap);
      await storeRunTitle(runId, "title");
      return completeProcessingRun(runId);
    };
    await pause(2);
    await saveSpeakerAssignments(sessionId, named("Late"), true);
    expect(await finish()).toBe(false);
    expect((await run(runId)).status).toBe("aggregating");
    expect((await session(sessionId)).activeRunId).toBe(runId);
    await aggregate(runId);
    expect(await finish()).toBe(true);
    expect((await session(sessionId)).status).toBe("done");
  });

  it("are used or left to a rewrite, never lost, when they race the end of the run", async () => {
    for (let round = 0; round < 10; round++) {
      const { sessionId, runId } = await aggregated();
      await storeRunLedger(runId, artifactWrite("ledger"));
      await storeRunRecap(runId, "recap", {} as SessionRecap);
      await storeRunTitle(runId, "title");
      await pause(2);
      const [completed, saved] = await Promise.all([
        completeProcessingRun(runId),
        saveSpeakerAssignments(sessionId, named("Late"), true),
      ]);
      // Done first: the caller starts a rewrite. Named first: the run goes back.
      expect(saved).toEqual({ status: "confirmed", runId: completed ? null : runId });
      expect((await run(runId)).status).toBe(completed ? "done" : "aggregating");
    }
  });

  it("turn a running recap rewrite into one with its own transcript", async () => {
    const { sessionId, runId } = await aggregated();
    await storeRunLedger(runId, artifactWrite("ledger"));
    await storeRunRecap(runId, "recap", {} as SessionRecap);
    await storeRunTitle(runId, "title");
    await completeProcessingRun(runId);
    const rewrite = await startInferenceRegeneration(sessionId);
    expect(await useNewNames(rewrite)).toBe(false);
    await pause(2);
    await saveSpeakerAssignments(sessionId, named("Late"), true);
    expect(await useNewNames(rewrite)).toBe(true);
    expect(await run(rewrite)).toMatchObject({ kind: "retranscription", status: "aggregating" });
  });
});

describe("confirming speakers and the run lock order", () => {
  it("waits for a writer that holds the run and then updates the session", async () => {
    const room = await uploadRoom();
    await addGm(room.campaignId);
    await detected(room);
    for (const { segmentId } of CLIPS) await transcribeClip(room.sessionId, segmentId);

    // As failRun and storeAggregatedTranscript do: the run FOR UPDATE, then
    // a plain update of the session.
    let proceed!: () => void;
    const go = new Promise<void>((resolve) => (proceed = resolve));
    let locked!: () => void;
    const runLocked = new Promise<void>((resolve) => (locked = resolve));
    const writer = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from processing_runs where id = ${room.runId} for update`);
      locked();
      await go;
      await tx.execute(sql`update sessions set title = 'The table' where id = ${room.sessionId}`);
    });
    await runLocked;
    const saving = saveSpeakerAssignments(room.sessionId, NAMES, true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    proceed();

    await expect(writer).resolves.toBeUndefined();
    expect(await saving).toEqual({ status: "confirmed", runId: room.runId });
    expect((await run(room.runId)).status).toBe("aggregating");
  });
});
