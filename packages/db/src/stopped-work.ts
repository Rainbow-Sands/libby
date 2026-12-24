import { and, eq, sql, type SQL } from "drizzle-orm";
import { needsRecapRewriteSql } from "./backfill.ts";
import { db } from "./client.ts";
import type { StoppableCampaignWork } from "./domain.ts";
import { enqueueCampaignBackfill, enqueueRecapLinks, startJobQueue } from "./jobs.ts";
import { needsRecapLinksSql } from "./recap-link-store.ts";
import { withoutParams } from "./stored-error.ts";
import {
  campaigns,
  handledWorldHeads,
  sessions,
  stoppedCampaignWork,
  worldRecapLinkRuns,
  worldUpdates,
} from "./schema.ts";

// Linking a campaign's recaps and rewriting its old ones is one job at a time
// that queues the next. When such a job used up its attempts, nothing would
// say that the rest never happens, so its dead-letter step notes it here, and
// the admin failures page lists it with a way to start it again.

export async function recordStoppedWork(
  campaignId: string,
  work: StoppableCampaignWork,
  error: string,
): Promise<void> {
  // The campaign may be deleted by now.
  await db.execute(sql`
    insert into ${stoppedCampaignWork} (campaign_id, work, error)
    select ${campaigns.id}, ${work}, ${error} from ${campaigns} where ${campaigns.id} = ${campaignId}
    on conflict (campaign_id, work) do update set error = excluded.error, stopped_at = now()
  `);
}

// A job of that work got somewhere.
export async function clearStoppedWork(
  campaignId: string,
  work: StoppableCampaignWork,
): Promise<void> {
  await db
    .delete(stoppedCampaignWork)
    .where(and(eq(stoppedCampaignWork.campaignId, campaignId), eq(stoppedCampaignWork.work, work)));
}

// Queues the work again and takes it off the list. False when it is no longer
// on it.
export async function restartStoppedWork(
  campaignId: string,
  work: StoppableCampaignWork,
): Promise<boolean> {
  await startJobQueue();
  return db.transaction(async (tx) => {
    const rows = await tx
      .delete(stoppedCampaignWork)
      .where(
        and(eq(stoppedCampaignWork.campaignId, campaignId), eq(stoppedCampaignWork.work, work)),
      )
      .returning({ work: stoppedCampaignWork.work });
    if (rows.length === 0) return false;
    // Nothing is sent when a job is already queued, which does as well.
    if (work === "links") await enqueueRecapLinks({ campaignId }, 0, tx);
    else {
      await enqueueCampaignBackfill({ campaignId }, 0, tx);
      // As in restartWorldHead: should the rewriting be lost, no older mark hides it.
      await tx.delete(handledWorldHeads).where(eq(handledWorldHeads.campaignId, campaignId));
    }
    return true;
  });
}

export interface StoppedCampaignWork {
  campaignId: string;
  campaignName: string;
  work: StoppableCampaignWork;
  error: string;
  at: Date;
  // The oldest session it hadn't got to.
  sessionId: string;
  sessionTitle: string | null;
  sessionNumber: number;
  sessionStartedAt: Date;
  // Whether every session it hadn't got to can still join the world: none is
  // in it, or was passed by a later one that is.
  worldWaits: boolean;
}

// The sessions stopped work still has to do, in `campaign_id` of `stopped`.
// Work with none left is done, whoever did it, and isn't listed.
const leftToDo = () => sql`(
  select ${sessions.id} as id, ${sessions.startedAt} as started_at
  from ${sessions}
  join ${worldUpdates} on ${worldUpdates.sessionId} = ${sessions.id}
  left join ${worldRecapLinkRuns} on ${worldRecapLinkRuns.sessionId} = ${sessions.id}
  where stopped.work = 'links' and ${sessions.campaignId} = stopped.campaign_id
    and ${needsRecapLinksSql()}
  union all
  select ${sessions.id}, ${sessions.startedAt}
  from ${sessions}
  where stopped.work = 'backfill' and ${sessions.campaignId} = stopped.campaign_id
    and ${needsRecapRewriteSql()}
)`;

// One row per stopped work that has something left to do.
export function stoppedWorkQuery(): SQL {
  return sql`
    select stopped.campaign_id, stopped.work, stopped.error, stopped.stopped_at,
      left_over.id as session_id, left_over.started_at
    from ${stoppedCampaignWork} stopped
    cross join lateral (select * from ${leftToDo()} todo order by todo.started_at, todo.id limit 1) left_over
  `;
}

export async function listStoppedWork(): Promise<StoppedCampaignWork[]> {
  const rows = await db.execute<{
    campaign_id: string;
    campaign_name: string;
    work: StoppableCampaignWork;
    error: string;
    at_ms: number;
    session_id: string;
    session_title: string | null;
    session_number: number;
    started_ms: number;
    world_waits: boolean;
  }>(sql`
    select stopped.campaign_id, c.name as campaign_name, stopped.work, stopped.error,
      (extract(epoch from stopped.stopped_at) * 1000)::float8 as at_ms,
      stopped.session_id, s.title as session_title,
      (select count(*)::int from ${sessions} earlier
        where earlier.campaign_id = s.campaign_id
          and (earlier.started_at, earlier.id) <= (s.started_at, s.id)) as session_number,
      (extract(epoch from s.started_at) * 1000)::float8 as started_ms,
      not exists (
        select 1 from ${leftToDo()} todo
        where exists (
          select 1 from ${worldUpdates} settled
          where settled.session_id = todo.id and settled.status <> 'pending'
        ) or exists (
          select 1 from ${worldUpdates} applied
          join ${sessions} applied_session on applied_session.id = applied.session_id
          where applied.campaign_id = stopped.campaign_id and applied.status = 'done'
            and applied_session.started_at >= todo.started_at
        )
      ) as world_waits
    from (${stoppedWorkQuery()}) stopped
    join ${campaigns} c on c.id = stopped.campaign_id
    join ${sessions} s on s.id = stopped.session_id
    order by stopped.stopped_at desc
  `);
  return rows.map((row) => ({
    campaignId: row.campaign_id,
    campaignName: row.campaign_name,
    work: row.work,
    error: withoutParams(row.error),
    at: new Date(row.at_ms),
    sessionId: row.session_id,
    sessionTitle: row.session_title,
    sessionNumber: row.session_number,
    sessionStartedAt: new Date(row.started_ms),
    worldWaits: row.world_waits,
  }));
}
