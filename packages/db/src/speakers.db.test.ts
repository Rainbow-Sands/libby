import { setTimeout as pause } from "node:timers/promises";
import { and, eq, inArray, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { parkRun, releaseRun } from "./billing-waits.ts";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import {
  forgetUsedObjects,
  listOrphanedAudioObjects,
  listOrphanedObjects,
} from "./orphaned-objects.ts";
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
import { removeRecordedSegments } from "./recording.ts";
import { orphanedObjects, sessionSegments } from "./schema.ts";
import { deleteSession } from "./session-deletion.ts";
import type { SessionRecap } from "./session-notes.ts";
import { listSessionProblems } from "./session-problems.ts";
import {
  completeSpeakerDetection,
  createRoomRecordingSession,
  failSpeakerDetection,
  getRoomProgress,
  getSessionSpeakers,
  isSpeakerSample,
  getSpeakerDetectionTarget,
  saveSpeakerAssignments,
  startSpeakerDetectionAgain,
  useNewNames,
  waitSpeakerDetection,
  type SpeakerChoice,
} from "./speakers.ts";
import { restartStuckRun } from "./stuck-runs.ts";
import {
  artifactWrite,
  createCampaign,
  jobs,
  loseTexts,
  run,
  runsOf,
  segment,
  session,
  transcribeClip,
  takeRunJob,
} from "./testing/fixtures.ts";
import {
  CLIPS,
  GM,
  NAMES,
  PLAYED_AT,
  SPEAKERS,
  addGm,
  aggregate,
  at,
  detected,
  named,
  namedRoom,
  uploadRoom,
  clip,
} from "./testing/room-fixtures.ts";
import {
  countFailedTranscriptions,
  countKeptTexts,
  failSegmentTranscription,
  getPublishedLinesToKeep,
  getTranscriptGaps,
  keepPublishedLines,
  startFailedTranscriptionRetry,
  getTranscriptGapSummary,
  hasTranscribedLines,
  listTranscribedSegments,
  startLateClipTranscription,
  getTranscriptSegments,
  startTranscriptRegeneration,
} from "./transcription.ts";
import type { TranscriptSegment } from "./transcript.ts";

// The files the sweep is to remove from storage.
const toRemove = async () =>
  (await listOrphanedObjects())
    .map(({ kind, bucket, objectKey }) => [kind, bucket, objectKey])
    .toSorted((one, two) => String(one[2]).localeCompare(String(two[2])));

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

  // Another worker found other turns in the same recording.
  const others = {
    clips: [CLIPS[0]!, clip(12, "speaker:1", 19, 31), clip(13, "speaker:2", 31, 34)],
    speakers: [
      { ...SPEAKERS[0]!, samples: ["turn-00001", "turn-00012"] },
      { ...SPEAKERS[1]!, samples: ["turn-00013"] },
    ],
  };
  it("have the files of a detection that lost to another removed", async () => {
    const room = await uploadRoom();
    await detected(room);
    // Told twice, the one that is stored loses nothing.
    await detected(room);
    expect(await toRemove()).toEqual([]);

    const lost = await completeSpeakerDetection(
      room.sessionId,
      room.runId,
      others.speakers,
      others.clips,
    );
    expect(lost).toBe(false);
    const samples = `campaigns/${room.campaignId}/sessions/${room.sessionId}/speakers`;
    expect(await toRemove()).toEqual([
      ["audio", null, "audio/turn-00012.ogg"],
      ["audio", null, "audio/turn-00013.ogg"],
      ["artifact", null, `${samples}/turn-00012.ogg`],
      ["artifact", null, `${samples}/turn-00013.ogg`],
    ]);
    expect(await getRoomProgress(room.sessionId)).toMatchObject({ turns: 3, speakers: 3 });
  });

  it("keep the files of a failed run while another may be storing the same ones", async () => {
    const room = await uploadRoom();
    await failSpeakerDetection(room.sessionId, room.runId, "worker was killed");
    const runId = (await startSpeakerDetectionAgain(room.sessionId))!;
    await detected(room);
    expect(await toRemove()).toEqual([]);
    await detected({ ...room, runId });
    // Late once more, now that it is known what is stored.
    await completeSpeakerDetection(room.sessionId, room.runId, others.speakers, others.clips);
    expect(await toRemove()).toHaveLength(4);
  });

  it("keep the files of a detection after one that heard nobody", async () => {
    const room = await uploadRoom();
    await completeSpeakerDetection(room.sessionId, room.runId, [], []);
    expect((await run(room.runId)).status).toBe("aggregating");
    // Another heard voices, and lost.
    await detected(room);
    expect(await toRemove()).toEqual([]);
    await failProcessingRun(room.runId, "the transcript could not be made");
    const runId = (await startSpeakerDetectionAgain(room.sessionId))!;
    await detected({ ...room, runId });
    expect(await getRoomProgress(room.sessionId)).toMatchObject({ turns: 3, speakers: 3 });
    expect(await toRemove()).toEqual([]);
  });

  it("take their files off the list of those to remove", async () => {
    const room = await uploadRoom();
    const sample = (id: string) =>
      `campaigns/${room.campaignId}/sessions/${room.sessionId}/speakers/${id}.ogg`;
    await listOrphanedAudioObjects(["audio/turn-00001.ogg", "audio/turn-00009.ogg"]);
    await db.insert(orphanedObjects).values([
      { kind: "artifact", objectKey: sample("turn-00001") },
      { kind: "artifact", objectKey: sample("turn-00009") },
      { kind: "artifact", bucket: "old", objectKey: sample("turn-00001") },
    ]);
    await detected(room);
    expect(await toRemove()).toEqual([
      ["audio", null, "audio/turn-00009.ogg"],
      ["artifact", "old", sample("turn-00001")],
      ["artifact", null, sample("turn-00009")],
    ]);
  });

  it("keep listed files that they use, except those of a discarded clip", async () => {
    const campaignId = await createCampaign();
    const room = { sessionId: "room-swept", campaignId };
    const audio = (name: string) => `sessions/${room.sessionId}/${name}`;
    const runId = await createRoomRecordingSession({
      id: room.sessionId,
      campaignId,
      startedAt: PLAYED_AT,
      recordingObjectKey: audio("attempt/table.m4a"),
      expectedSpeakers: 3,
    });
    const clips = CLIPS.map((one) => ({
      ...one,
      audioObjectKey: audio(`activations/${one.segmentId}.ogg`),
    }));
    await completeSpeakerDetection(room.sessionId, runId, SPEAKERS, clips);
    await removeRecordedSegments(room.sessionId, [clips[2]!], "said after the stop");
    const sample = (id: string, of = room.sessionId) =>
      `campaigns/${campaignId}/sessions/${of}/speakers/${id}.ogg`;
    await listOrphanedAudioObjects([
      clips[0]!.audioObjectKey,
      audio("attempt/table.m4a"),
      audio("activations/turn-00009.ogg"),
    ]);
    await db.insert(orphanedObjects).values([
      { kind: "artifact", objectKey: sample("turn-00001") },
      { kind: "artifact", objectKey: sample("turn-00003") },
      { kind: "artifact", objectKey: sample("turn-00001", "deleted") },
      // In a bucket of its own it is another file.
      { kind: "audio", bucket: "old", objectKey: clips[0]!.audioObjectKey },
      { kind: "artifact", bucket: "old", objectKey: sample("turn-00001") },
    ]);

    const listed = await listOrphanedObjects();
    expect(listed).toHaveLength(9);
    const unused = await forgetUsedObjects(listed);
    expect(unused.map((object) => object.objectKey).toSorted()).toEqual(
      [
        clips[2]!.audioObjectKey,
        audio("activations/turn-00009.ogg"),
        sample("turn-00003"),
        sample("turn-00001", "deleted"),
        clips[0]!.audioObjectKey,
        sample("turn-00001"),
      ].toSorted(),
    );
    expect(unused.filter((object) => object.bucket === "old")).toHaveLength(2);
    expect(await listOrphanedObjects()).toEqual(unused);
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

  it("quote no voice that is left out, but keep its samples to play", async () => {
    const room = await namedRoom();
    const samples = async () =>
      (await getSessionSpeakers(room.sessionId))!.speakers.map((speaker) => speaker.samples);
    const [gm, guest] = await samples();
    expect(guest).toEqual([{ segmentId: "turn-00002", text: expect.stringMatching(/./) }]);

    const leftOut = NAMES.with(1, { label: "speaker:2", kind: "ignore" });
    await saveSpeakerAssignments(room.sessionId, leftOut, true);
    expect(await samples()).toEqual([gm, [{ segmentId: "turn-00002", text: null }], []]);
    expect(await isSpeakerSample(room.sessionId, "turn-00002")).toBe(true);

    // Brought back, it has its line again.
    await saveSpeakerAssignments(room.sessionId, NAMES, true);
    expect(await samples()).toEqual([gm, guest, []]);
  });

  it("show no line of a voice left out in the live transcript, saved or confirmed", async () => {
    const room = await uploadRoom();
    await addGm(room.campaignId);
    await detected(room);
    await transcribeClip(room.sessionId, "turn-00001");
    await transcribeClip(room.sessionId, "turn-00002");
    const live = async (since?: Date) =>
      (await listTranscribedSegments(room.sessionId, since)).segments
        .map(({ segmentId }) => segmentId)
        .toSorted();
    expect(await live()).toEqual(["turn-00001", "turn-00002"]);

    const leftOut = NAMES.with(1, { label: "speaker:2", kind: "ignore" });
    for (const confirm of [false, true]) {
      await saveSpeakerAssignments(room.sessionId, leftOut, confirm);
      expect(await live()).toEqual(["turn-00001"]);
      expect(await live(new Date(0))).toEqual(["turn-00001"]);
      await saveSpeakerAssignments(room.sessionId, NAMES, confirm);
      expect(await live()).toEqual(["turn-00001", "turn-00002"]);
    }
  });

  it("show no line of a voice left out once the session is finished", async () => {
    const room = await namedRoom();
    await writeUp(room.runId);
    const { segments } = await listTranscribedSegments(room.sessionId, new Date(0));
    expect(segments.map(({ segmentId }) => segmentId).toSorted()).toEqual([
      "turn-00001",
      "turn-00002",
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
    const hold = async () => {
      const attempt = await takeRunJob(JOB_QUEUES.detectSpeakers, room.runId);
      return waitSpeakerDetection(room, attempt, "diarization_no_model", "No model", 60);
    };
    expect(await hold()).toBe("began");
    expect(await hold()).toBe("continued");
    expect(await run(room.runId)).toMatchObject({
      status: "detecting",
      waitingFor: "diarization_no_model",
    });

    const late = await takeRunJob(JOB_QUEUES.detectSpeakers, room.runId);
    await detected(room);
    expect(await run(room.runId)).toMatchObject({
      status: "transcribing",
      waitingFor: null,
      waitingSince: null,
    });
    // A stale job finds detection over and leaves the run alone.
    const queued = await jobs(JOB_QUEUES.detectSpeakers);
    expect(
      await waitSpeakerDetection(room, late, "diarization_unreachable", "Down", 30),
    ).toBeNull();
    expect((await run(room.runId)).waitingFor).toBeNull();
    expect(await jobs(JOB_QUEUES.detectSpeakers)).toHaveLength(queued.length);
  });

  // A settings wait that follows an ordinary failure (which ended the last
  // hold's reason but kept its time) is a new wait: logged again, once.
  it("begin a settings wait again after an ordinary failure, on the first hold's clock", async () => {
    const room = await uploadRoom();
    expect(
      await waitSpeakerDetection(
        room,
        await takeRunJob(JOB_QUEUES.detectSpeakers, room.runId),
        "diarization_no_model",
        "No model",
        60,
      ),
    ).toBe("began");
    const { waitingSince } = await run(room.runId);
    await interruptProcessingRunWait(room.runId, "500 Internal Server Error");
    expect(await run(room.runId)).toMatchObject({ waitingFor: null, waitingSince });

    expect(
      await waitSpeakerDetection(
        room,
        await takeRunJob(JOB_QUEUES.detectSpeakers, room.runId),
        "diarization_no_model",
        "No model",
        60,
      ),
    ).toBe("began");
    expect(
      await waitSpeakerDetection(
        room,
        await takeRunJob(JOB_QUEUES.detectSpeakers, room.runId),
        "diarization_no_model",
        "No model",
        60,
      ),
    ).toBe("continued");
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
    await aggregate(room.runId);
    await storeRunLedger(room.runId, artifactWrite("room-ledger"));
    await storeRunRecap(room.runId, "recap", {} as SessionRecap);
    await storeRunTitle(room.runId, "title");
    expect(await completeProcessingRun(room.runId)).toBe(true);

    const renamed = [
      NAMES[0]!,
      { label: "speaker:2", kind: "member" as const, userId: GM },
      NAMES[2]!,
    ];
    const { runId: rerun } = (await saveSpeakerAssignments(room.sessionId, renamed, true)) as {
      runId: string | null;
    };
    expect(rerun).not.toBeNull();
    expect(await run(rerun!)).toMatchObject({ kind: "retranscription", status: "aggregating" });
    // The session keeps its recap and stays done until the run publishes.
    expect((await session(room.sessionId)).status).toBe("done");
    expect(await jobs(JOB_QUEUES.transcribeSegment)).toHaveLength(3);
    expect((await getTranscriptSegments(rerun!)).map((line) => line.username)).toEqual([
      "Mira",
      "Mira",
    ]);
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
  // The failures page says the same.
  for (const { gaps } of partial) {
    expect({ clips: gaps.lost + gaps.failed, seconds: gaps.seconds }).toEqual({ clips, seconds });
  }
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

async function hearNothing(sessionId: string, segmentIds: string[]): Promise<void> {
  for (const id of segmentIds) await transcribeClip(sessionId, id, null);
}

const regenerate = (sessionId: string) =>
  startTranscriptRegeneration(
    sessionId,
    CLIPS.map((ref) => ({ ...ref, userId: ref.label })),
  );

const lineIds = async (runId: string) =>
  (await getTranscriptSegments(runId)).map((line) => line.segmentId);

const rename = async (sessionId: string, names: SpeakerChoice[] = RENAMED) => {
  const saved = await saveSpeakerAssignments(sessionId, names, true);
  if (saved.status !== "confirmed") throw new Error(saved.status);
  return saved.runId!;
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
  await loseTexts(room.sessionId);
  for (const segmentId of transcribed) await transcribeClip(room.sessionId, segmentId);
  await meanwhile?.(room.sessionId);
  await failProcessingRun(again, "stopped");
  return { ...room, again, published };
}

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

const failedRoom = async () => {
  const room = await uploadRoom();
  await failSpeakerDetection(room.sessionId, room.runId, "worker was killed");
  return room;
};
const detectionJobs = async (sessionId: string) =>
  (await jobs(JOB_QUEUES.detectSpeakers)).filter(
    ({ data }) => (data as { sessionId: string }).sessionId === sessionId,
  );

describe("finding voices again after it failed", () => {
  it("starts over in a new run, which the old one can't touch", async () => {
    const room = await failedRoom();
    const runId = (await startSpeakerDetectionAgain(room.sessionId))!;
    expect(runId).not.toBe(room.runId);
    expect(await session(room.sessionId)).toMatchObject({
      status: "detecting",
      activeRunId: runId,
    });
    expect(await run(runId)).toMatchObject({ status: "detecting", kind: "retranscription" });
    expect((await detectionJobs(room.sessionId)).map(({ data }) => data)).toEqual([
      { sessionId: room.sessionId, runId: room.runId },
      { sessionId: room.sessionId, runId },
    ]);

    // A job of the first run that was still going.
    expect(await getSpeakerDetectionTarget(room.sessionId, room.runId)).toBeNull();
    const late = await completeSpeakerDetection(room.sessionId, room.runId, SPEAKERS, CLIPS);
    expect(late).toBe(false);
    await failSpeakerDetection(room.sessionId, room.runId, "late");
    expect((await session(room.sessionId)).status).toBe("detecting");

    await detected({ ...room, runId });
    expect((await getSessionSpeakers(room.sessionId))!.speakers).toHaveLength(SPEAKERS.length);
    expect(await getRoomProgress(room.sessionId)).toMatchObject({
      status: "transcribing",
      turns: CLIPS.length,
    });
  });

  it("also starts over when it had found no voices, and tells the channel", async () => {
    const room = await uploadRoom();
    await db.execute(sql`update processing_runs set notification_channel_id = 'channel-1',
      notification_status = 'pending' where id = ${room.runId}`);
    await completeSpeakerDetection(room.sessionId, room.runId, [], []);
    expect((await session(room.sessionId)).speakersConfirmedAt).not.toBeNull();
    await failProcessingRun(room.runId, "Processing exhausted its retry limit: boom");
    expect((await listSessionProblems())[0]).toMatchObject({
      step: "aggregating",
      withoutVoices: true,
    });

    const runId = (await startSpeakerDetectionAgain(room.sessionId))!;
    // Else nobody would be asked who is who.
    expect((await session(room.sessionId)).speakersConfirmedAt).toBeNull();
    expect(await run(runId)).toMatchObject({
      notificationChannelId: "channel-1",
      notificationStatus: "pending",
    });
    // The channel hears of one of them, not of the failure too.
    expect((await run(room.runId)).notificationStatus).toBeNull();

    // Once it has clips, running it again transcribes those.
    await detected({ ...room, runId });
    await failProcessingRun(runId, "boom");
    expect((await listSessionProblems())[0]).toMatchObject({ withoutVoices: false });
  });

  it("can be asked for again each time it fails", async () => {
    const room = await failedRoom();
    for (let n = 0; n < 2; n++) {
      const runId = (await startSpeakerDetectionAgain(room.sessionId))!;
      await failSpeakerDetection(room.sessionId, runId, "worker was killed");
      expect((await session(room.sessionId)).status).toBe("failed");
    }
    expect(await detectionJobs(room.sessionId)).toHaveLength(3);
  });

  it("starts once when two admins ask at the same moment", async () => {
    const room = await failedRoom();
    const results = await Promise.allSettled([
      startSpeakerDetectionAgain(room.sessionId),
      startSpeakerDetectionAgain(room.sessionId),
    ]);
    const refused = results.filter((result) => result.status === "rejected");
    expect(refused).toHaveLength(1);
    expect(String(refused[0]!.reason)).toMatch(/already being processed/);
    expect(await runsOf(room.sessionId)).toHaveLength(2);
    expect(await detectionJobs(room.sessionId)).toHaveLength(2);
  });

  it("either starts or is deleted when both happen at once", async () => {
    const seen = new Set<string>();
    // Which one gets there first is up to the database, so each gets a head start,
    // a longer one while a busy machine has let the same one win every time.
    const headStarts = [0, 0, 5, 20, -5, -20];
    for (const headStart of headStarts) {
      const room = await failedRoom();
      const [started, deleted] = await Promise.allSettled([
        pause(Math.max(0, -headStart)).then(() => startSpeakerDetectionAgain(room.sessionId)),
        pause(Math.max(0, headStart)).then(() =>
          deleteSession(room.campaignId, room.sessionId, GM, []),
        ),
      ]);
      expect([started.status, deleted.status].toSorted()).toEqual(["fulfilled", "rejected"]);
      const queued = await detectionJobs(room.sessionId);
      if (started.status === "fulfilled") {
        expect((await session(room.sessionId)).activeRunId).toBe(started.value);
        expect(queued).toHaveLength(2);
      } else {
        expect(String(started.reason)).toMatch(/was not found/);
        expect(await session(room.sessionId)).toBeUndefined();
        expect(await runsOf(room.sessionId)).toEqual([]);
        expect(queued).toHaveLength(1);
      }
      seen.add(started.status);
      if (seen.size < 2 && headStart === headStarts.at(-1) && Math.abs(headStart) < 1000) {
        headStarts.push(headStart * -2);
      }
    }
    expect([...seen].toSorted()).toEqual(["fulfilled", "rejected"]);
  });

  it("leaves a session with clips, or one that is finished, alone", async () => {
    const room = await uploadRoom();
    await detected(room);
    await expect(startSpeakerDetectionAgain(room.sessionId)).rejects.toThrow(
      "already being processed",
    );
    await failProcessingRun(room.runId, "fetch failed");
    expect((await session(room.sessionId)).status).toBe("failed");
    expect(await startSpeakerDetectionAgain(room.sessionId)).toBeNull();

    const done = await failedRoom();
    await db.execute(sql`update sessions set status = 'done' where id = ${done.sessionId}`);
    expect(await startSpeakerDetectionAgain(done.sessionId)).toBeNull();
    const tracks = await failedRoom();
    await db.execute(sql`update sessions set source = 'tracks' where id = ${tracks.sessionId}`);
    expect(await startSpeakerDetectionAgain(tracks.sessionId)).toBeNull();
    expect(await detectionJobs(done.sessionId)).toHaveLength(1);
    expect(await detectionJobs(tracks.sessionId)).toHaveLength(1);
  });

  it("waits for billing like the first time", async () => {
    const room = await failedRoom();
    const runId = (await startSpeakerDetectionAgain(room.sessionId))!;
    await parkRun(runId, "detecting");
    expect((await run(runId)).billingWaitingSince).not.toBeNull();
    await releaseRun(runId);
    expect((await run(runId)).billingWaitingSince).toBeNull();
    expect(await detectionJobs(room.sessionId)).toHaveLength(3);
  });
});

describe("leaving voices out of a session with a clip missing", () => {
  const out = NAMES.map(({ label }) => ({ label, kind: "ignore" as const }));

  it("ends quietly when every voice is left out", async () => {
    const { sessionId, runId } = await withGap();
    await writeUp(runId);
    const rerun = await rename(sessionId, out);
    expect(await getTranscriptSegments(rerun)).toEqual([]);
    expect(await getTranscriptGaps(sessionId, rerun)).toEqual([]);
    await aggregate(rerun);
    expect(await completeProcessingRun(rerun)).toBe(true);
    expect(await session(sessionId)).toMatchObject({ status: "done", recap: null });
    expect(await listSessionProblems()).toEqual([]);
    expect(await startLateClipTranscription(sessionId)).toBeNull();
  });

  it("ends quietly also when no clip could be transcribed", async () => {
    const room = await uploadRoom();
    await addGm(room.campaignId);
    await detected(room);
    await saveSpeakerAssignments(room.sessionId, out, true);
    await giveUp(room.sessionId);
    expect((await run(room.runId)).status).toBe("aggregating");
    expect(await getTranscriptGaps(room.sessionId, room.runId)).toEqual([]);
    await aggregate(room.runId);
    expect(await completeProcessingRun(room.runId)).toBe(true);
    expect(await listSessionProblems()).toEqual([]);
  });

  it("lists only the gap when the one voice kept is the one missing", async () => {
    const { sessionId, runId } = await withGap();
    await writeUp(runId);
    const rerun = await rename(sessionId, [out[0]!, NAMES[1]!, out[2]!]);
    expect(await getTranscriptSegments(rerun)).toEqual([]);
    expect(await getTranscriptGaps(sessionId, rerun)).toHaveLength(1);
    // Speech of those left out, so the worker finishes the run.
    expect(await hasTranscribedLines(rerun)).toBe(true);
    await aggregate(rerun);
    expect(await completeProcessingRun(rerun)).toBe(true);
    expect((await listSessionProblems()).map(({ kind }) => kind)).toEqual(["partial"]);

    // Its Run again can bring the voice in.
    const retry = await startFailedTranscriptionRetry(sessionId);
    await transcribeClip(sessionId, "turn-00002");
    expect(await getTranscriptSegments(retry)).toHaveLength(1);
    await aggregate(retry);
    await writeUp(retry);
    expect(await listSessionProblems()).toEqual([]);
  });

  it("has no lines when no clip was transcribed", async () => {
    const room = await uploadRoom();
    await detected(room);
    expect(await hasTranscribedLines(room.runId)).toBe(false);
  });
});

describe("new names for a transcript with a gap", () => {
  const gap = expect.objectContaining({ segmentId: "turn-00002", username: "Aunt Mae" });

  it("keep it when a finished session is written again", async () => {
    const { sessionId, runId } = await withGap();
    await writeUp(runId);
    expect(await noted(sessionId)).toEqual({ clips: 1, seconds: 10 });

    const rerun = await rename(sessionId);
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
    const rerun = await rename(sessionId);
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

  // The clips lost their text to code from before they kept it.
  describe("when the provider hears nothing in clips that lost their text", () => {
    async function lost(segmentIds: string[]) {
      const { sessionId, published } = await halfLost(CLIPS.map(({ segmentId }) => segmentId));
      await db
        .update(sessionSegments)
        .set({ transcript: null, transcriptionStatus: "failed", error: "NoSuchKey" })
        .where(
          and(
            eq(sessionSegments.sessionId, sessionId),
            inArray(sessionSegments.segmentId, segmentIds),
          ),
        );
      return { sessionId, published };
    }
    const all = CLIPS.map(({ segmentId }) => segmentId);
    // The third voice is left out.
    const shown = ["turn-00001", "turn-00002"];

    it("bring them back for new names, after a regeneration", async () => {
      const { sessionId, published } = await lost(all);
      const again = await regenerate(sessionId);
      await hearNothing(sessionId, all);
      expect((await run(again)).status).toBe("failed");

      const rerun = await rename(sessionId);
      expect(await keepLines(rerun, published)).toEqual(shown);
      expect(await lineIds(rerun)).toEqual(shown);
      expect(await getTranscriptGaps(sessionId, rerun)).toEqual([]);
      expect(await countKeptTexts(sessionId)).toEqual({ failed: 0, silent: 2 });
    });

    it("bring them back in a retry of only those clips", async () => {
      const { sessionId, published } = await lost(["turn-00002", "turn-00003"]);
      const retry = await startFailedTranscriptionRetry(sessionId);
      await hearNothing(sessionId, ["turn-00002", "turn-00003"]);
      expect((await run(retry)).status).toBe("aggregating");
      expect(await keepLines(retry, published)).toEqual(["turn-00002"]);
      expect(await lineIds(retry)).toEqual(shown);
    });

    it("bring none back once the run got words: those clips are silent", async () => {
      const { sessionId, published } = await lost(all);
      const again = await regenerate(sessionId);
      await hearNothing(sessionId, ["turn-00001", "turn-00002"]);
      await transcribeClip(sessionId, "turn-00003");
      expect((await run(again)).status).toBe("aggregating");
      expect(await keepLines(again, published)).toEqual([]);
      await failProcessingRun(again, "stopped");
      expect(await keepLines(await rename(sessionId), published)).toEqual([]);
    });

    it("bring them back when a later try gives the clips up", async () => {
      const { sessionId, published } = await lost(all);
      await regenerate(sessionId);
      await hearNothing(sessionId, all);
      await regenerate(sessionId);
      await giveUp(sessionId);
      expect(await keepLines(await rename(sessionId), published)).toEqual(shown);
    });

    it("leave a clip without a published line silent, not a gap", async () => {
      const { sessionId, published } = await lost(all);
      await regenerate(sessionId);
      await hearNothing(sessionId, all);
      const rerun = await rename(sessionId);
      await keepLines(rerun, published.slice(1));
      expect(await lineIds(rerun)).toEqual(["turn-00002"]);
      expect(await getTranscriptGaps(sessionId, rerun)).toEqual([]);
    });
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

  // A voice left out, the session transcribed again without its audio, and the
  // voice brought back.
  it("bring back what a left out voice said, though its audio is gone", async () => {
    const room = await uploadRoom();
    await addGm(room.campaignId);
    await detected(room);
    for (const { segmentId } of CLIPS) await transcribeClip(room.sessionId, segmentId);
    await saveSpeakerAssignments(room.sessionId, NAMES, true);
    await aggregate(room.runId);
    await writeUp(room.runId);
    const without = await rename(room.sessionId, [
      NAMES[0]!,
      { label: "speaker:2", kind: "ignore" },
      NAMES[2]!,
    ]);
    await aggregate(without);
    await writeUp(without);

    const refs = CLIPS.map((ref) => ({ ...ref, userId: ref.label }));
    const again = await startTranscriptRegeneration(room.sessionId, refs);
    await transcribeClip(room.sessionId, "turn-00001");
    await giveUp(room.sessionId);
    expect((await run(again)).status).toBe("aggregating");
    // Not while it is left out, nor counted for the admins' note.
    const shown = await getTranscriptSegments(again);
    expect(shown.map((line) => line.segmentId)).not.toContain("turn-00002");
    expect(await countKeptTexts(room.sessionId)).toEqual({ failed: shown.length - 1, silent: 0 });
    await aggregate(again);
    await writeUp(again);

    const back = await rename(room.sessionId, NAMES);
    const lines = await getTranscriptSegments(back);
    expect(lines.map((line) => line.segmentId)).toContain("turn-00002");
    expect(await getTranscriptGaps(room.sessionId, back)).toEqual([]);
  });

  it("keep the text of clips a stopped re-transcription never reached", async () => {
    const room = await uploadRoom();
    await addGm(room.campaignId);
    await detected(room);
    for (const { segmentId } of CLIPS) await transcribeClip(room.sessionId, segmentId);
    await saveSpeakerAssignments(room.sessionId, NAMES, true);
    const before = await getTranscriptSegments(room.runId);
    await aggregate(room.runId);
    await writeUp(room.runId);
    const refs = CLIPS.map((ref) => ({ ...ref, userId: ref.label }));
    const again = await startTranscriptRegeneration(room.sessionId, refs);
    await failProcessingRun(again, "stopped");
    const rerun = await rename(room.sessionId);
    expect((await run(rerun)).status).toBe("aggregating");
    expect((await getTranscriptSegments(rerun)).map((line) => line.text)).toEqual(
      before.map((line) => line.text),
    );
    expect(await getTranscriptGaps(room.sessionId, rerun)).toEqual([]);
  });

  it("count no gap of a voice left out, on either page", async () => {
    const room = await withGap();
    await writeUp(room.runId);
    await db
      .update(sessionSegments)
      .set({ transcriptionStatus: "failed", transcript: null })
      .where(eq(sessionSegments.segmentId, "turn-00003"));
    expect(await noted(room.sessionId)).toEqual({ clips: 1, seconds: 10 });
    // A retry still takes both.
    expect((await listSessionProblems())[0]).toMatchObject({ failedClips: 2 });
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
      await aggregate(room.runId);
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
    await aggregate(room.runId);
    await storeRunLedger(room.runId, artifactWrite("room-ledger"));
    await storeRunRecap(room.runId, "recap", {} as SessionRecap);
    await storeRunTitle(room.runId, "title");
    await completeProcessingRun(room.runId);
    const rewrite = await startInferenceRegeneration(room.sessionId);
    await parkRun(rewrite, "summarizing");

    await saveSpeakerAssignments(room.sessionId, named("Late"), true);
    expect(await run(rewrite)).toMatchObject({
      kind: "retranscription",
      status: "aggregating",
      sourceTranscriptArtifactId: null,
    });
    expect(await getTranscriptSegments(rewrite)).toHaveLength(3);
    expect((await session(room.sessionId)).status).toBe("done");
  });
});

const changed = async (runId: string) => (await getProcessingRun(runId))!.namesChanged;

describe("names confirmed after the transcript was made", () => {
  it("send a run back for them once for each change", async () => {
    const { sessionId, runId } = await namedRoom();
    expect(await changed(runId)).toBe(false);
    expect(await useNewNames(runId)).toBe(false);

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
    const { sessionId, runId } = await namedRoom();
    await parkRun(runId, "summarizing");
    await saveSpeakerAssignments(sessionId, named("First"), true);
    await aggregate(runId, async () => {
      await saveSpeakerAssignments(sessionId, named("Second"), true);
    });
    expect(await useNewNames(runId)).toBe(true);
    await aggregate(runId);
    expect(await useNewNames(runId)).toBe(false);
  });

  it("are found after billing came back first, and when the run parks just after", async () => {
    const { sessionId, runId } = await namedRoom();
    await parkRun(runId, "summarizing");
    expect(await releaseRun(runId)).toBe(true);
    await saveSpeakerAssignments(sessionId, named("Late"), true);
    await parkRun(runId, "summarizing");
    expect(await releaseRun(runId)).toBe(true);
    expect(await useNewNames(runId)).toBe(true);
  });

  it("keep a run from publishing the old ones, and it publishes the new", async () => {
    const { sessionId, runId } = await namedRoom();
    const finish = async () => {
      await storeRunLedger(runId, artifactWrite("ledger"));
      await storeRunRecap(runId, "recap", {} as SessionRecap);
      await storeRunTitle(runId, "title");
      return completeProcessingRun(runId);
    };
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
      const { sessionId, runId } = await namedRoom();
      await storeRunLedger(runId, artifactWrite("ledger"));
      await storeRunRecap(runId, "recap", {} as SessionRecap);
      await storeRunTitle(runId, "title");
      const [completed, saved] = await Promise.all([
        completeProcessingRun(runId),
        saveSpeakerAssignments(sessionId, named("Late"), true),
      ]);
      // Done first: the names start a rewrite. Named first: the run goes back.
      const { runId: uses } = saved as { runId: string };
      expect(uses === runId).toBe(!completed);
      expect((await session(sessionId)).activeRunId).toBe(uses);
      expect((await run(runId)).status).toBe(completed ? "done" : "aggregating");
    }
  });

  it("turn a running recap rewrite into one with its own transcript", async () => {
    const { sessionId, runId } = await namedRoom();
    await storeRunLedger(runId, artifactWrite("ledger"));
    await storeRunRecap(runId, "recap", {} as SessionRecap);
    await storeRunTitle(runId, "title");
    await completeProcessingRun(runId);
    const rewrite = await startInferenceRegeneration(sessionId);
    expect(await useNewNames(rewrite)).toBe(false);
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
