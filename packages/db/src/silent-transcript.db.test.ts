import { randomUUID } from "node:crypto";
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
  storeRunLedger,
  storeRunRecap,
} from "./processing-runs.ts";
import { getFailedRegeneration, getSessionDetail } from "./queries.ts";
import { processingRuns, sessionArtifacts, sessions, worldUpdates } from "./schema.ts";
import {
  countOpenSessionProblems,
  listSessionProblems,
  listStuckWorldUpdates,
} from "./session-problems.ts";
import type { SessionRecap } from "./session-notes.ts";
import { saveSpeakerAssignments, useNewNames, type SpeakerChoice } from "./speakers.ts";
import {
  artifactWrite,
  artifactsOf,
  jobs,
  run,
  segment,
  session,
  startRecording,
  transcribeClip,
  loseTexts,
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
import {
  getSessionWorldChanges,
  getWorldProgress,
  getWorldUpdateRetry,
  listFailedWorldUpdates,
  markWorldUpdateSkipped,
  nextWorldStep,
  recordWorldUpdateFailure,
} from "./world-store.ts";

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
    expect((await getWorldProgress(campaignId)).writing).toMatchObject({
      stopped: { stage: "not-started" },
      kept: { hasRecap: false, hasTranscript: false },
    });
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
    // Without notes it has nothing to be too late with.
    expect(await getSessionWorldChanges(sessionId)).toMatchObject({ tooLate: false });
    const back = await rename(sessionId, NAMES);
    await aggregate(back);
    expect(await writeUp(back)).toBe(true);
    expect((await session(sessionId)).recap).toBe("recap");
    expect(await getSessionWorldChanges(sessionId)).toMatchObject({
      status: "skipped",
      tooLate: true,
    });
    expect(await nextWorldStep(campaignId)).toEqual({ kind: "finished" });
  });

  it("isn't called safe once everyone is left out of one whose world update failed", async () => {
    const room = await namedRoom();
    const { sessionId, campaignId } = room;
    await writeUp(room.runId);
    await setRecap(sessionId, "recap");
    expect(await recordWorldUpdateFailure(campaignId, sessionId, "model gone", 1)).toMatchObject({
      status: "failed",
    });
    const kept = async () => [
      (await listFailedWorldUpdates())[0]!.kept,
      (await getWorldProgress(campaignId)).failed[0]!.kept,
    ];
    const both = { hasRecap: true, hasTranscript: true };
    expect(await kept()).toEqual([both, both]);
    expect((await getSessionDetail(sessionId))!.transcriptHasLines).toBe(true);

    const later = await unstartedSession(campaignId, 0);
    await record(campaignId, later.sessionId, update([]), noRecap);
    await leaveOut(sessionId);
    // Without notes there is nothing to run again.
    expect(await worldStatus(sessionId)).toBe("skipped");
    expect(await listFailedWorldUpdates()).toEqual([]);
    // As one from before Libby settled it.
    await db
      .update(worldUpdates)
      .set({ status: "failed" })
      .where(eq(worldUpdates.sessionId, sessionId));
    const neither = { hasRecap: false, hasTranscript: false };
    expect(await kept()).toEqual([neither, neither]);
    expect(await getSessionWorldChanges(sessionId)).toMatchObject({
      status: "failed",
      tooLate: true,
      hasNotes: false,
    });
    expect(await getSessionDetail(sessionId)).toMatchObject({
      recap: null,
      transcriptHasLines: false,
    });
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
    await loseTexts(sessionId);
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
    // The notes don't make the recap or the transcript safe.
    expect(await getSessionDetail(sessionId)).toMatchObject({
      recap: null,
      transcriptHasLines: false,
    });

    await leaveOut(sessionId);
    expect(await currentKinds(sessionId)).toEqual(["transcript"]);
  });
});

