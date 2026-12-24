import { and, eq, isNull, notInArray, sql, type SQL } from "drizzle-orm";
import { db } from "./client.ts";
import { campaigns, sessions, undeletedClips, users } from "./schema.ts";

// Clips of people who weren't part of the session that the Discord bot can't
// delete from its own disk (finishRemovingClips in packages/discord). They are
// in no transcript, but an admin should know that they are still there.

// A disk that refuses once may only have a hiccup.
export const UNDELETED_AFTER_MINUTES = 60;

const listedSql = (): SQL =>
  sql`${undeletedClips.since} <= now() - make_interval(mins => ${UNDELETED_AFTER_MINUTES})`;

export interface FoundUndeletedClips {
  sessionId: string;
  // Those still on the disk.
  segmentIds: readonly string[];
  // Whether the disk refused to delete them, and not only that nobody tried yet.
  refused: boolean;
}

// What the bot found on its disk. Only for sessions it got an answer about: any
// other clip of theirs is gone.
export async function saveUndeletedClips(found: readonly FoundUndeletedClips[]): Promise<void> {
  for (const { sessionId, segmentIds, refused } of found) {
    await db
      .delete(undeletedClips)
      .where(
        and(
          eq(undeletedClips.sessionId, sessionId),
          segmentIds.length ? notInArray(undeletedClips.segmentId, [...segmentIds]) : undefined,
        ),
      );
    if (!refused || !segmentIds.length) continue;
    // Nothing for a session deleted meanwhile.
    await db.execute(sql`
      insert into ${undeletedClips} (session_id, segment_id)
      select ${sessions.id}, unnest(${sql.param(segmentIds)}::text[])
      from ${sessions} where ${sessions.id} = ${sessionId}
      on conflict do nothing
    `);
  }
}

// The sessions with such clips, for the bot to look at again, also when nothing
// is left of their folder.
export async function getSessionsWithUndeletedClips(): Promise<
  { id: string; sessionDir: string; recordingsDisk: string | null }[]
> {
  return db
    .selectDistinct({
      id: sessions.id,
      sessionDir: sessions.sessionDir,
      recordingsDisk: sessions.recordingsDisk,
    })
    .from(undeletedClips)
    .innerJoin(sessions, eq(sessions.id, undeletedClips.sessionId));
}

export interface UndeletedClipsProblem {
  sessionId: string;
  segmentIds: string[];
  sessionTitle: string | null;
  // The session's place in its campaign, oldest first.
  sessionNumber: number;
  sessionStartedAt: Date;
  // The session's directory on the bot's disk.
  sessionDir: string;
  campaignId: string;
  campaignName: string;
  since: Date;
  handledAt: Date | null;
  handledBy: string | null;
}

// For the failures page, open and handled. An entry is handled once all its
// clips are, so one that wasn't listed before opens it again.
export async function listUndeletedClips(): Promise<UndeletedClipsProblem[]> {
  const allHandled = sql`bool_and(${undeletedClips.handledAt} is not null)`;
  return db
    .select({
      sessionId: sessions.id,
      segmentIds: sql<string[]>`array_agg(${undeletedClips.segmentId}
        order by ${undeletedClips.since}, ${undeletedClips.segmentId})`,
      sessionTitle: sessions.title,
      sessionNumber: sql<number>`(select count(*)::int from "sessions" "earlier"
        where "earlier"."campaign_id" = "sessions"."campaign_id"
          and ("earlier"."started_at", "earlier"."id")
            <= ("sessions"."started_at", "sessions"."id"))`,
      sessionStartedAt: sessions.startedAt,
      sessionDir: sessions.sessionDir,
      campaignId: campaigns.id,
      campaignName: campaigns.name,
      since: sql`max(${undeletedClips.since})`.mapWith(undeletedClips.since),
      handledAt: sql`case when ${allHandled} then max(${undeletedClips.handledAt}) end`.mapWith(
        undeletedClips.handledAt,
      ),
      handledBy: sql<string | null>`case when ${allHandled} then max(${users.username}) end`,
    })
    .from(undeletedClips)
    .innerJoin(sessions, eq(sessions.id, undeletedClips.sessionId))
    .innerJoin(campaigns, eq(campaigns.id, sessions.campaignId))
    .leftJoin(users, eq(users.id, undeletedClips.handledByUserId))
    .where(listedSql())
    .groupBy(sessions.id, campaigns.id);
}

// For the badge: the entries that still need a look.
export const openUndeletedClipsSql = (): SQL => sql`
  select distinct ${undeletedClips.sessionId} from ${undeletedClips}
  where ${undeletedClips.handledAt} is null and ${listedSql()}`;

// Works whatever became of the bot's disk, so that no entry stays for good
// after a move to another computer. Only what the page listed is handled.
export async function markUndeletedClipsHandled(sessionId: string, userId: string): Promise<void> {
  await db
    .update(undeletedClips)
    .set({ handledAt: new Date(), handledByUserId: userId })
    .where(
      and(eq(undeletedClips.sessionId, sessionId), isNull(undeletedClips.handledAt), listedSql()),
    );
}

export async function reopenUndeletedClips(sessionId: string): Promise<void> {
  await db
    .update(undeletedClips)
    .set({ handledAt: null, handledByUserId: null })
    .where(eq(undeletedClips.sessionId, sessionId));
}
