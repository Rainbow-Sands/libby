import { eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { parkRun } from "./billing-waits.ts";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import {
  completeProcessingRun,
  failProcessingRun,
  reconcilePendingJobs,
  startInferenceRegeneration,
  storeRunLedger,
  storeRunRecap,
} from "./processing-runs.ts";
import { getPreviousSessionNotes, getSessionArtifactRefs, getSessionDetail } from "./queries.ts";
import { lastMentioned, nextRecapLinkStep, recordRecapLinks } from "./recap-link-store.ts";
import { sessionArtifacts, sessionNamings, sessions, worldUpdates } from "./schema.ts";
import { countOpenSessionProblems, listSessionProblems } from "./session-problems.ts";
import type { SessionRecap } from "./session-notes.ts";
import {
  getLeftOutClips,
  getSessionSpeakers,
  saveSpeakerAssignments,
  useNewNames,
  type SpeakerChoice,
} from "./speakers.ts";
import {
  artifactWrite,
  jobs,
  segment,
  session,
  silenceClips,
  transcribeClip,
  artifactsOf,
} from "./testing/fixtures.ts";
import { CLIPS, NAMES, aggregate, named, namedRoom, writeUp } from "./testing/room-fixtures.ts";
import {
  findPageId,
  noRecap,
  page,
  record,
  setRecap,
  unstartedSession,
  update,
} from "./testing/world-fixtures.ts";
import {
  failRunWithoutSpeech,
  failSegmentTranscription,
  startTranscriptRegeneration,
} from "./transcription.ts";
import { putAwayNotes, skipWithoutNotes } from "./world-requeue.ts";
import {
  getWorldPage,
  getWorldUpdateRetry,
  listFailedWorldUpdates,
  lockWorld,
  markWorldUpdateSkipped,
  nextWorldStep,
  recordWorldUpdate,
  recordWorldUpdateFailure,
  retryWorldUpdate,
} from "./world-store.ts";

// What was written before a voice was left out in Who's who, until it is
// rewritten or the voice is brought back.

// NAMES leaves out speaker:3 from the start; these leave out Aunt Mae too.
const WITHOUT_MAE: SpeakerChoice[] = NAMES.with(1, { label: "speaker:2", kind: "ignore" });
const EVERYONE_OUT: SpeakerChoice[] = NAMES.map(({ label }) => ({ label, kind: "ignore" }));

async function finishedRoom() {
  const room = await namedRoom();
  await writeUp(room.runId);
  await setRecap(room.sessionId, "recap");
  return room;
}

async function save(sessionId: string, names: SpeakerChoice[]): Promise<string | null> {
  const saved = await saveSpeakerAssignments(sessionId, names, true);
  if (saved.status !== "confirmed") throw new Error(saved.status);
  return saved.runId;
}

async function failedRewrite(sessionId: string, names = WITHOUT_MAE) {
  expect(await failProcessingRun((await save(sessionId, names))!, "model broke")).toBeTruthy();
}

const leftOut = async (sessionId: string) => {
  const { recapLeftOut, recordLeftOut, recapRenamed, notesWithheld } =
    (await getSessionDetail(sessionId))!;
  return { recapLeftOut, recordLeftOut, recapRenamed, notesWithheld };
};
const NOBODY = { recapLeftOut: 0, recordLeftOut: 0, recapRenamed: false, notesWithheld: false };
const ONE = { recapLeftOut: 1, recordLeftOut: 1, recapRenamed: false, notesWithheld: true };

const worldStatus = async (sessionId: string) =>
  (await db.select().from(worldUpdates).where(eq(worldUpdates.sessionId, sessionId)))[0]?.status;

const clips = async (sessionId: string) =>
  [...((await getLeftOutClips([sessionId])).get(sessionId) ?? [])].toSorted();

const queued = async () => (await jobs(JOB_QUEUES.updateCampaignWorld)).length;

const failed = async () => (await listFailedWorldUpdates()).map(({ retry }) => retry);

const listed = async () =>
  (await listSessionProblems()).map(({ kind, leftOut: voices, worldOpen }) => ({
    kind,
    voices,
    worldOpen,
  }));

// Nobody left out, so a run that hears no speech keeps the notes (retireNotes).
const EVERYONE_IN = named("Mae");
const OUT_AGAIN: SpeakerChoice[] = EVERYONE_IN.map((choice) =>
  choice.label === "speaker:2" ? { label: choice.label, kind: "ignore" } : choice,
);

const OUT_THIRD: SpeakerChoice[] = EVERYONE_IN.with(2, {
  label: "speaker:3",
  kind: "ignore",
} as never);

async function roomWithEveryoneIn() {
  const room = await finishedRoom();
  const rewrite = (await save(room.sessionId, EVERYONE_IN))!;
  await aggregate(rewrite);
  await writeUp(rewrite);
  await setRecap(room.sessionId, "recap");
  return room;
}

const retranscribe = (sessionId: string) =>
  startTranscriptRegeneration(
    sessionId,
    CLIPS.map(({ label, ...ref }) => ({ ...ref, userId: label })),
  );

// Transcribes everything again, and this time Whisper hears nothing.
async function hearNothing(sessionId: string): Promise<string> {
  const runId = await retranscribe(sessionId);
  for (const { segmentId } of CLIPS) await transcribeClip(sessionId, segmentId);
  await silenceClips(sessionId);
  return runId;
}

async function finishWithoutSpeech(sessionId: string): Promise<void> {
  const runId = await hearNothing(sessionId);
  await aggregate(runId);
  expect(await completeProcessingRun(runId)).toBe(true);
}

const notesInUse = async (sessionId: string) =>
  (await artifactsOf(sessionId)).filter(
    ({ kind, isCurrent }) => kind === "session_ledger" && isCurrent,
  ).length;

describe("the clips of a left out voice", () => {
  it("go by the voice, never by its name", async () => {
    const { sessionId } = await finishedRoom();
    expect(await clips(sessionId)).toEqual(["turn-00003"]);
    // Two voices with one name: only the one left out is hidden.
    await save(sessionId, named("Mae"));
    expect(await clips(sessionId)).toEqual([]);
    await save(sessionId, named("Mae").with(0, { label: "speaker:1", kind: "ignore" } as never));
    expect(await clips(sessionId)).toEqual(["turn-00001"]);
  });

  it("are told at once, with no run, and no more once the voice is back", async () => {
    const { sessionId } = await namedRoom();
    await saveSpeakerAssignments(sessionId, WITHOUT_MAE, false);
    expect(await clips(sessionId)).toEqual(["turn-00002", "turn-00003"]);
    await saveSpeakerAssignments(sessionId, NAMES, false);
    expect(await clips(sessionId)).toEqual(["turn-00003"]);
  });
});

describe("a recap and notes from before a voice was left out", () => {
  it("are known while the rewrite runs, and until it is done", async () => {
    const { sessionId } = await finishedRoom();
    expect(await leftOut(sessionId)).toEqual(NOBODY);
    const rewrite = (await save(sessionId, WITHOUT_MAE))!;
    expect(await leftOut(sessionId)).toEqual(ONE);
    await aggregate(rewrite);
    await writeUp(rewrite, "without Mae");
    expect(await leftOut(sessionId)).toEqual(NOBODY);
  });

  it("are known after the rewrite failed, until the voice is back", async () => {
    const { sessionId } = await finishedRoom();
    await failedRewrite(sessionId);
    expect(await leftOut(sessionId)).toEqual(ONE);
    expect(await save(sessionId, NAMES)).toBeNull();
    expect(await leftOut(sessionId)).toEqual(NOBODY);
  });

  it("count the voices, and tell a changed name apart", async () => {
    const { sessionId } = await finishedRoom();
    await failedRewrite(
      sessionId,
      NAMES.with(1, { label: "speaker:2", kind: "guest", name: "May" }),
    );
    expect(await leftOut(sessionId)).toEqual({ ...NOBODY, recapRenamed: true });
    await failedRewrite(sessionId, WITHOUT_MAE.with(0, { ...named("Mira")[0]! }));
    expect(await leftOut(sessionId)).toEqual({ ...ONE, recapRenamed: true });
    await failedRewrite(sessionId, EVERYONE_OUT);
    // Its notes were retired with it (failProcessingRun).
    expect(await leftOut(sessionId)).toMatchObject({ recapLeftOut: 2, recordLeftOut: 0 });
  });

  it("are known when the names were saved before Libby kept them", async () => {
    const { sessionId } = await finishedRoom();
    await db.delete(sessionNamings);
    await failedRewrite(sessionId);
    expect(await leftOut(sessionId)).toEqual(ONE);
  });

  it("say when no voice is left to show a line of", async () => {
    const { sessionId } = await finishedRoom();
    const everyone = async () => (await getSessionDetail(sessionId))!.everyoneLeftOut;
    expect(await everyone()).toBe(false);
    await failedRewrite(sessionId, EVERYONE_OUT);
    expect(await everyone()).toBe(true);
    await save(sessionId, WITHOUT_MAE);
    expect(await everyone()).toBe(false);
  });

  it("claim nothing when the names they were written with aren't known", async () => {
    const { sessionId } = await finishedRoom();
    await failedRewrite(sessionId);
    await db.delete(sessionNamings);
    // Neither can Libby tell that they are clean, so nothing else reads them.
    expect(await leftOut(sessionId)).toEqual({ ...NOBODY, notesWithheld: true });
    expect((await getSessionDetail(sessionId))!.recapNamesBehind).toBe(true);
    // The lines are hidden all the same.
    expect((await getLeftOutClips([sessionId])).get(sessionId)).toContain("turn-00002");
  });

  it("are used as before when the names aren't known but nobody is left out", async () => {
    const { sessionId } = await finishedRoom();
    await failedRewrite(sessionId, named("Mae"));
    await db.delete(sessionNamings);
    expect(await leftOut(sessionId)).toEqual(NOBODY);
    expect((await getSessionDetail(sessionId))!.recapNamesBehind).toBe(true);
    // Nor when they are the ones the recap has.
    const same = await finishedRoom();
    await db.delete(sessionNamings);
    expect(await leftOut(same.sessionId)).toEqual(NOBODY);
  });

  it("are told apart when a run that went back publishes the recap it had", async () => {
    for (const rewritesNotes of [false, true]) {
      const { sessionId, runId } = await namedRoom();
      await storeRunLedger(runId, artifactWrite("ledger"));
      await storeRunRecap(runId, "recap", {} as SessionRecap);
      await saveSpeakerAssignments(sessionId, WITHOUT_MAE, true);
      expect(await useNewNames(runId)).toBe(true);
      await aggregate(runId);
      if (rewritesNotes) await storeRunLedger(runId, artifactWrite("ledger"));
      expect(await failProcessingRun(runId, "model broke")).toBe("published");
      expect(await leftOut(sessionId)).toEqual({ ...ONE, recordLeftOut: rewritesNotes ? 0 : 1 });
    }
  });
});

describe("Ask Libby and the next session", () => {
  it("get neither recap nor notes until the voice is back", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    await db.execute(
      sql`update sessions set started_at = now() - interval '9 days' where id = ${sessionId}`,
    );
    const next = await unstartedSession(campaignId, 1);
    const withheld = async () =>
      (await getSessionArtifactRefs(campaignId, [sessionId])).get(sessionId)!.notesWithheld;
    const previous = async () => (await getPreviousSessionNotes(next.sessionId))!;
    // The next session's run may read the notes at any of these times.
    expect(await withheld()).toBe(false);
    expect(await previous()).toMatchObject({ recap: "recap", recapSections: expect.anything() });

    await failedRewrite(sessionId);
    expect(await withheld()).toBe(true);
    expect(await previous()).toMatchObject({ recap: null, recapSections: null });

    await save(sessionId, NAMES);
    expect(await withheld()).toBe(false);
    expect(await previous()).toMatchObject({ recap: "recap", recapSections: expect.anything() });
  });
});

