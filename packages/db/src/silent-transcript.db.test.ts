import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { nextBackfillStep } from "./backfill.ts";
import { parkRun } from "./billing-waits.ts";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import {
  completeProcessingRun,
  failProcessingRun,
  startInferenceRegeneration,
} from "./processing-runs.ts";
import { getSessionDetail } from "./queries.ts";
import { processingRuns, sessionArtifacts, sessions, worldUpdates } from "./schema.ts";
import { listSessionProblems, listStuckWorldUpdates } from "./session-problems.ts";
import { saveSpeakerAssignments, type SpeakerChoice } from "./speakers.ts";
import {
  artifactsOf,
  jobs,
  run,
  segment,
  session,
  startRecording,
  transcribeClip,
} from "./testing/fixtures.ts";
import {
  CLIPS,
  NAMES,
  addGm,
  aggregate,
  detected,
  namedRoom,
  uploadRoom,
  writeUp,
} from "./testing/room-fixtures.ts";
import { noRecap, record, setRecap, unstartedSession, update } from "./testing/world-fixtures.ts";
import {
  failRunWithoutSpeech,
  failSegmentTranscription,
  getTranscriptSegments,
  hasTranscribedLines,
  startTranscriptRegeneration,
} from "./transcription.ts";
import { getWorldProgress, markWorldUpdateSkipped, nextWorldStep } from "./world-store.ts";

// Finished sessions whose transcript has no lines: nobody spoke, or everyone
// who did is left out in Who's who.

const OUT = NAMES.map(({ label }) => ({ label, kind: "ignore" as const }));
// Only the voice of clip 2 is part of the game.
const ONLY_MAE = [OUT[0]!, NAMES[1]!, OUT[2]!];

const rename = async (sessionId: string, names: SpeakerChoice[]) => {
  const saved = await saveSpeakerAssignments(sessionId, names, true);
  if (saved.status !== "confirmed") throw new Error(saved.status);
  return saved.runId!;
};

// Puts names on a finished session whose transcript then has no lines.
async function leaveOut(sessionId: string, names: SpeakerChoice[] = OUT): Promise<string> {
  const runId = await rename(sessionId, names);
  expect(await getTranscriptSegments(runId)).toEqual([]);
  await aggregate(runId);
  expect(await completeProcessingRun(runId)).toBe(true);
  return runId;
}

const giveUp = async (sessionId: string, runId: string, segmentId: string) =>
  failSegmentTranscription(
    (await segment(sessionId, segmentId))!.transcriptionJobId!,
    runId,
    sessionId,
    segmentId,
    "whisper gave up",
  );

// Its first recap run ends without lines: "lost" are the clips Whisper gave
// up on.
async function silentRoom(names: SpeakerChoice[], lost: string[] = []) {
  const room = await uploadRoom();
  await addGm(room.campaignId);
  await detected(room);
  await saveSpeakerAssignments(room.sessionId, names, true);
  for (const { segmentId } of CLIPS) {
    await (lost.includes(segmentId)
      ? giveUp(room.sessionId, room.runId, segmentId)
      : transcribeClip(room.sessionId, segmentId));
  }
  await aggregate(room.runId);
  expect(await completeProcessingRun(room.runId)).toBe(true);
  return room;
}

const currentKinds = async (sessionId: string) =>
  (await artifactsOf(sessionId))
    .filter(({ isCurrent }) => isCurrent)
    .map(({ kind }) => kind)
    .toSorted();

const worldStatus = async (sessionId: string) =>
  (await db.select().from(worldUpdates).where(eq(worldUpdates.sessionId, sessionId)))[0]?.status;

// The world gets to the campaign's next session, past this one.
async function reachesNext(campaignId: string, sessionId: string) {
  expect((await getWorldProgress(campaignId)).writing).toMatchObject({
    sessionId,
    blockedBy: null,
  });
  expect(await nextWorldStep(campaignId)).toEqual({ kind: "skip", sessionId });
  await markWorldUpdateSkipped(campaignId, sessionId);
  const later = await unstartedSession(campaignId, 0);
  expect(await nextWorldStep(campaignId)).toMatchObject({
    kind: "next",
    sessionId: later.sessionId,
  });
  return later.sessionId;
}

