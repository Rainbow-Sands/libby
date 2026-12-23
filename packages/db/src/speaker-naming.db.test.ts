import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { parkRun } from "./billing-waits.ts";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import {
  completeProcessingRun,
  exhaustProcessingRun,
  failProcessingRun,
  getProcessingRun,
  startInferenceRegeneration,
  storeRunLedger,
  storeRunRecap,
} from "./processing-runs.ts";
import { getSessionDetail } from "./queries.ts";
import { processingRuns, sessionArtifacts, sessionSpeakers, sessions } from "./schema.ts";
import type { SessionRecap } from "./session-notes.ts";
import {
  countOpenSessionProblems,
  listSessionProblems,
  markSessionProblemHandled,
} from "./session-problems.ts";
import { saveSpeakerAssignments, useNewNames, type SpeakerChoice } from "./speakers.ts";
import {
  artifactWrite,
  jobs,
  run,
  segment,
  session,
  transcribeClip,
  loseTexts,
} from "./testing/fixtures.ts";
import {
  CLIPS,
  NAMES,
  addGm,
  aggregate,
  detected,
  named,
  namedRoom,
  uploadRoom,
  writeUp,
} from "./testing/room-fixtures.ts";
import {
  failSegmentTranscription,
  getPublishedLinesToKeep,
  getTranscriptSegments,
  startTranscriptRegeneration,
} from "./transcription.ts";

// Names compare by what they are, not by when they were saved.

async function save(sessionId: string, names: SpeakerChoice[]): Promise<string | null> {
  const saved = await saveSpeakerAssignments(sessionId, names, true);
  if (saved.status !== "confirmed") throw new Error(saved.status);
  return saved.runId;
}

const runs = (sessionId: string) =>
  db.select().from(processingRuns).where(eq(processingRuns.sessionId, sessionId));
const behind = async (sessionId: string) => (await getSessionDetail(sessionId))!.recapNamesBehind;
const listed = async () =>
  (await listSessionProblems()).map(({ kind, runId, step, error }) => ({
    kind,
    runId,
    step,
    error,
  }));
const advances = async () => (await jobs(JOB_QUEUES.advanceProcessingRun)).length;

// A finished session with NAMES in its recap.
async function finished() {
  const room = await namedRoom();
  expect(await writeUp(room.runId)).toBe(true);
  return room;
}

// The same, after a rewrite for "New" failed.
async function failedRewrite() {
  const room = await finished();
  const rewrite = (await save(room.sessionId, named("New")))!;
  await aggregate(rewrite);
  await failProcessingRun(rewrite, "model broke");
  return { ...room, rewrite };
}

describe("saving names that didn't change", () => {
  it.each(["summarizing", "recapping", "titling"] as const)(
    "leaves a run working at %s, or parked there, alone",
    async (step) => {
      const { sessionId, runId } = await namedRoom();
      if (step !== "summarizing") await storeRunLedger(runId, artifactWrite("ledger"));
      if (step === "titling") await storeRunRecap(runId, "recap", {} as SessionRecap);
      const before = await advances();
      for (const parked of [false, true]) {
        if (parked) await parkRun(runId, step);
        expect(await save(sessionId, NAMES)).toBe(runId);
        expect((await getProcessingRun(runId))!.namesChanged).toBe(false);
        expect(await useNewNames(runId)).toBe(false);
        expect((await run(runId)).status).toBe(step);
      }
      expect((await run(runId)).billingWaitingSince).not.toBeNull();
      expect(await advances()).toBe(before);
    },
  );

  it("starts nothing for a finished session, by either button", async () => {
    const { sessionId } = await finished();
    expect(await save(sessionId, NAMES)).toBeNull();
    expect(await saveSpeakerAssignments(sessionId, NAMES, false)).toEqual({
      status: "confirmed",
      runId: null,
    });
    expect(await runs(sessionId)).toHaveLength(1);
  });

  it("starts nothing after a rewrite, or the session itself, failed", async () => {
    const { sessionId } = await failedRewrite();
    expect(await save(sessionId, named("New"))).toBeNull();
    expect(await runs(sessionId)).toHaveLength(2);

    const never = await namedRoom();
    await failProcessingRun(never.runId, "model broke");
    expect(await save(never.sessionId, NAMES)).toBeNull();
    expect((await session(never.sessionId)).status).toBe("failed");
    // A changed name writes that one up too, as before.
    expect(await save(never.sessionId, named("New"))).not.toBeNull();
  });
});