describe("the world and a voice left out since the notes were written", () => {
  it("waits for the rewrite, then takes the new notes", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    const rewrite = (await save(sessionId, WITHOUT_MAE))!;
    expect(await nextWorldStep(campaignId)).toEqual({ kind: "waiting", sessionId });
    await aggregate(rewrite);
    await parkRun(rewrite, "summarizing");
    expect(await nextWorldStep(campaignId)).toEqual({ kind: "billing", sessionId });
  });

  it("no longer waits for billing once the voice is back", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    const rewrite = (await save(sessionId, WITHOUT_MAE))!;
    await aggregate(rewrite);
    await parkRun(rewrite, "summarizing");
    await save(sessionId, NAMES);
    await aggregate(rewrite);
    await parkRun(rewrite, "summarizing");
    expect(await nextWorldStep(campaignId)).toMatchObject({ kind: "next", sessionId });
  });

  it("passes over it when the rewrite failed, and takes it once rewritten", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    await failedRewrite(sessionId);
    expect(await nextWorldStep(campaignId)).toEqual({ kind: "skip", sessionId });
    await markWorldUpdateSkipped(campaignId, sessionId);

    const again = await startInferenceRegeneration(sessionId);
    expect(await useNewNames(again)).toBe(true);
    await aggregate(again);
    await writeUp(again, "without Mae");
    await setRecap(sessionId, "without Mae");
    expect(await nextWorldStep(campaignId)).toMatchObject({ kind: "next", sessionId });
  });

  it("takes it with its old notes when the voice is back before a later session", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    await failedRewrite(sessionId);
    await markWorldUpdateSkipped(campaignId, sessionId);
    const before = await queued();
    expect(await save(sessionId, NAMES)).toBeNull();
    expect(await worldStatus(sessionId)).toBe("pending");
    expect(await queued()).toBe(before + 1);
    expect(await nextWorldStep(campaignId)).toMatchObject({ kind: "next", sessionId });
  });

  it("takes it with its old notes when the voice is back under another name", async () => {
    for (const fail of [
      (runId: string) => failProcessingRun(runId, "model broke"),
      failRunWithoutSpeech,
    ]) {
      const { sessionId, campaignId } = await finishedRoom();
      await failedRewrite(sessionId);
      await markWorldUpdateSkipped(campaignId, sessionId);
      const run = (await save(sessionId, named("May")))!;
      expect(await worldStatus(sessionId)).toBe("skipped");
      await fail(run);
      expect(await worldStatus(sessionId)).toBe("pending");
      expect(await nextWorldStep(campaignId)).toMatchObject({ kind: "next", sessionId });
    }
  });

  it("takes it with its old notes when the run hears no speech and the voice is back", async () => {
    const { sessionId, campaignId } = await roomWithEveryoneIn();
    await failedRewrite(sessionId, OUT_AGAIN);
    await markWorldUpdateSkipped(campaignId, sessionId);
    const run = await hearNothing(sessionId);
    await save(sessionId, named("May"));
    await aggregate(run);
    expect(await worldStatus(sessionId)).toBe("skipped");
    const before = await queued();
    expect(await completeProcessingRun(run)).toBe(true);
    expect(await worldStatus(sessionId)).toBe("pending");
    expect(await queued()).toBe(before + 1);
    expect(await nextWorldStep(campaignId)).toMatchObject({ kind: "next", sessionId });
  });

  it("leaves a run without speech alone when the world has the session, or it has no notes", async () => {
    const applied = await roomWithEveryoneIn();
    await record(applied.campaignId, applied.sessionId, update([]), noRecap);
    const noNotes = await roomWithEveryoneIn();
    await db
      .update(sessionArtifacts)
      .set({ isCurrent: false })
      .where(eq(sessionArtifacts.sessionId, noNotes.sessionId));
    await markWorldUpdateSkipped(noNotes.campaignId, noNotes.sessionId);
    for (const [{ sessionId }, status] of [
      [applied, "done"],
      [noNotes, "skipped"],
    ] as const) {
      const run = await hearNothing(sessionId);
      await aggregate(run);
      const before = await queued();
      expect(await completeProcessingRun(run)).toBe(true);
      expect(await worldStatus(sessionId)).toBe(status);
      expect(await queued()).toBe(before);
    }
  });

  it("takes it with its old notes when no clip could be transcribed and the voice is back", async () => {
    const { sessionId, campaignId } = await roomWithEveryoneIn();
    await failedRewrite(sessionId, OUT_AGAIN);
    await markWorldUpdateSkipped(campaignId, sessionId);
    const run = await retranscribe(sessionId);
    await save(sessionId, named("May"));
    expect(await worldStatus(sessionId)).toBe("skipped");
    for (const { segmentId } of CLIPS) {
      const jobId = (await segment(sessionId, segmentId))!.transcriptionJobId!;
      await failSegmentTranscription(jobId, run, sessionId, segmentId, "whisper gave up");
    }
    expect((await session(sessionId)).activeRunId).toBeNull();
    expect(await worldStatus(sessionId)).toBe("pending");
  });

  it("puts away notes from before the names their run's transcript has", async () => {
    const { sessionId, runId } = await namedRoom();
    await storeRunLedger(runId, artifactWrite("ledger"));
    await storeRunRecap(runId, "recap", {} as SessionRecap);
    await saveSpeakerAssignments(sessionId, WITHOUT_MAE, true);
    expect(await useNewNames(runId)).toBe(true);
    await aggregate(runId);
    expect(await failProcessingRun(runId, "model broke")).toBe("published");
    await finishWithoutSpeech(sessionId);
    expect(await notesInUse(sessionId)).toBe(0);
  });

  it("stays past it when a rewrite fails and the voice is still left out", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    await failedRewrite(sessionId);
    await markWorldUpdateSkipped(campaignId, sessionId);
    await failProcessingRun(await startInferenceRegeneration(sessionId), "model broke");
    expect(await worldStatus(sessionId)).toBe("skipped");
  });

  it("can't run a failed update again until the notes can be used", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    await recordWorldUpdateFailure(campaignId, sessionId, "model gone", 1);
    expect(await failed()).toEqual(["available"]);
    expect(await countOpenSessionProblems()).toBe(1);

    await failedRewrite(sessionId);
    // Listed once, for its recap.
    expect(await failed()).toEqual([]);
    expect(await countOpenSessionProblems()).toBe(1);
    expect(await getWorldUpdateRetry(sessionId)).toBe("notes-withheld");
    expect(await retryWorldUpdate(sessionId)).toEqual({ kind: "notes-withheld" });
    expect(await worldStatus(sessionId)).toBe("failed");

    // The voice is back: listed again.
    await save(sessionId, NAMES);
    expect(await failed()).toEqual(["available"]);

    // Rewritten without it: back in line by itself.
    await failedRewrite(sessionId);
    const again = await startInferenceRegeneration(sessionId);
    expect(await useNewNames(again)).toBe(true);
    await aggregate(again);
    await writeUp(again, "without Mae");
    expect(await worldStatus(sessionId)).toBe("pending");
  });

  it("leaves it out when a later session joined before the voice came back", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    await db.execute(
      sql`update sessions set started_at = now() - interval '9 days' where id = ${sessionId}`,
    );
    await failedRewrite(sessionId);
    await markWorldUpdateSkipped(campaignId, sessionId);
    const later = await unstartedSession(campaignId, 1);
    expect(await record(campaignId, later.sessionId, update([]), noRecap)).toBe("recorded");
    await save(sessionId, NAMES);
    expect(await worldStatus(sessionId)).toBe("skipped");
    expect(await nextWorldStep(campaignId)).toEqual({ kind: "finished" });
  });

  it("writes nothing from notes read before the voice was left out", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    const step = await nextWorldStep(campaignId);
    if (step.kind !== "next") throw new Error(step.kind);
    await failedRewrite(sessionId);
    const write = () =>
      recordWorldUpdate(campaignId, sessionId, update([]), noRecap, [], step.worldVersion);
    expect(await write()).toBe("stale");
    expect(await worldStatus(sessionId)).toBeUndefined();
    await save(sessionId, NAMES);
    expect(await write()).toBe("recorded");
  });

  it("writes nothing from old notes when the rewrite finished meanwhile", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    const step = await nextWorldStep(campaignId);
    if (step.kind !== "next") throw new Error(step.kind);
    const rewrite = (await save(sessionId, WITHOUT_MAE))!;
    await aggregate(rewrite);
    await writeUp(rewrite, "without Mae");
    await setRecap(sessionId, "without Mae");
    const write = (from: typeof step) =>
      recordWorldUpdate(
        campaignId,
        sessionId,
        update([]),
        noRecap,
        [],
        from.worldVersion,
        from.ledgerArtifact.id,
      );
    // The new notes are fine, but they aren't the ones this was written from.
    expect(await write(step)).toBe("stale");
    const again = await nextWorldStep(campaignId);
    if (again.kind !== "next") throw new Error(again.kind);
    expect(await write(again)).toBe("recorded");
  });

  it("quotes its recap on no page until the voice is back", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    await setRecap(sessionId, "The bakery burned down.");
    const met = page("Bakery", "location", null, ["It burned down."], "A bakery.");
    expect(await record(campaignId, sessionId, update([met]), noRecap)).toBe("recorded");
    const quoted = async () =>
      (await getWorldPage(campaignId, "bakery", null))!.mentions.map((said) => said.sessionId);
    // Links the recap as the worker does; the choice may be saved meanwhile.
    const link = async (meanwhile: () => Promise<unknown>) => {
      const step = await nextRecapLinkStep(campaignId);
      if (step.kind !== "next") throw new Error(step.kind);
      await meanwhile();
      await recordRecapLinks(campaignId, sessionId, step.recapHash, step.recapSections, [
        {
          slug: "bakery",
          pageId: await findPageId(campaignId, "bakery"),
          field: "recap",
          phrase: "bakery",
          occurrence: 1,
        },
      ]);
    };
    await link(() => failedRewrite(sessionId));
    expect(await quoted()).toEqual([]);
    expect([...(await lastMentioned(campaignId)).values()]).toEqual([]);
    expect((await nextRecapLinkStep(campaignId)).kind).toBe("finished");
    await save(sessionId, NAMES);
    expect(await quoted()).toEqual([sessionId]);
    expect([...(await lastMentioned(campaignId)).values()]).toEqual([sessionId]);
  });

  it("can't take it in while the voice is being left out", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    const step = await nextWorldStep(campaignId);
    if (step.kind !== "next") throw new Error(step.kind);
    const [outcome] = await Promise.all([
      recordWorldUpdate(campaignId, sessionId, update([]), noRecap, [], step.worldVersion),
      save(sessionId, WITHOUT_MAE),
    ]);
    // Whichever came first, the world has it only from before the choice.
    expect(await worldStatus(sessionId)).toBe(outcome === "recorded" ? "done" : undefined);
    expect((await session(sessionId)).activeRunId).toBeTruthy();
  });

  it("makes the choice wait while the world is taking the session in", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    const { promise: written, resolve: write } = Promise.withResolvers<void>();
    const { promise: holding, resolve: held } = Promise.withResolvers<void>();
    // As recordWorldUpdate, between its check of the notes and its commit.
    const taking = db.transaction(async (tx) => {
      await lockWorld(tx, campaignId);
      held();
      await written;
    });
    await holding;
    let saved = false;
    const saving = save(sessionId, WITHOUT_MAE).then(() => (saved = true));
    await vi.waitFor(async () => {
      const waiting = await db.execute(sql`
        select 1 from pg_stat_activity
        where datname = current_database() and wait_event = 'advisory'`);
      expect(waiting.length).toBe(1);
    });
    expect(saved).toBe(false);
    write();
    await Promise.all([taking, saving]);
    expect((await session(sessionId)).activeRunId).toBeTruthy();
  });
});

