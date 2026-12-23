import { sql } from "drizzle-orm";
import { sessions, worldUpdates } from "./schema.ts";
import { notesHoldLeftOutSql, notesLostSql } from "./speaker-naming.ts";

// SQL about a campaign's world chain that both world-store.ts and the
// failures page's rules (session-problems.ts) use. It lives apart from both
// so the session pages, which read the failures page's world rule
// (world-stall-check.ts), don't import world-store.ts in a cycle.

// A later session's applied update means the world already moved on past
// this session. Applying it now would write its facts beneath revisions that
// later sessions wrote from a world without them, so the current world would
// still lack them, so this session stays out of the world for good.
// Later updates that were skipped or failed wrote nothing and do not count.
// The session is the sessions row in the outer query.
export const laterSessionApplied = sql`exists (
  select 1 from ${worldUpdates} later
  join ${sessions} later_session on later_session.id = later.session_id
  where later.campaign_id = ${sessions.campaignId}
    and later.status = 'done'
    and later_session.started_at > ${sessions.startedAt}
)`;

// Whether an admin can retry a session's failed world update: "available",
// "later-sessions" when a later session has been applied since (see
// laterSessionApplied; also while it is regenerated, which changes nothing
// about that), or "session-unfinished" while the session itself is
// not done (failed) or a run is regenerating it (it stays done meanwhile),
// which the chain would pass over or wait for, or "notes-withheld" while its
// notes may hold what a voice left out since said (notesHoldLeftOutSql): the
// chain would skip it until the recap is rewritten or the voice is back. The
// same while its notes are lost (notesLostSql).
export type WorldUpdateRetry =
  | "available"
  | "later-sessions"
  | "session-unfinished"
  | "notes-withheld";

export const worldUpdateRetry = sql<WorldUpdateRetry>`case
  when ${laterSessionApplied} then 'later-sessions'
  when ${sessions.status} <> 'done' or ${sessions.activeRunId} is not null then 'session-unfinished'
  when ${notesHoldLeftOutSql()} or ${notesLostSql()} then 'notes-withheld'
  else 'available'
end`;
