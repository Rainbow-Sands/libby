import { getClipStarts, getSessionPeople } from "@rainbot/db";
import { listSidecarSpeakers, listSidecarStarts } from "./clip-files.ts";
import { isRecordingsDiskMissing } from "./clip-folder.ts";
import { clipsToRemove, readStrangerNote, type StrangerNote } from "./stranger-clips.ts";

// How often, and how many times, it is tried again to find out who was in a
// session before a restart, while someone waits whom nobody knows: about 13
// minutes, like everything else in recovery. A database that is away doesn't
// count.
export const ASK_AGAIN_MS = 30_000;
export const MAX_ASKS = 26;
// They are told that nobody is recorded meanwhile once they have waited for
// about a minute.
export const LOOKS_BEFORE_TELLING = 2;
export const TELL_UNSURE_AFTER_MS = 60_000;

export interface EarlierPeople {
  people: Set<string>;
  // False when a clip on disk doesn't say yet whose it is, or the disk is
  // missing, so someone may be missing.
  complete: boolean;
  // Why the note of strangers' clips couldn't be read: then nobody counts for
  // having a clip.
  noteError?: unknown;
  note: StrangerNote | null;
  // In ms since 1970, 0 without a clip.
  lastClipAt: number;
}

// The people of a session from before this process: everyone who has a clip,
// in Postgres or only on disk so far, the campaign's members, and the guests the
// last process saw there. `own` are the
// clips this process began, which may be a stranger's. Their times can't tell, as
// the clock may have been set since. Nor does someone count whose clips the last
// process began without knowing who they were (stranger-clips.ts).
export async function listEarlierPeople(
  sessionId: string,
  sessionDir: string,
  own: ReadonlySet<string> = new Set(),
): Promise<EarlierPeople> {
  let note: StrangerNote | null = null;
  let noteError: unknown = null;
  try {
    note = readStrangerNote(sessionDir);
  } catch (error) {
    console.error(`[session] could not read whose clips in ${sessionDir} are a stranger's:`, error);
    noteError = error;
  }
  const strangers = note?.strangers ?? { has: () => true };
  // The files first: a clip registered meanwhile is then in the database.
  const unregistered = await listSidecarSpeakers(sessionDir, own, strangers);
  const { userIds, lastClipAt, recordingsDisk } = await getSessionPeople(sessionId, own, strangers);
  return {
    people: new Set([...userIds, ...unregistered.userIds, ...(note?.guests ?? [])]),
    note,
    ...(noteError !== null && { noteError }),
    complete: noteError === null && unregistered.complete && !lacksDisk(sessionDir, recordingsDisk),
    lastClipAt: Math.max(lastClipAt?.getTime() ?? 0, unregistered.lastClipAt?.getTime() ?? 0),
  };
}

// Which clips of the last process go, now that only other people than `people` are
// there. The note may be older than the last clip, when the disk didn't take a newer
// one. So a clip that somebody of the session talked after stays whatever it says.
export async function listStrangersClips(
  sessionId: string,
  sessionDir: string,
  note: StrangerNote,
  people: ReadonlySet<string>,
): Promise<string[]> {
  const named = clipsToRemove(note, people);
  if (named.length === 0) return [];
  // The files first: a clip registered meanwhile is then in the database.
  const unregistered = await listSidecarStarts(sessionDir);
  if (!unregistered) return [];
  const starts = [...unregistered, ...(await getClipStarts(sessionId))];
  const startOf = new Map(starts.map((clip) => [clip.segmentId, Date.parse(clip.recordedAt)]));
  const lastOfPeople = Math.max(
    ...starts.filter(({ userId }) => people.has(userId)).map((clip) => Date.parse(clip.recordedAt)),
  );
  // Never true without both times.
  return named.filter((segmentId) => (startOf.get(segmentId) ?? NaN) > lastOfPeople);
}

// Also with a folder for clips there: it may be one left on the mount point. A
// session that doesn't say which disk it was on has only its folder to go by.
function lacksDisk(sessionDir: string, recordingsDisk: string | null): boolean {
  if (!recordingsDisk) return false;
  try {
    return isRecordingsDiskMissing(sessionDir, recordingsDisk);
  } catch (error) {
    console.error(`[session] could not look for the disk of ${sessionDir}:`, error);
    return true;
  }
}
