import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { enqueueWorldUpdate, startJobQueue } from "./jobs.ts";
import { getCampaignDetail, getSessionDetail, getSessionProgress } from "./queries.ts";
import { createRecordingSession } from "./recording.ts";
import { listStuckWorldUpdates } from "./session-problems.ts";
import { restartStuckWorldUpdate } from "./stuck-runs.ts";
import { campaign, session } from "./testing/world-fixtures.ts";
import { lostWorldJobs } from "./world-stall-check.ts";
import { getWorldProgress, recordWorldUpdateFailure, waitWorldUpdate } from "./world-store.ts";

// What players and DMs are told about a held world update, on every path
// that tells them: the campaign page's list (getCampaignDetail), the session
// page (getSessionDetail), its status stream (getSessionProgress) and the
// empty world's note on the world index and campaign page
// (getWorldProgress). A held update whose world job was lost is stuck, as
// /admin/failures lists it (listStuckWorldUpdates), so none of them may still
// say Libby will pick it back up.

// A session's world update held as the worker holds it (no model set), or
// between failed attempts, last changed three hours ago (past
// STUCK_PROCESSING_MS), with no world job for the campaign.
async function quietWorld(options: { failedFirst?: boolean } = {}) {
  const campaignId = await campaign();
  const sessionId = await session(campaignId, 1);
  if (options.failedFirst) {
    await recordWorldUpdateFailure(campaignId, sessionId, "500 Internal Server Error", 13);
  } else {
    await waitWorldUpdate(campaignId, sessionId, "recaps_no_model", "No model for recaps");
  }
  await db.execute(sql`
    update world_updates set updated_at = (now() at time zone 'UTC') - interval '3 hours'
    where session_id = ${sessionId}`);
  return { campaignId, sessionId };
}

// A world job for the campaign in `state`; an active one last beat
// `beatMinutesAgo` minutes ago with a 60-second heartbeat.
async function worldJob(
  campaignId: string,
  state: "created" | "active" | "failed",
  beatMinutesAgo = 0,
) {
  await startJobQueue();
  const id = await enqueueWorldUpdate({ campaignId });
  const beat = sql`now() - make_interval(mins => ${beatMinutesAgo})`;
  await db.execute(sql`
    update pgboss.job set state = ${state}::pgboss.job_state,
      started_on = case when ${state} = 'created' then null else ${beat} end,
      heartbeat_on = case when ${state} = 'active' then ${beat} else null end,
      heartbeat_seconds = 60,
      completed_on = case when ${state} = 'failed' then now() else null end
    where id = ${id}::uuid`);
  return id!;
}

// The hold and stall each surface reports for the session.
async function surfaces(world: { campaignId: string; sessionId: string }) {
  const detail = await getCampaignDetail(world.campaignId);
  const listed = detail?.sessions.find((row) => row.id === world.sessionId);
  const page = await getSessionDetail(world.sessionId);
  const stream = await getSessionProgress(world.sessionId);
  const progress = await getWorldProgress(world.campaignId);
  return {
    list: { waitingFor: listed?.waitingFor, worldStalled: listed?.worldStalled },
    page: { waitingFor: page?.waitingFor, worldStalled: page?.worldStalled },
    stream: { waitingFor: stream?.waitingFor, worldStalled: stream?.worldStalled },
    world: { waitingFor: progress.writing?.waitingFor, worldStalled: progress.writing?.stalled },
  };
}

const everywhere = (waitingFor: string | null, worldStalled: boolean) => {
  const one = { waitingFor, worldStalled };
  return { list: one, page: one, stream: one, world: one };
};

const listedStuck = async (sessionId: string) =>
  (await listStuckWorldUpdates()).some((entry) => entry.sessionId === sessionId);

