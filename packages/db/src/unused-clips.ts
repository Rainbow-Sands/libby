import { and, eq, gt, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { db } from "./client.ts";
import { campaigns, sessions, unusedClips, users } from "./schema.ts";
import { keptResultsSql } from "./silent-transcript.ts";

// Clips the Discord bot recorded but couldn't put in their session: it isn't
// certain that they belong there, or the database had no place for them. The
// bot keeps them on its own disk (unusable/ in the session's directory, see
// packages/discord/AGENTS.md) and saves here how many there are, so that the
// failures page and the session page can say so.

export interface FoundUnusedClips {
  sessionId: string;
  segmentIds: readonly string[];
  // The session's own disk is missing, so these come on top of the last count.
  onAnotherDisk?: boolean;
}

// What the bot found on its disk. Only for sessions whose folder it could
// read: without an answer from the disk the last count stands. A clip that was
// never seen before opens an entry that was marked handled again; one that is
// back, as after somebody moved it to listen to it, doesn't.
export async function saveUnusedClips(found: readonly FoundUnusedClips[]): Promise<void> {
  const none = found
    .filter((one) => !one.segmentIds.length && !one.onAnotherDisk)
    .map(({ sessionId }) => sessionId);
  if (none.length) {
    await db.update(unusedClips).set({ clips: 0 }).where(inArray(unusedClips.sessionId, none));
  }
  for (const { sessionId, segmentIds, onAnotherDisk = false } of found) {
    if (!segmentIds.length) continue;
    const ids = sql`${sql.param(segmentIds)}::text[]`;
    const more = sql`not excluded.segment_ids <@ ${unusedClips}.segment_ids`;
    const clips = onAnotherDisk
      ? sql`${unusedClips}.clips + (select count(*) from unnest(excluded.segment_ids) as found(id)
          where found.id <> all(${unusedClips}.segment_ids))`
      : sql`excluded.clips`;
    // Nothing for a session deleted meanwhile.
    await db.execute(sql`
      insert into ${unusedClips} (session_id, clips, segment_ids)
      select ${sessions.id}, cardinality(${ids}), ${ids} from ${sessions} where ${sessions.id} = ${sessionId}
      on conflict (session_id) do update set
        clips = ${clips},
        segment_ids = array(
          select unnest(${unusedClips}.segment_ids) union select unnest(excluded.segment_ids)
        ),
        found_at = case when ${more} then now() else ${unusedClips}.found_at end,
        handled_at = case when ${more} then null else ${unusedClips}.handled_at end,
        handled_by_user_id = case when ${more} then null
          else ${unusedClips}.handled_by_user_id end
      where ${unusedClips}.clips <> ${clips} or ${more}
    `);
  }
}

// Whether the session in scope as sessions is over with neither a transcript nor
// a recap. Some old sessions kept a recap without lines (silent-transcript.ts).
function noTranscriptSql(): SQL<boolean> {
  const { hasRecap, hasTranscript } = keptResultsSql();
  return sql<boolean>`(${sessions.status} in ('done', 'failed')
    and not ${hasTranscript} and not ${hasRecap})`;
}

// For the session page: how many clips the session lacks, whether or not an admin
// deleted them since. Null when it never had any.
export async function getUnusedClips(sessionId: string): Promise<number | null> {
  const [row] = await db
    .select({ clips: sql<number>`cardinality(${unusedClips.segmentIds})` })
    .from(unusedClips)
    .where(eq(unusedClips.sessionId, sessionId));
  return row?.clips ?? null;
}

export interface UnusedClipsProblem {
  sessionId: string;
  // How many are on the bot's disk now.
  clips: number;
  // Whether the session is over without a transcript or a recap.
  noTranscript: boolean;
  sessionTitle: string | null;
  // The session's place in its campaign, oldest first.
  sessionNumber: number;
  sessionStartedAt: Date;
  // The session's directory on the bot's disk.
  sessionDir: string;
  campaignId: string;
  campaignName: string;
  foundAt: Date;
  handledAt: Date | null;
  handledBy: string | null;
}

// For the failures page, open and handled.
export async function listUnusedClips(): Promise<UnusedClipsProblem[]> {
  return db
    .select({
      sessionId: sessions.id,
      sessionTitle: sessions.title,
      sessionNumber: sql<number>`(select count(*)::int from "sessions" "earlier"
        where "earlier"."campaign_id" = "sessions"."campaign_id"
          and ("earlier"."started_at", "earlier"."id")
            <= ("sessions"."started_at", "sessions"."id"))`,
      sessionStartedAt: sessions.startedAt,
      sessionDir: sessions.sessionDir,
      campaignId: campaigns.id,
      campaignName: campaigns.name,
      clips: unusedClips.clips,
      noTranscript: noTranscriptSql(),
      foundAt: unusedClips.foundAt,
      handledAt: unusedClips.handledAt,
      handledBy: users.username,
    })
    .from(unusedClips)
    .innerJoin(sessions, eq(sessions.id, unusedClips.sessionId))
    .innerJoin(campaigns, eq(campaigns.id, sessions.campaignId))
    .leftJoin(users, eq(users.id, unusedClips.handledByUserId))
    .where(gt(unusedClips.clips, 0));
}

// Works whatever became of the bot's disk, so that no entry stays for good
// after a move to another computer. Marking it twice keeps the first admin.
export async function markUnusedClipsHandled(sessionId: string, userId: string): Promise<void> {
  await db
    .update(unusedClips)
    .set({ handledAt: new Date(), handledByUserId: userId })
    .where(and(eq(unusedClips.sessionId, sessionId), isNull(unusedClips.handledAt)));
}

export async function reopenUnusedClips(sessionId: string): Promise<void> {
  await db
    .update(unusedClips)
    .set({ handledAt: null, handledByUserId: null })
    .where(eq(unusedClips.sessionId, sessionId));
}
