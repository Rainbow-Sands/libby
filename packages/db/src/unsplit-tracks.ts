import { sql, type SQL } from "drizzle-orm";
import { sessionSegments, sessions } from "./schema.ts";

// What a run, and its track, store when Libby gave up cutting a track into
// clips after every retry (exhaustTrackSplit). The session page explains it.
export const TRACK_SPLIT_EXHAUSTED =
  "Libby couldn't cut a player's recording into lines after several tries.";

// What a track stores when storage answered that it doesn't have it. It is a gap
// that the session page and the failures page name the player of.
export const TRACK_RECORDING_GONE =
  "Libby no longer has this recording, so it is missing from the transcript.";

export function goneTrackSql(): SQL {
  const seg = sessionSegments;
  return sql`(${seg.audioStatus} = 'failed'
    and ${seg.error} is not distinct from ${TRACK_RECORDING_GONE})`;
}

// Whether the player of the track in scope has something else in the session that
// isn't gone: the upload form takes several recordings of one player.
export function playerHasMoreSql(): SQL<boolean> {
  const seg = sessionSegments;
  return sql<boolean>`exists (
    select 1 from ${seg} "other"
    where "other"."session_id" = ${seg.sessionId} and "other"."user_id" = ${seg.userId}
      and not ("other"."audio_status" = 'failed'
        and "other"."error" is not distinct from ${TRACK_RECORDING_GONE}))`;
}

// Whether the segment in scope is a per-player track that never became clips:
// one waiting to be split, or one whose split used up its retries. Its whole
// recording is still stored, so a new run can cut it (startClipRetry). A track
// that can't be read, or is gone, is a gap instead, and isn't counted.
export function unsplitTrackSql(): SQL {
  const seg = sessionSegments;
  return sql`((${seg.audioStatus} = 'recording'
      or (${seg.audioStatus} = 'failed'
        and ${seg.error} is not distinct from ${TRACK_SPLIT_EXHAUSTED}))
    and exists (
      select 1 from ${sessions}
      where ${sessions.id} = ${seg.sessionId} and ${sessions.source} = 'tracks'
    ))`;
}