const keptByWorld = async (sessionId: string) => (await getSessionDetail(sessionId))!.worldLeftOut;

// The voices Who's who warns about when they are left out.
const usedByWorld = async (sessionId: string) =>
  (await getSessionSpeakers(sessionId))!.speakers
    .filter(({ inWorld }) => inWorld)
    .map(({ label }) => label);

describe("a voice left out after the world had the session", () => {
  it("is known from the notes the world has, whatever is written later", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    expect(await usedByWorld(sessionId)).toEqual([]);
    await record(campaignId, sessionId, update([]), noRecap);
    expect(await usedByWorld(sessionId)).toEqual(["speaker:1", "speaker:2"]);
    // speaker:3 was left out before.
    expect(await keptByWorld(sessionId)).toBe(0);

    const rewrite = (await save(sessionId, WITHOUT_MAE))!;
    expect(await keptByWorld(sessionId)).toBe(1);
    await aggregate(rewrite);
    await writeUp(rewrite, "without Mae");
    // The new recap and notes are clean; the world pages aren't.
    expect(await leftOut(sessionId)).toEqual(NOBODY);
    expect(await keptByWorld(sessionId)).toBe(1);

    await failedRewrite(sessionId, EVERYONE_OUT);
    expect(await keptByWorld(sessionId)).toBe(2);
    await save(sessionId, NAMES);
    expect(await keptByWorld(sessionId)).toBe(0);
  });

  it("is nobody when the world took the session without it, or doesn't have it", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    const rewrite = (await save(sessionId, WITHOUT_MAE))!;
    expect(await keptByWorld(sessionId)).toBe(0);
    await aggregate(rewrite);
    await writeUp(rewrite, "without Mae");
    await setRecap(sessionId, "without Mae");
    await record(campaignId, sessionId, update([]), noRecap);
    expect(await keptByWorld(sessionId)).toBe(0);

    const skipped = await finishedRoom();
    await failedRewrite(skipped.sessionId);
    await markWorldUpdateSkipped(skipped.campaignId, skipped.sessionId);
    expect(await keptByWorld(skipped.sessionId)).toBe(0);
    expect(await usedByWorld(skipped.sessionId)).toEqual([]);
  });

  it("isn't one the world never had, brought back and left out again", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    await record(campaignId, sessionId, update([]), noRecap);
    const rewrite = (await save(sessionId, EVERYONE_IN))!;
    await aggregate(rewrite);
    await writeUp(rewrite, "with everyone");
    expect(await usedByWorld(sessionId)).toEqual(["speaker:1", "speaker:2"]);
    await failedRewrite(sessionId, NAMES);
    expect(await keptByWorld(sessionId)).toBe(0);
  });

  it("is one that only the recap had, or only the notes", async () => {
    // The run wrote notes with other names than the recap it had, and kept
    // that recap when it couldn't finish another one.
    async function mixed(before: SpeakerChoice[], after: SpeakerChoice[]) {
      const { sessionId, campaignId } = await finishedRoom();
      const run = (await save(sessionId, before))!;
      await aggregate(run);
      await storeRunLedger(run, artifactWrite("ledger"));
      await storeRunRecap(run, "before", {} as SessionRecap);
      await save(sessionId, after);
      await useNewNames(run);
      await aggregate(run);
      await storeRunLedger(run, artifactWrite("later-ledger"));
      expect(await failProcessingRun(run, "model broke")).toBeTruthy();
      // The world takes it once everyone is back, though that rewrite fails.
      if (after !== EVERYONE_IN) await failedRewrite(sessionId, EVERYONE_IN);
      await record(campaignId, sessionId, update([]), noRecap);
      expect(await usedByWorld(sessionId)).toEqual(["speaker:1", "speaker:2", "speaker:3"]);
      await failedRewrite(sessionId, NAMES);
      expect(await keptByWorld(sessionId)).toBe(1);
    }
    await mixed(EVERYONE_IN, OUT_THIRD);
    await mixed(OUT_THIRD, EVERYONE_IN);
  });

  it("is known in Who's who from the names it still has, before any were kept", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    await record(campaignId, sessionId, update([]), noRecap);
    await db.delete(sessionNamings);
    expect(await usedByWorld(sessionId)).toEqual(["speaker:1", "speaker:2"]);
    await failedRewrite(sessionId);
    expect(await keptByWorld(sessionId)).toBe(1);
  });

  it("is nobody when the names it was written with aren't known", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    await record(campaignId, sessionId, update([]), noRecap);
    await failedRewrite(sessionId);
    await db.delete(sessionNamings);
    expect(await keptByWorld(sessionId)).toBe(0);
  });
});