describe("old sessions without lines whose transcript's run doesn't say so", () => {
  // As the backfill's jobs do: start a run, which ends without a recap.
  async function backfillOnce(campaignId: string, sessionId: string) {
    expect(await nextWorldStep(campaignId)).toEqual({ kind: "needs-recap", sessionId });
    expect(await nextBackfillStep(campaignId)).toEqual({ kind: "next", sessionId });
    expect(await completeProcessingRun(await startInferenceRegeneration(sessionId))).toBe(true);
    expect(await nextBackfillStep(campaignId)).toEqual({ kind: "finished" });
    await expect(startInferenceRegeneration(sessionId)).rejects.toThrow("has no lines to recap");
    await reachesNext(campaignId, sessionId);
  }

  it("backfills one whose run failed after its transcript only once", async () => {
    const { sessionId, campaignId, runId } = await silentRoom(OUT);
    // Its session finished with a later run, which recapped the empty transcript.
    await db
      .update(processingRuns)
      .set({ status: "failed", createdAt: new Date(Date.now() - 60_000) })
      .where(eq(processingRuns.id, runId));
    const [made] = await db.select().from(processingRuns).where(eq(processingRuns.id, runId));
    await db.insert(processingRuns).values({
      ...made!,
      id: randomUUID(),
      status: "done",
      recap: "An old recap.",
      createdAt: new Date(Date.now() - 30_000),
    });
    await backfillOnce(campaignId, sessionId);
  });

  it("backfills one whose run kept a recap only once", async () => {
    const { sessionId, campaignId, runId } = await silentRoom(OUT);
    await db
      .update(processingRuns)
      .set({ recap: "From before it went back." })
      .where(eq(processingRuns.id, runId));
    await backfillOnce(campaignId, sessionId);
  });
});

describe("two jobs on one run", () => {
  it("doesn't end it without lines once a voice brought back gave it some", async () => {
    const { sessionId, runId } = await namedRoom();
    await writeUp(runId);
    const rerun = await rename(sessionId, OUT);
    // The first job reads no lines and puts the empty transcript in.
    await aggregate(rerun);
    // Meanwhile a voice is brought back, and a second job puts its lines in.
    await saveSpeakerAssignments(sessionId, ONLY_MAE, true);
    expect(await useNewNames(rerun)).toBe(true);
    await aggregate(rerun);
    // The first job ends the run.
    expect(await completeProcessingRun(rerun)).toBe(false);
    expect((await run(rerun)).status).toBe("aggregating");
    expect((await session(sessionId)).activeRunId).toBe(rerun);
    await aggregate(rerun);
    expect(await writeUp(rerun, "Mae's recap")).toBe(true);
    expect((await getSessionDetail(sessionId))!.nothingToRecap).toBe(false);
  });

  it("nor while the second job is still putting them in", async () => {
    const { sessionId, runId } = await namedRoom();
    await writeUp(runId);
    const rerun = await rename(sessionId, OUT);
    await aggregate(rerun);
    await saveSpeakerAssignments(sessionId, ONLY_MAE, true);
    expect(await useNewNames(rerun)).toBe(true);
    expect(await completeProcessingRun(rerun)).toBe(false);
    expect((await session(sessionId)).activeRunId).toBe(rerun);
  });
});

const lostNotes = async () =>
  (await listSessionProblems()).map(
    ({ notesLost, worldOpen }) => notesLost && (worldOpen ? "open" : "too late"),
  );

