import { sql } from "drizzle-orm";
import { sessions, worldUpdates } from "./schema.ts";

// SQL about a campaign's world chain that both world-store.ts and the
// failures page's rules (session-problems.ts) use. It lives apart from both
// so the session pages, which read the failures page's world rule
// (world-stall-check.ts), don't import world-store.ts in a cycle.

// A later session's applied update means the world already moved on past
// this session. Applying it now would write its facts beneath revisions that
// later sessions wrote from a world without them, so the current world would
// still lack them; only rebuilding the world from that session can fix it.
// Later updates that were skipped or failed wrote nothing and do not count.
// The session is the one world_updates row in the outer query.
export const laterSessionApplied = sql`exists (
  select 1 from ${worldUpdates} later
  join ${sessions} later_session on later_session.id = later.session_id
  where later.campaign_id = ${worldUpdates.campaignId}
    and later.status = 'done'
    and later_session.started_at > ${sessions.startedAt}
)`;
