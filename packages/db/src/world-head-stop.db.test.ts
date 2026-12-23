import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { enqueueCampaignBackfill, enqueueWorldUpdate, startJobQueue } from "./jobs.ts";
import { getSessionDetail } from "./queries.ts";
import { listStuckWorldUpdates, markWorldHeadHandled } from "./session-problems.ts";
import { restartStuckWorldUpdate } from "./stuck-runs.ts";
import {
  DM,
  campaign,
  unstartedSession,
  noRecap,
  record,
  update,
} from "./testing/world-fixtures.ts";
import { lostWorldJobs } from "./world-stall-check.ts";
import { getWorldProgress, getSessionWorldChanges, nextWorldStep } from "./world-store.ts";

// The empty world's note (getWorldProgress) for a chain stopped at a session
// with no world update, by the failures page's own rule
// (listStuckWorldUpdates' "not-started" and "needs-recap" stages): while the
// failures page lists it stuck, nothing is writing it, so writing.stopped
// says so; while the chain is waiting or a job is live, it is left as it was.

const listedStage = async (sessionId: string) =>
  (await listStuckWorldUpdates()).find((entry) => entry.sessionId === sessionId)?.stage ?? null;

const withRecap = (sessionId: string) =>
  db.execute(sql`update sessions set recap = 'The party met Marla.' where id = ${sessionId}`);