describe("a held world update on the pages players and DMs see", () => {
  it("stays On hold while a world job is queued to wake it", async () => {
    const world = await quietWorld();
    await worldJob(world.campaignId, "created");
    expect(await surfaces(world)).toEqual(everywhere("recaps_no_model", false));
    expect(await listedStuck(world.sessionId)).toBe(false);
  });

  it("stays On hold while its world job runs with a fresh heartbeat", async () => {
    const world = await quietWorld();
    await worldJob(world.campaignId, "active", 1);
    expect(await surfaces(world)).toEqual(everywhere("recaps_no_model", false));
  });

  it("is stalled, not On hold, once its world job was lost", async () => {
    const world = await quietWorld();
    await worldJob(world.campaignId, "failed");
    expect(await listedStuck(world.sessionId)).toBe(true);
    expect(await surfaces(world)).toEqual(everywhere(null, true));
  });

  it("is stalled once its running job's worker stopped beating", async () => {
    const world = await quietWorld();
    await worldJob(world.campaignId, "active", 10);
    expect(await listedStuck(world.sessionId)).toBe(true);
    expect(await surfaces(world)).toEqual(everywhere(null, true));
  });

  it("is stalled between failed attempts once the retry job was lost", async () => {
    const world = await quietWorld({ failedFirst: true });
    expect(await listedStuck(world.sessionId)).toBe(true);
    expect(await surfaces(world)).toEqual(everywhere(null, true));
  });

  it("stays On hold while it changed recently, job or not", async () => {
    const campaignId = await campaign();
    const sessionId = await session(campaignId, 1);
    await waitWorldUpdate(campaignId, sessionId, "recaps_no_model", "No model");
    expect(await surfaces({ campaignId, sessionId })).toEqual(everywhere("recaps_no_model", false));
  });

  it("stays On hold while the chain waits on an earlier session first", async () => {
    const world = await quietWorld();
    // An earlier finished session with no world update: the chain takes it
    // first, so this update isn't the one it stopped at.
    await session(world.campaignId, 3);
    expect(await listedStuck(world.sessionId)).toBe(false);
    const { list, page, stream } = await surfaces(world);
    expect({ list, page, stream }).toEqual({
      list: { waitingFor: "recaps_no_model", worldStalled: false },
      page: { waitingFor: "recaps_no_model", worldStalled: false },
      stream: { waitingFor: "recaps_no_model", worldStalled: false },
    });
  });

  it("stays On hold while another session of the campaign has a run in progress", async () => {
    const world = await quietWorld();
    // That run starts the chain again when it ends (worldWaitingSql).
    await createRecordingSession({
      id: `rec-${world.campaignId.slice(0, 8)}`,
      campaignId: world.campaignId,
      channelId: "channel-1",
      sessionDir: "/recording",
    });
    expect(await listedStuck(world.sessionId)).toBe(false);
    const { list, page, stream } = await surfaces(world);
    expect({ list, page, stream }).toEqual({
      list: { waitingFor: "recaps_no_model", worldStalled: false },
      page: { waitingFor: "recaps_no_model", worldStalled: false },
      stream: { waitingFor: "recaps_no_model", worldStalled: false },
    });
    // The world index names the running session as what the chain waits on.
    expect((await getWorldProgress(world.campaignId)).writing).toMatchObject({
      stalled: false,
      blockedBy: { reason: "active-run" },
    });
  });

  it("goes back On hold once an admin restarts it", async () => {
    const world = await quietWorld();
    expect(await surfaces(world)).toEqual(everywhere(null, true));
    const [stuck] = await listStuckWorldUpdates();
    expect(await restartStuckWorldUpdate(world.sessionId, stuck!.at.getTime())).toMatchObject({
      kind: "restarted",
    });
    // The restart touches the update, so it is no longer quiet: every page
    // drops the stall at once, whatever the memo still holds.
    expect(await listedStuck(world.sessionId)).toBe(false);
    expect(await surfaces(world)).toEqual(everywhere("recaps_no_model", false));
  });

  it("reads the job table once a minute at most per campaign", async () => {
    const world = await quietWorld();
    await worldJob(world.campaignId, "created");
    expect((await surfaces(world)).page).toEqual({
      waitingFor: "recaps_no_model",
      worldStalled: false,
    });
    // The job is lost, but every page keeps the memo's answer until it
    // expires, so none of them reads the job table again meanwhile.
    await db.execute(sql`update pgboss.job set state = 'failed', completed_on = now()`);
    expect(await surfaces(world)).toEqual(everywhere("recaps_no_model", false));
    lostWorldJobs.clear();
    expect(await surfaces(world)).toEqual(everywhere(null, true));
  });
});