describe("changing a name", () => {
  it("starts one rewrite, whose next save it uses while it works or waits", async () => {
    const { sessionId } = await finished();
    const rewrite = (await save(sessionId, named("New")))!;
    expect(await run(rewrite)).toMatchObject({ kind: "retranscription", status: "aggregating" });
    expect(await save(sessionId, named("New"))).toBe(rewrite);
    await aggregate(rewrite);
    expect(await save(sessionId, named("New"))).toBe(rewrite);
    expect(await useNewNames(rewrite)).toBe(false);
    await parkRun(rewrite, "summarizing");
    expect(await save(sessionId, named("New"))).toBe(rewrite);
    expect((await run(rewrite)).status).toBe("summarizing");
    expect(await writeUp(rewrite, "new recap")).toBe(true);
    expect(await runs(sessionId)).toHaveLength(2);
    expect(await behind(sessionId)).toBe(false);
  });

  it("and changing it back before the run's next step is no change", async () => {
    const { sessionId, runId } = await namedRoom();
    await save(sessionId, named("New"));
    expect((await getProcessingRun(runId))!.namesChanged).toBe(true);
    await save(sessionId, NAMES);
    expect((await getProcessingRun(runId))!.namesChanged).toBe(false);
    expect(await writeUp(runId)).toBe(true);
    expect(await behind(sessionId)).toBe(false);
  });

  it("and back while a rewrite waits leaves nothing to say when it then fails", async () => {
    const { sessionId } = await finished();
    const rewrite = (await save(sessionId, named("New")))!;
    await aggregate(rewrite);
    await parkRun(rewrite, "summarizing");
    expect(await save(sessionId, NAMES)).toBe(rewrite);
    expect((await run(rewrite)).status).toBe("aggregating");
    await failProcessingRun(rewrite, "model broke");
    expect(await behind(sessionId)).toBe(false);
    expect(await listed()).toEqual([]);
  });

  it("back to the recap's own names after a failed rewrite starts nothing", async () => {
    const { sessionId } = await failedRewrite();
    expect(await behind(sessionId)).toBe(true);
    expect(await save(sessionId, NAMES)).toBeNull();
    expect(await behind(sessionId)).toBe(false);
    expect(await listed()).toEqual([]);
  });

  it("by two people at once starts one rewrite, which ends with the last names", async () => {
    for (let round = 0; round < 10; round++) {
      const { sessionId } = await finished();
      const [a, b] = await Promise.all([
        save(sessionId, named("Ann")),
        save(sessionId, named("Ben")),
      ]);
      expect(a).not.toBeNull();
      expect(b).toBe(a);
      expect(await runs(sessionId)).toHaveLength(2);
      const [voice] = await db
        .select({ name: sessionSpeakers.guestName })
        .from(sessionSpeakers)
        .where(eq(sessionSpeakers.sessionId, sessionId));
      await aggregate(a!);
      const lines = await getTranscriptSegments(a!);
      expect(new Set(lines.map((line) => line.username))).toEqual(new Set([voice!.name]));
      expect(await writeUp(a!)).toBe(true);
      expect(await behind(sessionId)).toBe(false);
    }
  });

  it("by nobody, two people confirming the same first names at once, starts no rewrite", async () => {
    const room = await uploadRoom();
    await addGm(room.campaignId);
    await detected(room);
    for (const { segmentId } of CLIPS) await transcribeClip(room.sessionId, segmentId);
    const ids = await Promise.all([save(room.sessionId, NAMES), save(room.sessionId, NAMES)]);
    expect(ids).toEqual([room.runId, room.runId]);
    expect((await run(room.runId)).status).toBe("aggregating");
    expect(await advances()).toBe(1);
  });
});