describe("the old notes of a session without speech", () => {
  it("are put away with the choice itself, and never deleted", async () => {
    const { sessionId, campaignId } = await roomWithEveryoneIn();
    await recordWorldUpdateFailure(campaignId, sessionId, "model gone", 1);
    await finishWithoutSpeech(sessionId);
    expect(await notesInUse(sessionId)).toBe(1);
    expect(await failed()).toEqual(["available"]);
    const stored = (await artifactsOf(sessionId)).length;

    const rewrite = (await save(sessionId, OUT_AGAIN))!;
    expect(await notesInUse(sessionId)).toBe(0);
    expect((await artifactsOf(sessionId)).length).toBe(stored);
    expect((await getSessionDetail(sessionId))!.notesWithheld).toBe(false);
    // Nor does it matter that the rewrite fails: nothing is left to run again.
    expect(await failProcessingRun(rewrite, "storage is down")).toBe("failed");
    expect(await worldStatus(sessionId)).toBe("skipped");
    expect(await failed()).toEqual([]);
    expect(await listed()).toEqual([]);
    expect(await countOpenSessionProblems()).toBe(0);
  });

  it("give the world nothing when they were read before the choice", async () => {
    const { sessionId, campaignId } = await roomWithEveryoneIn();
    await finishWithoutSpeech(sessionId);
    const step = await nextWorldStep(campaignId);
    if (step.kind !== "next") throw new Error(step.kind);
    const rewrite = (await save(sessionId, OUT_AGAIN))!;
    const write = () =>
      recordWorldUpdate(
        campaignId,
        sessionId,
        update([]),
        noRecap,
        [],
        step.worldVersion,
        step.ledgerArtifact.id,
      );
    expect(await write()).toBe("stale");
    await aggregate(rewrite);
    expect(await completeProcessingRun(rewrite)).toBe(true);
    expect(await write()).toBe("stale");
    // Starting again ends there: the session is passed over, not read again.
    expect((await nextWorldStep(campaignId)).kind).toBe("skip");
    await markWorldUpdateSkipped(campaignId, sessionId);
    expect(await write()).not.toBe("recorded");
    expect((await nextWorldStep(campaignId)).kind).toBe("finished");
  });

  it("leave nothing to run again when the last attempt fails after them", async () => {
    const { sessionId, campaignId } = await roomWithEveryoneIn();
    await finishWithoutSpeech(sessionId);
    await recordWorldUpdateFailure(campaignId, sessionId, "model gone", 3);
    await save(sessionId, OUT_AGAIN);
    expect(await recordWorldUpdateFailure(campaignId, sessionId, "model gone", 3)).toEqual({
      status: "pending",
      attempts: 2,
    });
    expect(await recordWorldUpdateFailure(campaignId, sessionId, "model gone", 3)).toEqual({
      status: "skipped",
      attempts: 3,
    });
    expect(await failed()).toEqual([]);
  });

  it("leave nothing to run again when the last attempt fails at the same moment", async () => {
    for (let round = 0; round < 8; round++) {
      const { sessionId, campaignId } = await roomWithEveryoneIn();
      await finishWithoutSpeech(sessionId);
      const run = round % 2 ? await hearNothing(sessionId) : null;
      if (run) await save(sessionId, OUT_AGAIN);
      await Promise.all([
        recordWorldUpdateFailure(campaignId, sessionId, "model gone", 1),
        run ? failProcessingRun(run, "storage is down") : save(sessionId, OUT_AGAIN),
      ]);
      expect(await notesInUse(sessionId)).toBe(0);
      expect(await worldStatus(sessionId)).toBe("skipped");
    }
  });

  it("wait for a last attempt that is failing, and then settle it", async () => {
    const { sessionId, campaignId } = await roomWithEveryoneIn();
    await finishWithoutSpeech(sessionId);
    await hearNothing(sessionId);
    await save(sessionId, OUT_AGAIN);
    // The run's end holds the session but hasn't put the notes away yet.
    const { promise: ending, resolve: end } = Promise.withResolvers<void>();
    const { promise: holding, resolve: held } = Promise.withResolvers<void>();
    const putting = db.transaction(async (tx) => {
      await tx.update(sessions).set({ activeRunId: null }).where(eq(sessions.id, sessionId));
      held();
      await ending;
      await putAwayNotes(tx, sessionId);
      await skipWithoutNotes(tx, sessionId);
    });
    await holding;
    const failing = recordWorldUpdateFailure(campaignId, sessionId, "model gone", 1);
    try {
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`
          select 1 from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`);
        expect(waiting.length).toBe(1);
      });
    } finally {
      end();
    }
    await putting;
    expect(await failing).toEqual({ status: "skipped", attempts: 1 });
  });

  it("go with a failed world update when everyone is left out and the rewrite fails", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    await recordWorldUpdateFailure(campaignId, sessionId, "model gone", 1);
    await failedRewrite(sessionId, EVERYONE_OUT);
    expect(await notesInUse(sessionId)).toBe(0);
    expect(await worldStatus(sessionId)).toBe("skipped");
    expect(await failed()).toEqual([]);
  });

  it("stay when only a name changes", async () => {
    const { sessionId, campaignId } = await roomWithEveryoneIn();
    await recordWorldUpdateFailure(campaignId, sessionId, "model gone", 1);
    await finishWithoutSpeech(sessionId);
    const run = (await save(sessionId, named("May")))!;
    await aggregate(run);
    expect(await completeProcessingRun(run)).toBe(true);
    expect(await notesInUse(sessionId)).toBe(1);
    expect(await worldStatus(sessionId)).toBe("failed");
  });

  it("stay with a voice left out all along, and its session rejoins the world", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    await failedRewrite(sessionId);
    await markWorldUpdateSkipped(campaignId, sessionId);
    const run = await hearNothing(sessionId);
    // speaker:3 stays left out, as when the notes were written.
    await save(sessionId, NAMES.with(1, { label: "speaker:2", kind: "guest", name: "May" }));
    await aggregate(run);
    expect(await completeProcessingRun(run)).toBe(true);
    expect(await notesInUse(sessionId)).toBe(1);
    expect(await worldStatus(sessionId)).toBe("pending");
  });

  it.each([
    ["fails", (runId: string) => failProcessingRun(runId, "storage is down")],
    ["finds no speech with gaps", failRunWithoutSpeech],
  ])("are left to a run that is going, and put away when it %s", async (_case, fail) => {
    const { sessionId, campaignId } = await roomWithEveryoneIn();
    await recordWorldUpdateFailure(campaignId, sessionId, "model gone", 1);
    await finishWithoutSpeech(sessionId);
    const run = await hearNothing(sessionId);
    expect(await save(sessionId, OUT_AGAIN)).toBe(run);
    expect(await notesInUse(sessionId)).toBe(1);
    await fail(run);
    expect(await notesInUse(sessionId)).toBe(0);
    expect(await worldStatus(sessionId)).toBe("skipped");
    expect(await countOpenSessionProblems()).toBe(0);
  });

  it("stay when the voice is back before the run that is going fails", async () => {
    const { sessionId } = await roomWithEveryoneIn();
    await finishWithoutSpeech(sessionId);
    const run = await hearNothing(sessionId);
    await save(sessionId, OUT_AGAIN);
    await save(sessionId, EVERYONE_IN);
    await failProcessingRun(run, "storage is down");
    expect(await notesInUse(sessionId)).toBe(1);
  });

  it("are put away when a run without speech is published after the voice was left out", async () => {
    const { sessionId, campaignId } = await roomWithEveryoneIn();
    await recordWorldUpdateFailure(campaignId, sessionId, "model gone", 1);
    const run = await hearNothing(sessionId);
    await save(sessionId, OUT_AGAIN);
    await aggregate(run);
    expect(await completeProcessingRun(run)).toBe(true);
    expect(await notesInUse(sessionId)).toBe(0);
    expect(await worldStatus(sessionId)).toBe("skipped");
  });

  it("are put away at the start when an earlier version left them", async () => {
    const { sessionId, campaignId } = await roomWithEveryoneIn();
    await recordWorldUpdateFailure(campaignId, sessionId, "model gone", 1);
    await finishWithoutSpeech(sessionId);
    const fine = await roomWithEveryoneIn();
    // A run that is going decides at its end.
    const going = await roomWithEveryoneIn();
    await finishWithoutSpeech(going.sessionId);
    const run = await hearNothing(going.sessionId);
    await save(going.sessionId, OUT_AGAIN);
    // As before session_namings, and before the choice put them away.
    await db.execute(sql`
      update session_speakers set ignored = true, guest_name = null
      where session_id = ${sessionId} and label = 'speaker:2'`);
    await db.delete(sessionNamings);
    await reconcilePendingJobs();
    expect(await notesInUse(sessionId)).toBe(0);
    expect(await worldStatus(sessionId)).toBe("skipped");
    expect(await notesInUse(fine.sessionId)).toBe(1);
    expect((await session(going.sessionId)).activeRunId).toBe(run);
    expect(await notesInUse(going.sessionId)).toBe(1);
  });

  it("are settled once, whoever comes first: names, a run that ends, or the world", async () => {
    for (let round = 0; round < 8; round++) {
      const { sessionId, campaignId } = await roomWithEveryoneIn();
      await finishWithoutSpeech(sessionId);
      const step = await nextWorldStep(campaignId);
      if (step.kind !== "next") throw new Error(step.kind);
      const run = round % 2 ? await hearNothing(sessionId) : null;
      const [outcome] = await Promise.all([
        recordWorldUpdate(campaignId, sessionId, update([]), noRecap, [], step.worldVersion),
        save(sessionId, OUT_AGAIN),
        run ? failProcessingRun(run, "storage is down") : reconcilePendingJobs(),
        retryWorldUpdate(sessionId),
      ]);
      expect(await notesInUse(sessionId)).toBe(0);
      expect(await worldStatus(sessionId)).toBe(outcome === "recorded" ? "done" : undefined);
    }
  });
});

