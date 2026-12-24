import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { JOB_QUEUES, enqueueWorldUpdate, startJobQueue } from "./jobs.ts";
import { getSessionDetail } from "./queries.ts";
import {
  countOpenSessionProblems,
  listStuckWorldUpdates,
  markWorldHeadHandled,
  reopenWorldHead,
} from "./session-problems.ts";
import { restartStuckWorldUpdate } from "./stuck-runs.ts";
import {
  DM,
  campaign,
  noRecap,
  page,
  record,
  session,
  unstartedSession,
  update,
} from "./testing/world-fixtures.ts";
import { recordWorldUpdateFailure, waitWorldUpdate, nextWorldStep } from "./world-store.ts";

// A pending world update, held or retrying, whose campaign's world chain has
// no live job left to wake it, against a real Postgres (`pnpm test:db`):
// listed as stuck on the failures page, restartable under the world's
// ordering rules, and keeping its give-up clock throughout.

const row = async <T>(query: ReturnType<typeof sql>): Promise<T> => {
  const [result] = await db.execute<T & Record<string, unknown>>(query);
  return result as T;
};

// What the update waits for, since when (ms, the give-up clock), and its
// attempts and status.
const worldOf = (sessionId: string) =>
  row<{
    status: string;
    waiting_for: string | null;
    since: number | null;
    reason_since: number | null;
    attempts: number;
    error: string | null;
  }>(
    sql`select status, waiting_for, (extract(epoch from waiting_since) * 1000)::float8 as since,
      (extract(epoch from waiting_reason_since) * 1000)::float8 as reason_since,
      attempts, error from world_updates where session_id = ${sessionId}`,
  );

const worldJobs = (campaignId: string) =>
  db.execute<{ id: string; state: string }>(
    sql`select id, state from pgboss.job
      where name = ${JOB_QUEUES.updateCampaignWorld} and data->>'campaignId' = ${campaignId}`,
  );

// A session's world update held the way the worker holds it (no model set),
// its last change three hours back and its hold eight days back, with no
// world job left for the campaign: the job that would wake it was lost.
async function heldWorld(options: { failedFirst?: boolean } = {}) {
  const campaignId = await campaign();
  const sessionId = await session(campaignId, 1);
  if (options.failedFirst) {
    await recordWorldUpdateFailure(campaignId, sessionId, "500 Internal Server Error", 13);
  } else {
    await waitWorldUpdate(campaignId, sessionId, "recaps_no_model", "No model for recaps");
  }
  await db.execute(sql`
    update world_updates set updated_at = (now() at time zone 'UTC') - interval '3 hours',
      waiting_since = case when waiting_since is null then null
        else (now() at time zone 'UTC') - interval '8 days' end
    where session_id = ${sessionId}`);
  return { campaignId, sessionId };
}

async function stuckAt(sessionId: string): Promise<number> {
  const stuck = (await listStuckWorldUpdates()).find((entry) => entry.sessionId === sessionId);
  if (!stuck) throw new Error(`world update of ${sessionId} is not listed as stuck`);
  return stuck.at.getTime();
}

const listed = async (sessionId: string) =>
  (await listStuckWorldUpdates()).some((entry) => entry.sessionId === sessionId);

// A world job for the campaign in `state`; an active one last beat
// `beatMinutesAgo` minutes ago with the queue's 60-second heartbeat.
async function worldJob(
  campaignId: string,
  state: "created" | "retry" | "active" | "completed",
  beatMinutesAgo = 0,
) {
  await startJobQueue();
  const id = await enqueueWorldUpdate({ campaignId });
  const beat = sql`now() - make_interval(mins => ${beatMinutesAgo})`;
  await db.execute(sql`
    update pgboss.job set state = ${state}::pgboss.job_state,
      started_on = case when ${state} = 'created' then null else ${beat} end,
      heartbeat_on = case when ${state} = 'active' then ${beat} else null end,
      heartbeat_seconds = 60
    where id = ${id}::uuid`);
  return id!;
}

