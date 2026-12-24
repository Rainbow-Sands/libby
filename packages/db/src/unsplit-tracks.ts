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

// What a track stores when ffmpeg crashed on it, or never got through it, at every
// try, though it works on good files. That may be ffmpeg's fault with one format, so
// a run an admin starts tries again, with an ffmpeg that may be newer. The
// session goes on without it, unlike with TRACK_SPLIT_EXHAUSTED.
export const TRACK_BREAKS_FFMPEG =
  "Libby couldn't prepare this recording for transcribing in several tries, so it is missing from the transcript.";

// Kept on a track that still waits to be cut, once ffmpeg ran into its time limit
// on it (requeueTrackOverTime). No page shows it, and a new run clears it.
export const TRACK_OVER_TIME = "The conversion of this recording ran into its time limit once.";

export function breakingTrackSql(): SQL<boolean> {
  const seg = sessionSegments;
  return sql<boolean>`(${seg.audioStatus} = 'failed'
    and ${seg.error} is not distinct from ${TRACK_BREAKS_FFMPEG})`;
}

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
// one waiting to be split, one whose split used up its retries, one that
// storage didn't have, or one that breaks ffmpeg. A new run cuts it (startClipRetry); one that still isn't
// there, or still breaks it, is a gap again at once. A track that can't be read is a gap for good, and
// isn't counted.
export function unsplitTrackSql(): SQL {
  const seg = sessionSegments;
  return sql`((${seg.audioStatus} = 'recording'
      or (${seg.audioStatus} = 'failed'
        and coalesce(${seg.error} in (${TRACK_SPLIT_EXHAUSTED}, ${TRACK_RECORDING_GONE},
          ${TRACK_BREAKS_FFMPEG}), false)))
    and exists (
      select 1 from ${sessions}
      where ${sessions.id} = ${seg.sessionId} and ${sessions.source} = 'tracks'
    ))`;
}

// Whether the segment in scope is an uploaded per-player recording Libby
// couldn't read (failTrackSplit). Its audio counts as failed like a recorded
// clip that isn't saved, but nothing tries it again: only a new upload helps.
export function unreadRecordingSql(): SQL<boolean> {
  const seg = sessionSegments;
  return sql<boolean>`(${seg.audioStatus} = 'failed'
    and not ${unsplitTrackSql()}
    and exists (
      select 1 from ${sessions} upload
      where upload.id = ${seg.sessionId} and upload.source = 'tracks'
    ))`;
}