describe("a rewrite for new names that failed for good", () => {
  it("is listed for site admins until a retry brings the names in", async () => {
    const { sessionId, rewrite } = await failedRewrite();
    expect((await session(sessionId)).status).toBe("done");
    expect(await behind(sessionId)).toBe(true);
    expect(await listed()).toEqual([
      { kind: "names", runId: rewrite, step: "summarizing", error: "model broke" },
    ]);
    expect(await countOpenSessionProblems()).toBe(1);

    // The recap menu's Regenerate reads the published transcript, which has
    // the old names, so it goes back for the new ones.
    const retry = await startInferenceRegeneration(sessionId);
    expect(await listed()).toEqual([]);
    expect((await getProcessingRun(retry))!.namesChanged).toBe(true);
    expect(await useNewNames(retry)).toBe(true);
    await aggregate(retry);
    expect((await getTranscriptSegments(retry)).every((l) => l.username === "New")).toBe(true);
    expect(await writeUp(retry)).toBe(true);
    expect(await behind(sessionId)).toBe(false);
    expect(await countOpenSessionProblems()).toBe(0);
  });

  it("is a new problem when its retry fails too", async () => {
    const { sessionId, rewrite, campaignId } = await failedRewrite();
    const [admin] = await db.execute<{ user_id: string }>(
      sql`select user_id from campaign_members where campaign_id = ${campaignId}`,
    );
    await markSessionProblemHandled(rewrite, "names", admin!.user_id);
    expect(await countOpenSessionProblems()).toBe(0);
    const retry = await startInferenceRegeneration(sessionId);
    await failProcessingRun(retry, "broke again");
    expect((await listed()).map((problem) => problem.runId)).toEqual([retry]);
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it("clears with a retry of the recap when no clip can be transcribed any more", async () => {
    const { sessionId } = await failedRewrite();
    const refs = CLIPS.map((clip) => ({ ...clip, userId: clip.label }));
    const again = await startTranscriptRegeneration(sessionId, refs);
    await loseTexts(sessionId);
    for (const { segmentId } of CLIPS) {
      const { transcriptionJobId } = (await segment(sessionId, segmentId))!;
      await failSegmentTranscription(transcriptionJobId!, again, sessionId, segmentId, "gone");
    }
    expect(await listed()).toMatchObject([
      { kind: "names", error: "No clip could be transcribed" },
    ]);
    expect(await behind(sessionId)).toBe(true);

    const retry = await startInferenceRegeneration(sessionId);
    expect(await useNewNames(retry)).toBe(true);
    expect((await getPublishedLinesToKeep(retry))!.segmentIds).toHaveLength(3);
    await aggregate(retry);
    expect(await writeUp(retry)).toBe(true);
    expect(await behind(sessionId)).toBe(false);
    expect((await listed()).map((problem) => problem.kind)).not.toContain("names");
  });
});

describe("a run that went back for names and can't write its recap again", () => {
  // At titling with its recap written, then sent back by new names.
  async function wentBack(runId: string, sessionId: string): Promise<void> {
    await storeRunLedger(runId, artifactWrite("ledger"));
    await storeRunRecap(runId, "first recap", { first: true } as never);
    await save(sessionId, named("New"));
    expect(await useNewNames(runId)).toBe(true);
  }

  it.each(["aggregating", "summarizing", "recapping"] as const)(
    "publishes a first recap already written when %s fails",
    async (step) => {
      const { sessionId, runId, campaignId } = await namedRoom();
      await db
        .update(processingRuns)
        .set({ notificationChannelId: "1", notificationStatus: "pending" })
        .where(eq(processingRuns.id, runId));
      await wentBack(runId, sessionId);
      if (step !== "aggregating") await aggregate(runId);
      if (step === "recapping") await storeRunLedger(runId, artifactWrite("ledger-2"));

      expect(await failProcessingRun(runId, "model broke")).toBe("published");
      expect(await session(sessionId)).toMatchObject({
        status: "done",
        activeRunId: null,
        recap: "first recap",
        recapSections: { first: true },
      });
      expect(await run(runId)).toMatchObject({
        status: "done",
        error: "model broke",
        failedStep: step,
      });
      expect(await behind(sessionId)).toBe(true);
      expect(await listed()).toEqual([{ kind: "names", runId, step, error: "model broke" }]);
      const world = await jobs(JOB_QUEUES.updateCampaignWorld);
      expect(world.map((job) => job.data)).toEqual([{ campaignId }]);
      const notices = (await jobs(JOB_QUEUES.advanceProcessingRun)).filter(
        (job) => (job.data as { notice?: string }).notice === "ready",
      );
      expect(notices).toHaveLength(1);

      // A redelivered failure changes nothing.
      expect(await failProcessingRun(runId, "again")).toBeNull();
      const retry = await startInferenceRegeneration(sessionId);
      await useNewNames(retry);
      if ((await run(retry)).status === "aggregating") await aggregate(retry);
      expect(await writeUp(retry)).toBe(true);
      expect(await behind(sessionId)).toBe(false);
    },
  );

  it("publishes a rewrite's recap once its retries run out, keeping the title", async () => {
    const { sessionId } = await finished();
    const rewrite = (await save(sessionId, named("Between")))!;
    await aggregate(rewrite);
    await wentBack(rewrite, sessionId);
    expect(await exhaustProcessingRun({ runId: rewrite }, "Out of retries")).toBe("published");
    expect(await session(sessionId)).toMatchObject({
      recap: "first recap",
      title: "recap title",
      status: "done",
    });
    expect(await behind(sessionId)).toBe(true);
  });

  it("fails as before when it never wrote one", async () => {
    const { sessionId, runId } = await namedRoom();
    await save(sessionId, named("New"));
    expect(await useNewNames(runId)).toBe(true);
    expect(await failProcessingRun(runId, "model broke")).toBe("failed");
    expect((await session(sessionId)).status).toBe("failed");

    const titling = await namedRoom();
    await storeRunLedger(titling.runId, artifactWrite("ledger"));
    await storeRunRecap(titling.runId, "recap", {} as SessionRecap);
    expect(await failProcessingRun(titling.runId, "model broke")).toBe("failed");
  });

  it("publishes no recap once every voice is left out", async () => {
    const { sessionId, runId } = await namedRoom();
    await storeRunLedger(runId, artifactWrite("ledger"));
    await storeRunRecap(runId, "recap", {} as SessionRecap);
    await save(
      sessionId,
      NAMES.map(({ label }) => ({ label, kind: "ignore" as const })),
    );
    expect(await useNewNames(runId)).toBe(true);
    await aggregate(runId);
    // The worker's step for a transcript with nothing in it.
    expect(await completeProcessingRun(runId)).toBe(true);
    expect(await session(sessionId)).toMatchObject({ status: "done", recap: null });
    expect(await behind(sessionId)).toBe(false);
    expect(await listed()).toEqual([]);
  });
});

describe("migration 0056", () => {
  const backfill = readFileSync(
    new URL("../drizzle/0056_names_in_use.sql", import.meta.url),
    "utf8",
  )
    .split("--> statement-breakpoint")
    .at(-1)!;

  it.each([
    ["after", false],
    ["before", true],
  ])("reads what a recap made %s its names were confirmed has", async (made, stale) => {
    const { sessionId, runId } = await finished();
    await db
      .update(processingRuns)
      .set({ transcriptNaming: null, recapNaming: null })
      .where(eq(processingRuns.id, runId));
    expect(await behind(sessionId)).toBe(false);
    await db
      .update(sessionArtifacts)
      .set({
        createdAt: sql`now() at time zone 'UTC' ${sql.raw(made === "after" ? "+" : "-")} interval '1 hour'`,
      })
      .where(eq(sessionArtifacts.sessionId, sessionId));
    await db.execute(sql.raw(backfill));
    expect(await behind(sessionId)).toBe(stale);
    expect((await run(runId)).transcriptNaming === "earlier").toBe(stale);
    if (!stale) expect(await save(sessionId, NAMES)).toBeNull();
  });

  it("goes by the time a run kept, when it kept one", async () => {
    const { sessionId, runId } = await finished();
    const confirmedAt = (await db.select().from(sessions).where(eq(sessions.id, sessionId)))[0]!
      .speakersConfirmedAt!;
    for (const [kept, stale] of [
      [confirmedAt, false],
      [new Date(confirmedAt.getTime() - 1000), true],
    ] as const) {
      await db
        .update(processingRuns)
        .set({ speakersConfirmedAt: kept, transcriptNaming: null, recapNaming: null })
        .where(eq(processingRuns.id, runId));
      await db.execute(sql.raw(backfill));
      expect(await behind(sessionId)).toBe(stale);
    }
  });
});