describe("a world chain stopped at a session with no world update", () => {
  it("says the chain stopped when its job was lost (not-started)", async () => {
    const campaignId = await campaign();
    const { sessionId } = await unstartedSession(campaignId, 2);
    await withRecap(sessionId);
    expect(await listedStage(sessionId)).toBe("not-started");
    expect((await getWorldProgress(campaignId)).writing).toEqual({
      sessionId,
      waitingFor: null,
      stalled: false,
      blockedBy: null,
      stopped: { stage: "not-started", handled: false },
      kept: { hasRecap: true, hasTranscript: true },
    });
  });

  it("says the chain stopped at a session from before ledgers nothing is rewriting (needs-recap)", async () => {
    const campaignId = await campaign();
    const { sessionId } = await unstartedSession(campaignId, 2, { ledger: false });
    expect(await listedStage(sessionId)).toBe("needs-recap");
    expect((await getWorldProgress(campaignId)).writing).toEqual({
      sessionId,
      waitingFor: null,
      stalled: false,
      blockedBy: { sessionId, reason: "needs-recap", waitsForBilling: false },
      // It has a transcript but no recap, so the note says only the transcript is safe.
      stopped: { stage: "needs-recap", handled: false },
      kept: { hasRecap: false, hasTranscript: true },
    });

    // An admin left it as it is: still stopped, now handled.
    await markWorldHeadHandled(sessionId, DM);
    expect((await getWorldProgress(campaignId)).writing?.stopped).toEqual({
      stage: "needs-recap",
      handled: true,
    });
  });

  // A session from before recaps were sectioned keeps its free-form recap
  // (sessions.recap) and still needs a new one: hasRecap says it has one, and
  // the note (emptyWorldNote, whose test feeds it this same stop) still calls
  // only the transcript safe, since Rewrite old recaps replaces that recap.
  it("reports a needs-recap session's legacy recap without changing the stage", async () => {
    const campaignId = await campaign();
    const { sessionId } = await unstartedSession(campaignId, 2, { ledger: false });
    await withRecap(sessionId);
    expect(await listedStage(sessionId)).toBe("needs-recap");
    expect((await getWorldProgress(campaignId)).writing).toMatchObject({
      stopped: { stage: "needs-recap", handled: false },
      kept: { hasRecap: true, hasTranscript: true },
    });
  });

  it("leaves a chain alone while an earlier session is still being transcribed", async () => {
    const campaignId = await campaign();
    const { sessionId: earlier, runId } = await unstartedSession(campaignId, 3);
    await db.execute(sql`
      update sessions set status = 'transcribing', active_run_id = ${runId} where id = ${earlier}`);
    await db.execute(sql`
      update processing_runs set status = 'transcribing', updated_at = now(), finished_at = null
      where id = ${runId}`);
    const { sessionId: next } = await unstartedSession(campaignId, 2);
    expect(await listedStage(next)).toBeNull();
    expect(await getWorldProgress(campaignId)).toEqual({
      writing: {
        sessionId: next,
        waitingFor: null,
        stalled: false,
        blockedBy: { sessionId: earlier, reason: "active-run", waitsForBilling: false },
        stopped: null,
        kept: { hasRecap: false, hasTranscript: true },
      },
      failed: [],
      unfinishedSessionId: earlier,
      unfinishedWaitsForBilling: false,
      billingHold: null,
    });
  });

  it("leaves a legitimately waiting chain as it was", async () => {
    // A run of the campaign in progress starts the chain when it ends.
    const busy = await campaign();
    const { sessionId: waiting } = await unstartedSession(busy, 2);
    const { sessionId: other, runId } = await unstartedSession(busy, 0);
    await db.execute(sql`update sessions set active_run_id = ${runId} where id = ${other}`);
    await db.execute(
      sql`update processing_runs set status = 'recapping', updated_at = now(), finished_at = null where id = ${runId}`,
    );
    expect(await listedStage(waiting)).toBeNull();
    expect((await getWorldProgress(busy)).writing).toEqual({
      sessionId: waiting,
      waitingFor: null,
      stalled: false,
      blockedBy: { sessionId: other, reason: "active-run", waitsForBilling: false },
      stopped: null,
      kept: { hasRecap: false, hasTranscript: true },
    });

    // It finished recently: the job it queued may still be on its way.
    const recent = await campaign();
    const { sessionId: fresh } = await unstartedSession(recent, 1, { hoursAgo: 1 });
    expect(await listedStage(fresh)).toBeNull();
    expect((await getWorldProgress(recent)).writing).toEqual({
      sessionId: fresh,
      waitingFor: null,
      stalled: false,
      blockedBy: null,
      stopped: null,
      kept: { hasRecap: false, hasTranscript: true },
    });
  });

  it("leaves a chain with a live world job as it was", async () => {
    const campaignId = await campaign();
    const { sessionId } = await unstartedSession(campaignId, 2);
    await startJobQueue();
    await enqueueWorldUpdate({ campaignId });
    expect(await listedStage(sessionId)).toBeNull();
    expect((await getWorldProgress(campaignId)).writing).toEqual({
      sessionId,
      waitingFor: null,
      stalled: false,
      blockedBy: null,
      stopped: null,
      kept: { hasRecap: false, hasTranscript: true },
    });

    // Once the job is lost (and the memo's minute is up), it is stopped.
    await db.execute(sql`update pgboss.job set state = 'failed', completed_on = now()`);
    lostWorldJobs.clear();
    expect(await listedStage(sessionId)).toBe("not-started");
    expect((await getWorldProgress(campaignId)).writing?.stopped).toMatchObject({
      stage: "not-started",
    });
  });

  it("leaves a session from before ledgers with a live recap backfill as it was", async () => {
    const campaignId = await campaign();
    const { sessionId } = await unstartedSession(campaignId, 2, { ledger: false });
    await startJobQueue();
    await enqueueCampaignBackfill({ campaignId });
    expect(await listedStage(sessionId)).toBeNull();
    expect((await getWorldProgress(campaignId)).writing).toEqual({
      sessionId,
      waitingFor: null,
      stalled: false,
      blockedBy: { sessionId, reason: "needs-recap", waitsForBilling: false },
      stopped: null,
      kept: { hasRecap: false, hasTranscript: true },
    });
  });

  // A restart at a session with no world update changes nothing the quiet
  // check reads, so it forgets the memo's answer: the note stops saying the
  // chain stopped at once, not a minute later.
  it.each([
    ["not-started", true, "restarted"],
    ["needs-recap", false, "backfill-started"],
  ] as const)("clears a %s stop as soon as an admin restarts it", async (stage, ledger, kind) => {
    const campaignId = await campaign();
    const { sessionId } = await unstartedSession(campaignId, 2, { ledger });
    expect((await getWorldProgress(campaignId)).writing?.stopped).toMatchObject({ stage });
    const [stuck] = await listStuckWorldUpdates();
    expect(await restartStuckWorldUpdate(sessionId, stuck!.at.getTime())).toEqual({
      kind,
      campaignId,
    });
    expect((await getWorldProgress(campaignId)).writing?.stopped).toBeNull();
  });
});

describe("a session finished after a later one is in the world", () => {
  it.each([
    ["with notes", true],
    ["without notes", false],
  ])("is too late for the world, %s", async (_, ledger) => {
    const campaignId = await campaign();
    const { sessionId } = await unstartedSession(campaignId, 2, { ledger });
    const setStatus = (status: "failed" | "done") =>
      db.execute(sql`update sessions set status = ${status} where id = ${sessionId}`);
    expect(await getSessionWorldChanges(sessionId)).toMatchObject({ tooLate: false });
    expect((await getSessionDetail(sessionId))!.laterInWorld).toBe(false);
    // It fails, the world goes on without it, and a retry then finishes it.
    await setStatus("failed");
    const { sessionId: later } = await unstartedSession(campaignId, 1);
    expect(await record(campaignId, later, update([]), noRecap)).toBe("recorded");
    await setStatus("done");
    expect(await nextWorldStep(campaignId)).toEqual({ kind: "finished" });
    expect(await getSessionWorldChanges(sessionId)).toEqual({
      status: null,
      report: null,
      pages: [],
      tooLate: true,
      hasNotes: ledger,
    });
    expect((await getSessionDetail(sessionId))!.laterInWorld).toBe(true);
  });
});