describe("the world and a session without lines", () => {
  it("goes past one whose only voice kept lost its clip", async () => {
    const { sessionId, campaignId } = await silentRoom(ONLY_MAE, ["turn-00002"]);
    await reachesNext(campaignId, sessionId);
  });

  it("goes past one with every voice left out", async () => {
    const { sessionId, campaignId } = await silentRoom(OUT);
    await reachesNext(campaignId, sessionId);
  });

  it("goes past one in which nobody spoke", async () => {
    const recording = await startRecording();
    await db
      .update(processingRuns)
      .set({ status: "aggregating" })
      .where(eq(processingRuns.id, recording.runId));
    await aggregate(recording.runId);
    expect(await completeProcessingRun(recording.runId)).toBe(true);
    await reachesNext(recording.campaignId, recording.sessionId);
  });

  it("does not list it as waiting for a new recap when its job was lost", async () => {
    const { sessionId, campaignId, runId } = await silentRoom(OUT);
    const past = new Date(Date.now() - 6 * 3_600_000);
    await db
      .update(processingRuns)
      .set({ updatedAt: past, finishedAt: past })
      .where(eq(processingRuns.id, runId));
    expect(await listStuckWorldUpdates()).toMatchObject([{ sessionId, stage: "not-started" }]);
    expect((await getWorldProgress(campaignId)).writing?.stopped?.stage).toBe("not-started");
  });
});

describe("a recap for a session without lines", () => {
  it("is not started by the backfill or by Regenerate", async () => {
    const { sessionId, campaignId } = await silentRoom(OUT);
    expect(await nextBackfillStep(campaignId)).toEqual({ kind: "finished" });
    await expect(startInferenceRegeneration(sessionId)).rejects.toThrow("has no lines to recap");
    expect((await session(sessionId)).activeRunId).toBeNull();
    expect((await getSessionDetail(sessionId))!.nothingToRecap).toBe(true);
  });

  it("is written when a voice is brought back, and the session joins the world", async () => {
    const { sessionId, campaignId } = await silentRoom(OUT);
    await markWorldUpdateSkipped(campaignId, sessionId);
    const back = await rename(sessionId, NAMES);
    await aggregate(back);
    expect(await writeUp(back)).toBe(true);
    expect(await session(sessionId)).toMatchObject({ status: "done", recap: "recap" });
    await setRecap(sessionId, "recap");
    expect((await getSessionDetail(sessionId))!.nothingToRecap).toBe(false);
    expect(await worldStatus(sessionId)).toBe("pending");
    expect(await nextWorldStep(campaignId)).toMatchObject({ kind: "next", sessionId });
    expect(await jobs(JOB_QUEUES.updateCampaignWorld)).toHaveLength(1);
  });

  it("can be run again when the rewrite for a voice brought back failed", async () => {
    const { sessionId } = await silentRoom(OUT);
    await failProcessingRun(await rename(sessionId, NAMES), "model gone");
    expect((await getSessionDetail(sessionId))!.nothingToRecap).toBe(false);
    expect((await listSessionProblems()).map(({ kind }) => kind)).toEqual(["names"]);

    // It puts the transcript together again before anything is recapped.
    const again = await startInferenceRegeneration(sessionId);
    expect(await completeProcessingRun(again)).toBe(false);
    expect((await run(again)).status).toBe("aggregating");
    await aggregate(again);
    expect(await writeUp(again)).toBe(true);
    expect(await listSessionProblems()).toEqual([]);
  });

  it("holds later sessions back while it waits for billing", async () => {
    const { sessionId, campaignId } = await silentRoom(OUT);
    const later = await reachesNext(campaignId, sessionId);
    const back = await rename(sessionId, NAMES);
    await aggregate(back);
    await parkRun(back, "summarizing");
    expect(await nextWorldStep(campaignId)).toEqual({ kind: "billing", sessionId });
    expect(await worldStatus(later)).toBeUndefined();
  });

  it("leaves the world as it is once a later session was applied", async () => {
    const { sessionId, campaignId } = await silentRoom(OUT);
    const later = await reachesNext(campaignId, sessionId);
    await record(campaignId, later, update([]), noRecap);
    const back = await rename(sessionId, NAMES);
    await aggregate(back);
    expect(await writeUp(back)).toBe(true);
    expect((await session(sessionId)).recap).toBe("recap");
    expect(await worldStatus(sessionId)).toBe("skipped");
    expect(await nextWorldStep(campaignId)).toEqual({ kind: "finished" });
  });

  it("is not asked for on the failures page when every clip was lost", async () => {
    const { sessionId } = await silentRoom(
      OUT,
      CLIPS.map(({ segmentId }) => segmentId),
    );
    const back = await rename(sessionId, NAMES);
    // As the worker does with a run without a line.
    expect(await hasTranscribedLines(back)).toBe(false);
    await failRunWithoutSpeech(back);
    expect((await run(back)).status).toBe("failed");
    expect((await listSessionProblems()).map(({ kind }) => kind)).not.toContain("names");
  });
});