describe("the failures page after such a rewrite failed", () => {
  it("counts the voices, and says whether the world can still take it", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    await db.execute(
      sql`update sessions set started_at = now() - interval '9 days' where id = ${sessionId}`,
    );
    await failedRewrite(sessionId);
    expect(await listed()).toEqual([{ kind: "names", voices: 1, worldOpen: true }]);
    await markWorldUpdateSkipped(campaignId, sessionId);
    expect(await listed()).toEqual([{ kind: "names", voices: 1, worldOpen: true }]);
    const later = await unstartedSession(campaignId, 1);
    await record(campaignId, later.sessionId, update([]), noRecap);
    expect(await listed()).toEqual([{ kind: "names", voices: 1, worldOpen: false }]);
  });

  it("promises nothing of the world that has it already, or with everyone left out", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    await record(campaignId, sessionId, update([]), noRecap);
    await failedRewrite(sessionId);
    expect(await listed()).toEqual([{ kind: "names", voices: 1, worldOpen: false }]);

    const other = await finishedRoom();
    await failedRewrite(other.sessionId, EVERYONE_OUT);
    expect((await listed())[0]).toEqual({ kind: "names", voices: 2, worldOpen: false });
  });

  it("says there is no recap when speech was heard again but nothing written of it", async () => {
    const { sessionId } = await roomWithEveryoneIn();
    await finishWithoutSpeech(sessionId);
    const heard = await retranscribe(sessionId);
    for (const { segmentId } of CLIPS) await transcribeClip(sessionId, segmentId);
    await aggregate(heard);
    await failProcessingRun(heard, "model broke");
    // Only a name changes: its old notes are still good for the world.
    await failedRewrite(sessionId, named("May"));
    const entry = { kind: "names", noRecap: true, leftOut: 0 };
    expect(await listSessionProblems()).toMatchObject([{ ...entry, worldOpen: false }]);
    await failedRewrite(sessionId, OUT_AGAIN);
    expect(await listSessionProblems()).toMatchObject([{ ...entry, worldOpen: true }]);
  });

  it("claims no voice when the names it had aren't known, but what the world does", async () => {
    const { sessionId, campaignId } = await finishedRoom();
    await failedRewrite(sessionId);
    await db.delete(sessionNamings);
    expect(await listed()).toEqual([{ kind: "names", voices: 0, worldOpen: true }]);
    expect(await nextWorldStep(campaignId)).toEqual({ kind: "skip", sessionId });
    // With nobody left out the world takes it, old names and all.
    await failedRewrite(sessionId, named("Mae"));
    await db.delete(sessionNamings);
    expect(await listed()).toEqual([{ kind: "names", voices: 0, worldOpen: false }]);
    expect(await nextWorldStep(campaignId)).toMatchObject({ kind: "next", sessionId });
  });
});