describe("leaving everyone out when that rewrite fails for good", () => {
  it("retires the notes, and a voice brought back gives new ones", async () => {
    const { sessionId, campaignId, runId } = await namedRoom();
    await writeUp(runId);
    await setRecap(sessionId, "recap");
    await failProcessingRun(await rename(sessionId, OUT), "storage is down");
    expect(await currentKinds(sessionId)).toEqual(["transcript"]);
    expect((await getSessionDetail(sessionId))!.ledgerArtifact).toBeNull();
    expect((await listSessionProblems()).map(({ kind }) => kind)).toEqual(["names"]);
    await reachesNext(campaignId, sessionId);

    // Back to the very names the transcript and recap still have.
    const back = await rename(sessionId, NAMES);
    expect(back).toBeTruthy();
    await aggregate(back);
    expect(await writeUp(back)).toBe(true);
    await setRecap(sessionId, "recap");
    expect(await currentKinds(sessionId)).toEqual(["session_ledger", "transcript"]);
    expect(await nextWorldStep(campaignId)).toMatchObject({ kind: "next", sessionId });
  });

  it("lists the lost notes when the rewrite for the voice brought back fails too", async () => {
    const { sessionId, campaignId, runId } = await namedRoom();
    await writeUp(runId);
    await setRecap(sessionId, "recap");

    // Everyone out: the recap has names it shouldn't, whatever its notes.
    await failProcessingRun(await rename(sessionId, OUT), "storage is down");
    expect(await lostNotes()).toEqual([false]);
    const back = await rename(sessionId, NAMES);
    expect(await listSessionProblems()).toEqual([]);
    await aggregate(back);
    await failProcessingRun(back, "model broke");
    expect(await listSessionProblems()).toMatchObject([
      { kind: "names", runId: back, error: "model broke", notesLost: true, worldOpen: true },
    ]);
    expect(await countOpenSessionProblems()).toBe(1);

    // Saving the same names starts nothing.
    expect(await saveSpeakerAssignments(sessionId, NAMES, true)).toEqual({
      status: "confirmed",
      runId: null,
    });

    // The world passes over it, and with a later session in it is too late.
    const later = await reachesNext(campaignId, sessionId);
    expect(await lostNotes()).toEqual(["open"]);
    await record(campaignId, later, update([]), noRecap);
    expect(await lostNotes()).toEqual(["too late"]);

    // Run again, the entry's own action, gives it notes.
    const again = await startInferenceRegeneration(sessionId);
    expect(await listSessionProblems()).toEqual([]);
    await aggregate(again);
    expect(await writeUp(again)).toBe(true);
    expect(await currentKinds(sessionId)).toEqual(["session_ledger", "transcript"]);
    expect(await listSessionProblems()).toEqual([]);
  });

  it("lists them too when the voice came back under another name", async () => {
    const { sessionId, campaignId, runId } = await namedRoom();
    await writeUp(runId);
    await setRecap(sessionId, "recap");
    await recordWorldUpdateFailure(campaignId, sessionId, "model gone", 1);
    await failProcessingRun(await rename(sessionId, OUT), "storage is down");
    const renamed = NAMES.with(1, { label: "speaker:2", kind: "guest", name: "May" });
    await failProcessingRun(await rename(sessionId, renamed), "model broke");
    // Its world update was skipped with the notes, so only this entry says
    // what becomes of the session in the world.
    expect(await listFailedWorldUpdates()).toEqual([]);
    expect(await lostNotes()).toEqual(["open"]);
    const later = await unstartedSession(campaignId, 0);
    await record(campaignId, later.sessionId, update([]), noRecap);
    expect(await lostNotes()).toEqual(["too late"]);
  });

  it("goes by the recap while that may hold what a voice left out said", async () => {
    const { sessionId, runId } = await namedRoom();
    await writeUp(runId);
    await setRecap(sessionId, "recap");
    await failProcessingRun(await rename(sessionId, OUT), "storage is down");
    const withoutMae = NAMES.with(1, { label: "speaker:2", kind: "ignore" });
    await failProcessingRun(await rename(sessionId, withoutMae), "model broke");
    expect(await listSessionProblems()).toMatchObject([
      { kind: "names", leftOut: 1, notesLost: false, worldOpen: true },
    ]);
  });

  it("lists a missing recap when a voice comes back after everyone was left out", async () => {
    const { sessionId, campaignId, runId } = await namedRoom();
    await writeUp(runId);
    await setRecap(sessionId, "recap");
    await leaveOut(sessionId);
    expect(await listSessionProblems()).toEqual([]);
    const back = await rename(sessionId, NAMES);
    await aggregate(back);
    await failProcessingRun(back, "model broke");
    const missing = { kind: "names", noRecap: true, notesLost: false, leftOut: 0 };
    expect(await listSessionProblems()).toMatchObject([{ ...missing, worldOpen: true }]);
    // The page's note speaks of no earlier transcript then.
    expect((await getSessionDetail(sessionId))!).toMatchObject({
      recap: null,
      transcriptHasLines: false,
    });

    const later = await reachesNext(campaignId, sessionId);
    await record(campaignId, later, update([]), noRecap);
    expect(await listSessionProblems()).toMatchObject([{ ...missing, worldOpen: false }]);

    // Its own action writes the recap.
    const again = await startInferenceRegeneration(sessionId);
    expect(await useNewNames(again)).toBe(true);
    await aggregate(again);
    expect(await writeUp(again)).toBe(true);
    expect(await listSessionProblems()).toEqual([]);
  });

  // The note on the page of a session without a recap speaks of no earlier
  // transcript: the one it shows was made while everyone was left out.
  it("shows no lines without a recap, whatever re-transcription fails after that", async () => {
    const { sessionId, runId } = await namedRoom();
    await writeUp(runId);
    await setRecap(sessionId, "recap");
    const silent = await leaveOut(sessionId);
    const back = await rename(sessionId, NAMES);
    // The transcript that has the voice's lines again isn't published.
    await aggregate(back);
    expect((await getTranscriptSegments(back)).length).toBeGreaterThan(0);
    await failProcessingRun(back, "model broke");
    const shown = async () => {
      const [current] = (await artifactsOf(sessionId)).filter(
        ({ kind, isCurrent }) => kind === "transcript" && isCurrent,
      );
      const { recap, transcriptHasLines } = (await getSessionDetail(sessionId))!;
      return { by: current?.generatedByRunId, recap, transcriptHasLines };
    };
    const empty = { by: silent, recap: null, transcriptHasLines: false };
    expect(await shown()).toEqual(empty);

    const refs = CLIPS.map(({ label, ...ref }) => ({ ...ref, userId: label }));
    // It fails before its transcript is put together, and after.
    await failProcessingRun(await startTranscriptRegeneration(sessionId, refs), "whisper broke");
    expect(await shown()).toEqual(empty);
    const again = await startTranscriptRegeneration(sessionId, refs);
    for (const { segmentId } of CLIPS) await transcribeClip(sessionId, segmentId);
    await aggregate(again);
    await failProcessingRun(again, "model broke");
    expect(await getFailedRegeneration(sessionId)).toMatchObject({ kind: "retranscription" });
    expect(await shown()).toEqual(empty);
  });

  it("offers no world update again while the notes are lost", async () => {
    const { sessionId, campaignId, runId } = await namedRoom();
    await writeUp(runId);
    await setRecap(sessionId, "recap");
    await recordWorldUpdateFailure(campaignId, sessionId, "model gone", 1);
    await failProcessingRun(await rename(sessionId, OUT), "storage is down");
    await failProcessingRun(await rename(sessionId, NAMES), "model broke");
    // Libby settled it with the notes (skipWithoutNotes); one from before that
    // is still failed.
    expect(await worldStatus(sessionId)).toBe("skipped");
    await db
      .update(worldUpdates)
      .set({ status: "failed" })
      .where(eq(worldUpdates.sessionId, sessionId));
    expect(await getWorldUpdateRetry(sessionId)).toBe("notes-withheld");
    // Listed for its notes only.
    expect(await listFailedWorldUpdates()).toEqual([]);
    expect(await countOpenSessionProblems()).toBe(1);

    const again = await startInferenceRegeneration(sessionId);
    await aggregate(again);
    await writeUp(again);
    await setRecap(sessionId, "recap");
    expect(await nextWorldStep(campaignId)).toMatchObject({ kind: "next", sessionId });
  });

  it("retires those of a run that publishes the recap it had", async () => {
    const { sessionId, runId } = await namedRoom();
    await storeRunLedger(runId, artifactWrite("ledger"));
    await storeRunRecap(runId, "recap", {} as SessionRecap);
    await saveSpeakerAssignments(sessionId, OUT, true);
    expect(await useNewNames(runId)).toBe(true);
    expect(await failProcessingRun(runId, "storage is down")).toBe("published");
    expect(await currentKinds(sessionId)).toEqual(["transcript"]);
  });

  it("keeps the notes while someone is still in the game", async () => {
    const { sessionId, runId } = await namedRoom();
    await writeUp(runId);
    await failProcessingRun(await rename(sessionId, ONLY_MAE), "storage is down");
    expect(await currentKinds(sessionId)).toEqual(["session_ledger", "transcript"]);
  });
});