describe("the notes of a session that lost its lines", () => {
  it("go when every voice is left out", async () => {
    const { sessionId, runId, campaignId } = await namedRoom();
    await writeUp(runId);
    expect(await currentKinds(sessionId)).toEqual(["session_ledger", "transcript"]);
    await leaveOut(sessionId);
    expect(await currentKinds(sessionId)).toEqual(["transcript"]);
    expect((await getSessionDetail(sessionId))!.ledgerArtifact).toBeNull();
    expect(await nextWorldStep(campaignId)).toEqual({ kind: "skip", sessionId });
  });

  it("go when the only voice kept has a clip missing", async () => {
    const room = await uploadRoom();
    await addGm(room.campaignId);
    await detected(room);
    await transcribeClip(room.sessionId, "turn-00001");
    await giveUp(room.sessionId, room.runId, "turn-00002");
    await transcribeClip(room.sessionId, "turn-00003");
    await saveSpeakerAssignments(room.sessionId, NAMES, true);
    await aggregate(room.runId);
    await writeUp(room.runId);
    await leaveOut(room.sessionId, ONLY_MAE);
    expect(await currentKinds(room.sessionId)).toEqual(["transcript"]);
  });

  it("go when the run wrote them before the voices were left out", async () => {
    const { sessionId, runId } = await namedRoom();
    expect(await writeUp(runId)).toBe(true);
    const may = { label: "speaker:2", kind: "guest" as const, name: "May" };
    const rerun = await rename(sessionId, [NAMES[0]!, may, NAMES[2]!]);
    await aggregate(rerun);
    await saveSpeakerAssignments(sessionId, OUT, true);
    // It had its notes and recap when it went back for the names.
    expect(await writeUp(rerun)).toBe(false);
    await aggregate(rerun);
    expect(await completeProcessingRun(rerun)).toBe(true);
    expect(await currentKinds(sessionId)).toEqual(["transcript"]);
    expect((await getSessionDetail(sessionId))!.nothingToRecap).toBe(true);
  });

  it("stay when a re-transcription found no speech, and go once voices are left out", async () => {
    const { sessionId, runId } = await namedRoom();
    await writeUp(runId);
    const refs = CLIPS.map((ref) => ({ ...ref, userId: ref.label }));
    const again = await startTranscriptRegeneration(sessionId, refs);
    for (const { segmentId } of CLIPS) await giveUp(sessionId, again, segmentId);
    await db
      .update(processingRuns)
      .set({ status: "aggregating", failedStep: null, error: null })
      .where(eq(processingRuns.id, again));
    await db.update(sessions).set({ activeRunId: again }).where(eq(sessions.id, sessionId));
    await aggregate(again);
    expect(await completeProcessingRun(again)).toBe(true);
    expect(await currentKinds(sessionId)).toEqual(["session_ledger", "transcript"]);
    const [ledger] = await db
      .select()
      .from(sessionArtifacts)
      .where(
        and(
          eq(sessionArtifacts.sessionId, sessionId),
          eq(sessionArtifacts.kind, "session_ledger"),
          eq(sessionArtifacts.isCurrent, true),
        ),
      );
    expect(ledger!.generatedByRunId).toBe(runId);

    await leaveOut(sessionId);
    expect(await currentKinds(sessionId)).toEqual(["transcript"]);
  });
});
