import { eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { parkRun } from "./billing-waits.ts";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import {
  failProcessingRun,
  startInferenceRegeneration,
  storeRunLedger,
  storeRunRecap,
} from "./processing-runs.ts";
import { getPreviousSessionNotes, getSessionArtifactRefs, getSessionDetail } from "./queries.ts";
import { sessionNamings, worldUpdates } from "./schema.ts";
import { countOpenSessionProblems, listSessionProblems } from "./session-problems.ts";
import type { SessionRecap } from "./session-notes.ts";
import {
  getLeftOutClips,
  saveSpeakerAssignments,
  useNewNames,
  type SpeakerChoice,
} from "./speakers.ts";
import { artifactWrite, jobs, session } from "./testing/fixtures.ts";
import { NAMES, aggregate, named, namedRoom, writeUp } from "./testing/room-fixtures.ts";
import { noRecap, record, setRecap, unstartedSession, update } from "./testing/world-fixtures.ts";
import { failRunWithoutSpeech } from "./transcription.ts";
import {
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
