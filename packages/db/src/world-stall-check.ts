import { inArray, sql, type SQL } from "drizzle-orm";
import { liveWorldJobSql } from "./jobs.ts";
import { campaigns, sessions, worldUpdates } from "./schema.ts";
import { quietPendingWorldUpdateSql } from "./session-problems.ts";
import { LostHoldMemo, readWithoutJit } from "./stuck-run-check.ts";

// When a session's world update has stopped, by the failures page's rule
// (listStuckWorldUpdates' "pending" stage), for the pages players and DMs
// see: the campaign list, the session page and its status stream
// (queries.ts), and the world index's and campaign page's empty world
// (getWorldProgress). A world update held for the AI settings, an outage or
// a busy provider carries on by itself from a delayed world job, so it is on
// hold only while that job is live; once it was lost, nothing picks the
// update back up until an admin restarts it, and it is stalled. The same
// goes for one between failed attempts whose retry job was lost.
//
// The quiet part (quietPendingWorldUpdateSql) reads no job table, so a page
// asks it of every session it lists. Only an update it holds for costs a look
// at the job table, once per campaign, kept for a minute in one memo per
// process (lostWorldJobs) like lostHolds, so however many pages ask, the job
// table is read once a minute at most per campaign.

// Whether the session in scope as sessions has a quiet pending world update
// (quietPendingWorldUpdateSql): stalled unless its campaign has a live world
// job, for withWorldStalls to say.
export function worldStallSql(): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from ${worldUpdates}
    where ${worldUpdates.sessionId} = ${sessions.id} and ${quietPendingWorldUpdateSql()}
  )`;
}

// What withWorldStalls needs from a query over sessions.
export function worldStallColumns() {
  return { worldCampaignId: sessions.campaignId, worldStall: worldStallSql() };
}

// Of these campaigns, the ones with no live world job (liveWorldJobSql, the
// failures page's rule). One read of the job table, with JIT off like the
// failures page's queries.
export async function campaignsWithoutLiveWorldJob(
  campaignIds: readonly string[],
): Promise<Set<string>> {
  if (campaignIds.length === 0) return new Set();
  const rows = await readWithoutJit<{ id: string }>(sql`
    select ${campaigns.id} as id from ${campaigns}
    where ${inArray(campaigns.id, [...campaignIds])} and not ${liveWorldJobSql(campaigns.id)}
  `);
  return new Set(rows.map((row) => row.id));
}

// The memo every reader in the process shares, keyed by campaign. Like
// lostHolds, its answer may lag the job table by a minute either way: a
// world job that comes back without the update changing reaches the pages
// within it, and until then they may still say it stalled. An admin's
// restart (restartStuckWorldUpdate) touches the update, so it is no longer
// quiet and clears at once. An update is only asked about once it has been
// quiet for STUCK_PROCESSING_MS, so a minute more changes little. Tests clear it
// (db-setup.ts) so each starts fresh, and again when they change a job.
export const lostWorldJobs = new LostHoldMemo(60_000, campaignsWithoutLiveWorldJob);

// Whether each campaign's quiet pending world update has stalled: the
// campaigns whose world job was lost, looked up together.
export async function stalledWorldCampaigns(campaignIds: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(campaignIds)];
  return unique.length === 0 ? new Set() : lostWorldJobs.lost(unique);
}

// Gives each row a `worldStalled` flag: its world update has stopped, as the
// failures page lists it stuck. A stalled world update is not on hold,
// whatever its wait says, so its waitingFor is null. A quiet pending update
// means no run of its campaign is in progress (worldWaitingSql), so the
// session's waitingFor is the world update's (sessionWaitingFor).
export async function withWorldStalls<
  T extends { waitingFor: unknown; worldCampaignId: string; worldStall: boolean },
>(rows: T[]): Promise<(Omit<T, "worldCampaignId" | "worldStall"> & { worldStalled: boolean })[]> {
  const lost = await stalledWorldCampaigns(
    rows.flatMap((row) => (row.worldStall ? [row.worldCampaignId] : [])),
  );
  return rows.map(({ worldCampaignId, worldStall, ...row }) => {
    const worldStalled = worldStall && lost.has(worldCampaignId);
    return worldStalled ? { ...row, waitingFor: null, worldStalled } : { ...row, worldStalled };
  });
}