describe("stuck world updates", () => {
  it("lists a held world update whose job was lost, counted once", async () => {
    const { campaignId, sessionId } = await heldWorld();
    const [stuck] = await listStuckWorldUpdates();
    expect(stuck).toMatchObject({
      sessionId,
      campaignId,
      campaignName: "Test campaign",
      sessionNumber: 1,
      waitingFor: "recaps_no_model",
      error: "No model for recaps",
    });
    // Counted as stuck, not also as a session held for the AI settings.
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it("lists a world update between failed attempts whose retry job was lost", async () => {
    const { sessionId } = await heldWorld({ failedFirst: true });
    expect(await listStuckWorldUpdates()).toEqual([
      expect.objectContaining({ sessionId, waitingFor: null, attempts: 1 }),
    ]);
  });

  it.each([
    ["queued", "created", 0],
    ["retrying", "retry", 0],
    ["running with a fresh heartbeat", "active", 1],
  ] as const)("leaves one alone while its world job is %s", async (_, state, beat) => {
    const { campaignId, sessionId } = await heldWorld();
    await worldJob(campaignId, state, beat);
    expect(await listed(sessionId)).toBe(false);
    expect(await countOpenSessionProblems()).toBe(1); // the settings hold
  });

  it("lists one whose running job's worker stopped beating", async () => {
    const { campaignId, sessionId } = await heldWorld();
    await worldJob(campaignId, "active", 10);
    expect(await listed(sessionId)).toBe(true);
  });

  it("restarts the chain at one whose notes are withheld, which it then passes over", async () => {
    const { campaignId, sessionId } = await heldWorld();
    await db.execute(sql`
      insert into processing_runs (id, session_id, kind, status, recap_naming, created_at, updated_at)
      values (${randomUUID()}, ${sessionId}, 'inference', 'done', 'before',
        now() - interval '9 hours', now() - interval '9 hours')`);
    await db.execute(sql`update sessions set recap = 'recap' where id = ${sessionId}`);
    await db.execute(sql`
      insert into session_speakers (session_id, label, ignored, position, talk_seconds, turns, samples)
      values (${sessionId}, 'speaker:1', true, 0, 1, '[]', '[]')`);
    expect(await nextWorldStep(campaignId)).toEqual({ kind: "skip", sessionId });
    expect((await getSessionDetail(sessionId))!.notesWithheld).toBe(true);
    expect(await restartStuckWorldUpdate(sessionId, await stuckAt(sessionId))).toMatchObject({
      kind: "restarted",
    });
  });

  it("leaves one alone that changed recently", async () => {
    const campaignId = await campaign();
    const sessionId = await session(campaignId, 1);
    await waitWorldUpdate(campaignId, sessionId, "recaps_no_model", "No model");
    expect(await listed(sessionId)).toBe(false);
  });

  it("leaves one alone while a run of the campaign is in progress", async () => {
    const { campaignId, sessionId } = await heldWorld();
    const other = await session(campaignId, 0);
    const runId = randomUUID();
    await db.execute(sql`
      insert into processing_runs (id, session_id, kind, status)
      values (${runId}, ${other}, 'inference', 'recapping')`);
    const at = await stuckAt(sessionId);
    await db.execute(sql`update sessions set active_run_id = ${runId} where id = ${other}`);
    expect(await listed(sessionId)).toBe(false);
    // That run starts the chain again when it ends.
    expect(await restartStuckWorldUpdate(sessionId, at)).toEqual({ kind: "waiting" });
    expect(await worldJobs(campaignId)).toHaveLength(0);
  });

  // The chain takes an earlier session the world can still apply first, and
  // may stop there on purpose (one that needs a recap backfill), so this
  // update is not the one it is stuck on.
  it("leaves one alone while an earlier session goes first", async () => {
    const { campaignId, sessionId } = await heldWorld();
    const at = await stuckAt(sessionId);
    await session(campaignId, 3);
    expect(await listed(sessionId)).toBe(false);
    expect(await restartStuckWorldUpdate(sessionId, at)).toEqual({ kind: "waiting" });
    expect(await worldJobs(campaignId)).toHaveLength(0);
  });

  it("lists one whose earlier sessions are all settled", async () => {
    const { campaignId, sessionId } = await heldWorld();
    const earlier = await session(campaignId, 3);
    await db.execute(sql`
      insert into world_updates (session_id, campaign_id, status)
      values (${earlier}, ${campaignId}, 'skipped')`);
    expect(await listed(sessionId)).toBe(true);
  });

  it("leaves out, and refuses to restart, one a later session has been applied past", async () => {
    const { campaignId, sessionId } = await heldWorld();
    expect(await listed(sessionId)).toBe(true);
    const later = await session(campaignId, 0);
    // The later session is applied while the earlier one is out of the way,
    // then the earlier one's held update is put back as it was.
    await db.execute(
      sql`update world_updates set status = 'skipped' where session_id = ${sessionId}`,
    );
    expect(
      await record(
        campaignId,
        later,
        update([page("Marla", "npc", null, ["Marla appeared."], "A ferrywoman.")]),
        noRecap,
      ),
    ).toBe("recorded");
    await db.execute(sql`
      update world_updates set status = 'pending',
        updated_at = (now() at time zone 'UTC') - interval '3 hours'
      where session_id = ${sessionId}`);
    const moved = (
      await row<{ at: number }>(
        sql`select (extract(epoch from updated_at) * 1000)::float8 as at from world_updates
          where session_id = ${sessionId}`,
      )
    ).at;
    expect(await listed(sessionId)).toBe(false);
    expect(await restartStuckWorldUpdate(sessionId, moved)).toEqual({ kind: "later-sessions" });
    expect(await worldJobs(campaignId)).toHaveLength(0);
  });

  it("restarts the campaign's world chain, keeping the wait and its clock", async () => {
    const { campaignId, sessionId } = await heldWorld();
    const before = await worldOf(sessionId);
    const at = await stuckAt(sessionId);

    expect(await restartStuckWorldUpdate(sessionId, at)).toEqual({
      kind: "restarted",
      campaignId,
    });
    expect([...(await worldJobs(campaignId))]).toEqual([
      expect.objectContaining({ state: "created" }),
    ]);
    // The wait stays: the session page still says why it is held, and the
    // give-up clock still reads the first hold's time.
    expect(await worldOf(sessionId)).toEqual(before);
    expect(await listed(sessionId)).toBe(false);

    // The same restart sent again, or with its job now alive, does nothing.
    expect(await restartStuckWorldUpdate(sessionId, at)).toEqual({ kind: "moved" });
    expect(await worldJobs(campaignId)).toHaveLength(1);
  });

  it("refuses while a world job is alive, and cancels dead ones on restart", async () => {
    const { campaignId, sessionId } = await heldWorld();
    const at = await stuckAt(sessionId);
    const live = await worldJob(campaignId, "retry");
    expect(await restartStuckWorldUpdate(sessionId, at)).toEqual({ kind: "live-job" });

    await db.execute(sql`delete from pgboss.job where id = ${live}::uuid`);
    const dead = await worldJob(campaignId, "active", 10);
    expect(await restartStuckWorldUpdate(sessionId, at)).toMatchObject({ kind: "restarted" });
    const states = new Map(
      [...(await worldJobs(campaignId))].map((job) => [job.id, job.state] as const),
    );
    expect(states.get(dead)).toBe("cancelled");
    expect([...states.values()].filter((state) => state === "created")).toHaveLength(1);
  });

  it("refuses a restart once the update moved or settled", async () => {
    const { campaignId, sessionId } = await heldWorld();
    const at = await stuckAt(sessionId);
    expect(await restartStuckWorldUpdate(sessionId, at - 1000)).toEqual({ kind: "moved" });
    await db.execute(
      sql`update world_updates set status = 'skipped' where session_id = ${sessionId}`,
    );
    expect(await restartStuckWorldUpdate(sessionId, at)).toEqual({ kind: "moved" });
    expect(await worldJobs(campaignId)).toHaveLength(0);
  });
});

describe("a world chain stopped at a session with no world update", () => {
  it("is listed by that session, counted once, and restarts the chain there", async () => {
    const campaignId = await campaign();
    const { sessionId } = await unstartedSession(campaignId, 2);
    const [stuck, ...rest] = await listStuckWorldUpdates();
    expect(rest).toEqual([]);
    expect(stuck).toMatchObject({
      sessionId,
      campaignId,
      stage: "not-started",
      sessionNumber: 1,
      waitingFor: null,
      error: null,
      attempts: 0,
    });
    expect(await countOpenSessionProblems()).toBe(1);

    expect(await restartStuckWorldUpdate(sessionId, stuck!.at.getTime() - 1000)).toEqual({
      kind: "moved",
    });
    expect(await restartStuckWorldUpdate(sessionId, stuck!.at.getTime())).toEqual({
      kind: "restarted",
      campaignId,
    });
    expect([...(await worldJobs(campaignId))]).toEqual([
      expect.objectContaining({ state: "created" }),
    ]);
    expect(await listed(sessionId)).toBe(false);
    // The same restart sent again finds the job alive and does nothing.
    expect(await restartStuckWorldUpdate(sessionId, stuck!.at.getTime())).toEqual({
      kind: "live-job",
    });
    expect(await worldJobs(campaignId)).toHaveLength(1);
  });

  // The chain takes the earlier session first, so a later session's held
  // update is not where it is stuck.
  it("is listed by the earlier session ahead of a later held update", async () => {
    const { campaignId, sessionId: later } = await heldWorld();
    const { sessionId: earlier } = await unstartedSession(campaignId, 3);
    expect((await listStuckWorldUpdates()).map((entry) => entry.sessionId)).toEqual([earlier]);
    expect(await listed(later)).toBe(false);
  });

  it("passes over sessions the world settled and applied", async () => {
    const campaignId = await campaign();
    const { sessionId: applied } = await unstartedSession(campaignId, 3);
    expect(
      await record(
        campaignId,
        applied,
        update([page("Marla", "npc", null, ["Marla appeared."], "A ferrywoman.")]),
        noRecap,
      ),
    ).toBe("recorded");
    await db.execute(sql`
      update world_updates set updated_at = (now() at time zone 'UTC') - interval '3 hours'
      where session_id = ${applied}`);
    const { sessionId: next } = await unstartedSession(campaignId, 1);
    expect((await listStuckWorldUpdates()).map((entry) => entry.sessionId)).toEqual([next]);
  });

  it("starts the recap backfill at a session from before ledgers", async () => {
    const campaignId = await campaign();
    const { sessionId } = await unstartedSession(campaignId, 2, { ledger: false });
    const [stuck] = await listStuckWorldUpdates();
    expect(stuck).toMatchObject({ sessionId, stage: "needs-recap" });

    expect(await restartStuckWorldUpdate(sessionId, stuck!.at.getTime())).toEqual({
      kind: "backfill-started",
      campaignId,
    });
    const backfills = () =>
      db.execute<{ state: string }>(sql`
        select state from pgboss.job
        where name = ${JOB_QUEUES.backfillCampaignRecaps} and data->>'campaignId' = ${campaignId}`);
    expect([...(await backfills())]).toEqual([{ state: "created" }]);
    // No world job yet: the backfill queues it as it goes.
    expect(await worldJobs(campaignId)).toHaveLength(0);
    // The live backfill keeps the chain going, so it is not listed, and a
    // second click starts nothing.
    expect(await listed(sessionId)).toBe(false);
    expect(await countOpenSessionProblems()).toBe(0);
    expect(await restartStuckWorldUpdate(sessionId, stuck!.at.getTime())).toEqual({
      kind: "live-job",
    });
    expect(await backfills()).toHaveLength(1);
  });

  // A dormant old campaign can come off the badge without rewriting its
  // recaps, until the chain stops somewhere else.
  it("marks a stop at a session from before ledgers handled while the chain stays there", async () => {
    const campaignId = await campaign();
    const { sessionId: old } = await unstartedSession(campaignId, 3, { ledger: false });
    const unhandled = (await listStuckWorldUpdates())[0];
    expect(unhandled).toMatchObject({ sessionId: old, handledAt: null });
    expect(await countOpenSessionProblems()).toBe(1);

    await markWorldHeadHandled(old, DM);
    expect(await listStuckWorldUpdates()).toEqual([
      expect.objectContaining({ sessionId: old, handledAt: expect.any(Date), handledBy: "Mira" }),
    ]);
    expect(await countOpenSessionProblems()).toBe(0);

    await reopenWorldHead(old);
    expect(await countOpenSessionProblems()).toBe(1);
    await markWorldHeadHandled(old, DM);

    // The world passes the session (its recap rewrite failed), and the chain
    // stops at the next one: that is open again.
    await db.execute(sql`
      insert into world_updates (session_id, campaign_id, status, updated_at)
      values (${old}, ${campaignId}, 'skipped', (now() at time zone 'UTC') - interval '3 hours')`);
    const { sessionId: next } = await unstartedSession(campaignId, 2, { ledger: false });
    expect(await listStuckWorldUpdates()).toEqual([
      expect.objectContaining({ sessionId: next, stage: "needs-recap", handledAt: null }),
    ]);
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it("lists a stop again when the rewriting an admin started was lost", async () => {
    const campaignId = await campaign();
    const { sessionId } = await unstartedSession(campaignId, 3, { ledger: false });
    const at = await stuckAt(sessionId);
    await markWorldHeadHandled(sessionId, DM);
    expect(await restartStuckWorldUpdate(sessionId, at)).toEqual({
      kind: "backfill-started",
      campaignId,
    });
    expect(await listStuckWorldUpdates()).toEqual([]);
    await db.execute(sql`
      delete from pgboss.job where name = ${JOB_QUEUES.backfillCampaignRecaps}`);
    expect(await listStuckWorldUpdates()).toEqual([
      expect.objectContaining({ sessionId, stage: "needs-recap", handledAt: null }),
    ]);
  });

  it("never marks a chain that never started handled", async () => {
    const campaignId = await campaign();
    const { sessionId } = await unstartedSession(campaignId, 2);
    await markWorldHeadHandled(sessionId, DM);
    expect(await listStuckWorldUpdates()).toEqual([
      expect.objectContaining({ sessionId, stage: "not-started", handledAt: null }),
    ]);
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it("is not listed while the chain is legitimately waiting", async () => {
    // A run of the campaign in progress starts the chain when it ends.
    const busy = await campaign();
    const { sessionId: waiting } = await unstartedSession(busy, 2);
    const { sessionId: other, runId } = await unstartedSession(busy, 0);
    await db.execute(sql`update sessions set active_run_id = ${runId} where id = ${other}`);
    await db.execute(
      sql`update processing_runs set status = 'recapping', updated_at = now(), finished_at = null where id = ${runId}`,
    );

    // The next session is not finished: it failed, so the world passes it,
    // and there is nothing after it.
    const unfinished = await campaign();
    await session(unfinished, 2, "failed");

    // It finished recently: the job it queued may still be on its way.
    const recent = await campaign();
    const { sessionId: fresh } = await unstartedSession(recent, 1, { hoursAgo: 1 });

    // A world job is queued for it.
    const queued = await campaign();
    const { sessionId: withJob } = await unstartedSession(queued, 1);
    await worldJob(queued, "created");

    expect(await listStuckWorldUpdates()).toEqual([]);
    expect(await countOpenSessionProblems()).toBe(0);
    expect(await restartStuckWorldUpdate(waiting, Date.now())).toEqual({ kind: "waiting" });
    expect(await restartStuckWorldUpdate(fresh, Date.now())).toEqual({ kind: "moved" });
    const [{ at }] = [
      await row<{ at: number }>(sql`
        select (extract(epoch from finished_at) * 1000)::float8 as at from processing_runs
        where session_id = ${withJob}`),
    ];
    expect(await restartStuckWorldUpdate(withJob, at)).toEqual({ kind: "live-job" });
  });
});

describe("a world update's give-up clock", () => {
  // An ordinary failure ends the hold's reason but not its time, as for runs:
  // held again before the update is applied, the give-up clock (heldTooLong)
  // goes on from the first hold. The new hold is a new wait, so the worker
  // logs it again, once.
  it("survives an ordinary failure, and the hold after it is logged once", async () => {
    const campaignId = await campaign();
    const sessionId = await session(campaignId, 1);
    const first = await waitWorldUpdate(campaignId, sessionId, "recaps_no_model", "No model");
    expect(first?.began).toBe(true);
    await db.execute(sql`
      update world_updates set waiting_since = (now() at time zone 'UTC') - interval '3 days'
      where session_id = ${sessionId}`);
    const { since: firstHold } = await worldOf(sessionId);

    expect(await recordWorldUpdateFailure(campaignId, sessionId, "500", 13)).toEqual({
      status: "pending",
      attempts: 1,
    });
    expect(await worldOf(sessionId)).toMatchObject({
      waiting_for: null,
      since: firstHold,
      reason_since: null,
      error: "500",
    });

    const again = await waitWorldUpdate(campaignId, sessionId, "recaps_no_model", "No model");
    expect(again).toMatchObject({ began: true, since: new Date(firstHold!) });
    // The reason's own time starts with the new hold, for the failures page.
    expect((await worldOf(sessionId)).reason_since).toBeGreaterThan(firstHold!);
    expect(
      await waitWorldUpdate(campaignId, sessionId, "recaps_no_model", "No model"),
    ).toMatchObject({
      began: false,
      since: new Date(firstHold!),
    });
  });

  it("is cleared when the update gives up or is applied", async () => {
    const campaignId = await campaign();
    const gaveUp = await session(campaignId, 2);
    await waitWorldUpdate(campaignId, gaveUp, "recaps_unreachable", "503");
    await recordWorldUpdateFailure(campaignId, gaveUp, "Libby gave up", 1);
    expect(await worldOf(gaveUp)).toMatchObject({ status: "failed", since: null });

    const applied = await session(campaignId, 1);
    await waitWorldUpdate(campaignId, applied, "recaps_no_model", "No model");
    await recordWorldUpdateFailure(campaignId, applied, "500", 13);
    await record(
      campaignId,
      applied,
      update([page("Marla", "npc", null, ["Marla appeared."], "A ferrywoman.")]),
      noRecap,
    );
    expect(await worldOf(applied)).toMatchObject({
      status: "done",
      waiting_for: null,
      since: null,
    });
  });
});
