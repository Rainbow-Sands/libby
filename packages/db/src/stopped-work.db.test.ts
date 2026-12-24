import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { nextBackfillStep } from "./backfill.ts";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import { nextRecapLinkStep } from "./recap-link-store.ts";
import {
  countOpenSessionProblems,
  listStuckWorldUpdates,
  markWorldHeadHandled,
} from "./session-problems.ts";
import {
  clearStoppedWork,
  listStoppedWork,
  recordStoppedWork,
  restartStoppedWork,
} from "./stopped-work.ts";
import { DM, campaign, session, unstartedSession } from "./testing/world-fixtures.ts";

// Recap links and recap rewrites of a campaign whose job gave up, on the
// failures page until they are started again or nothing of them is left to do.

const queued = async (queue: string, campaignId: string) =>
  (
    await db.execute(sql`select id from pgboss.job
      where name = ${queue} and data->>'campaignId' = ${campaignId} and state < 'completed'`)
  ).length;

// A session in the world, whose recap has no links yet.
async function unlinkedSession(campaignId: string, daysAgo: number) {
  const id = await session(campaignId, daysAgo);
  await db.execute(
    sql`update sessions set recap_sections = ${JSON.stringify({
      version: 1,
      sections: {},
      stats: { speakers: [], sessionSeconds: 1 },
    })}::text::jsonb where id = ${id}`,
  );
  await db.execute(
    sql`insert into world_updates (session_id, campaign_id, status) values (${id}, ${campaignId}, 'done')`,
  );
  return id;
}
const rewritten = (sessionId: string) =>
  db.execute(
    sql`update sessions set recap_sections = '{"version":1}'::jsonb where id = ${sessionId}`,
  );

describe("recap links that gave up", () => {
  it("are listed without the query's parameters, which entries once had", async () => {
    const campaignId = await campaign();
    await unlinkedSession(campaignId, 1);
    await recordStoppedWork(campaignId, "links", "Failed query: insert $1\nparams: a secret");
    expect(await listStoppedWork()).toEqual([
      expect.objectContaining({ error: "Failed query: insert $1" }),
    ]);
  });

  it("are listed at the session they stopped at, counted once, and start again", async () => {
    const campaignId = await campaign();
    await unlinkedSession(campaignId, 1);
    const first = await unlinkedSession(campaignId, 3);
    // Nothing says so until the job gave up.
    expect(await countOpenSessionProblems()).toBe(0);
    await recordStoppedWork(campaignId, "links", "first error");
    await recordStoppedWork(campaignId, "links", "no such column");

    expect(await listStoppedWork()).toEqual([
      expect.objectContaining({
        campaignId,
        campaignName: "Test campaign",
        work: "links",
        error: "no such column",
        sessionId: first,
        sessionNumber: 1,
        sessionTitle: "Session from 3 days ago",
      }),
    ]);
    expect(await nextRecapLinkStep(campaignId)).toMatchObject({ sessionId: first });
    expect(await countOpenSessionProblems()).toBe(1);

    expect(await restartStoppedWork(campaignId, "links")).toBe(true);
    expect(await queued(JOB_QUEUES.linkCampaignRecaps, campaignId)).toBe(1);
    expect(await listStoppedWork()).toEqual([]);
    expect(await countOpenSessionProblems()).toBe(0);
    // Pressed twice.
    expect(await restartStoppedWork(campaignId, "links")).toBe(false);
  });

  it("go away once the recaps are linked, or a job got somewhere", async () => {
    const campaignId = await campaign();
    const id = await unlinkedSession(campaignId, 1);
    await recordStoppedWork(campaignId, "links", "error");
    await db.execute(sql`insert into world_recap_link_runs (session_id, campaign_id, recap_hash, status)
      select id, campaign_id, md5(recap_sections::text), 'done' from sessions where id = ${id}`);
    expect(await listStoppedWork()).toEqual([]);
    expect(await countOpenSessionProblems()).toBe(0);

    await unlinkedSession(campaignId, 2);
    expect(await listStoppedWork()).toHaveLength(1);
    await clearStoppedWork(campaignId, "links");
    expect(await listStoppedWork()).toEqual([]);
  });

  it("say nothing of a campaign that was deleted meanwhile", async () => {
    await recordStoppedWork("00000000-0000-4000-8000-000000000000", "links", "error");
    expect(await listStoppedWork()).toEqual([]);
  });
});

describe("a recap rewrite that gave up", () => {
  it("replaces the world's entry for the same campaign, and starts again", async () => {
    const campaignId = await campaign();
    const { sessionId } = await unstartedSession(campaignId, 4, { ledger: false });
    await unstartedSession(campaignId, 2, { ledger: false });
    expect(await listStuckWorldUpdates()).toMatchObject([{ sessionId, stage: "needs-recap" }]);
    // An admin had put that one aside before asking for the rewrite after all.
    await markWorldHeadHandled(sessionId, DM);
    await recordStoppedWork(campaignId, "backfill", "error");

    expect(await listStuckWorldUpdates()).toEqual([]);
    expect(await listStoppedWork()).toMatchObject([
      { work: "backfill", sessionId, worldWaits: true },
    ]);
    expect(await nextBackfillStep(campaignId)).toEqual({ kind: "next", sessionId });
    expect(await countOpenSessionProblems()).toBe(1);

    expect(await restartStoppedWork(campaignId, "backfill")).toBe(true);
    expect(await queued(JOB_QUEUES.backfillCampaignRecaps, campaignId)).toBe(1);
    expect(await countOpenSessionProblems()).toBe(0);

    // Lost, it isn't put aside any more.
    await db.execute(sql`
      delete from pgboss.job where name = ${JOB_QUEUES.backfillCampaignRecaps}`);
    expect(await listStuckWorldUpdates()).toMatchObject([{ sessionId, handledAt: null }]);
  });

  it("goes away by itself when the sessions were rewritten one by one, or deleted", async () => {
    const campaignId = await campaign();
    const one = await unstartedSession(campaignId, 4, { ledger: false });
    const other = await unstartedSession(campaignId, 2, { ledger: false });
    await recordStoppedWork(campaignId, "backfill", "error");
    await rewritten(one.sessionId);
    expect(await listStoppedWork()).toMatchObject([{ sessionId: other.sessionId }]);
    await db.execute(sql`delete from sessions where id = ${other.sessionId}`);
    expect(await listStoppedWork()).toEqual([]);
    // What is left is the world, which can take the rewritten one now.
    expect(await listStuckWorldUpdates()).toMatchObject([{ stage: "not-started" }]);
    expect(await countOpenSessionProblems()).toBe(1);
  });

  it.each(["done", "skipped", "failed"])(
    "doesn't say that a session waits for the world which has settled it (%s)",
    async (status) => {
      const campaignId = await campaign();
      const { sessionId } = await unstartedSession(campaignId, 4, { ledger: false });
      await unstartedSession(campaignId, 2, { ledger: false });
      await recordStoppedWork(campaignId, "backfill", "error");
      await db.execute(sql`insert into world_updates (session_id, campaign_id, status)
        values (${sessionId}, ${campaignId}, ${status})`);
      expect(await listStoppedWork()).toMatchObject([{ worldWaits: false }]);
    },
  );

  it("nor one that a later session in the world has passed", async () => {
    const campaignId = await campaign();
    await unstartedSession(campaignId, 4, { ledger: false });
    await unlinkedSession(campaignId, 1);
    await recordStoppedWork(campaignId, "backfill", "error");
    expect(await listStoppedWork()).toMatchObject([{ worldWaits: false }]);
  });
});
