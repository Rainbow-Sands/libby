import { sql, type SQL } from "drizzle-orm";
import { sessionSegments, sessions } from "./schema.ts";

// What a run, and its track, store when Libby gave up cutting a track into
// clips after every retry (exhaustTrackSplit). The session page explains it.
export const TRACK_SPLIT_EXHAUSTED =
  "Libby couldn't cut a player's recording into lines after several tries.";

// What a track stores when storage answered that it doesn't have it. It is a gap
// that the session page and the failures page name the player of. It is never
// final: the bucket's name may have been wrong, or the file be put back, so a new
// run asks for it again (unsplitTrackSql).
export const TRACK_RECORDING_GONE =
  "Libby no longer has this recording, so it is missing from the transcript.";

export function goneTrackSql(): SQL {
  const seg = sessionSegments;
  return sql`(${seg.audioStatus} = 'failed'
    and ${seg.error} is not distinct from ${TRACK_RECORDING_GONE})`;
}

// The first segment of the player of the segment in scope, which tells players
// without a name apart.
export function playerTrackSql(): SQL<string> {
  const seg = sessionSegments;
  return sql<string>`(
    select min("other"."segment_id") from ${seg} "other"
    where "other"."session_id" = ${seg.sessionId} and "other"."user_id" = ${seg.userId})`;
}

// Whether the segment in scope is a per-player track that never became clips:
// one waiting to be split, one whose split used up its retries, or one that
// storage didn't have. A new run cuts it (startClipRetry); one that still isn't
// there is a gap again at once. A track that can't be read is a gap for good, and
// isn't counted.
export function unsplitTrackSql(): SQL {
  const seg = sessionSegments;
  return sql`((${seg.audioStatus} = 'recording'
      or (${seg.audioStatus} = 'failed'
        and coalesce(${seg.error} in (${TRACK_SPLIT_EXHAUSTED}, ${TRACK_RECORDING_GONE}), false)))
    and exists (
      select 1 from ${sessions}
      where ${sessions.id} = ${seg.sessionId} and ${sessions.source} = 'tracks'
    ))`;
}
