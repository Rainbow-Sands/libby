import { getSessionPeople } from "@rainbot/db";
import { listSidecarSpeakers } from "./clip-files.ts";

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
  // False when a clip on disk doesn't say yet whose it is, so someone may be
  // missing.
  complete: boolean;
  // In ms since 1970, 0 without a clip.
  lastClipAt: number;
}

// The people of a session from before this process: everyone who has a clip,
// in Postgres or only on disk so far, and the campaign's members. Clips from
// `before` on are this process's own and may be a stranger's.
export async function listEarlierPeople(
  sessionId: string,
  sessionDir: string,
  before = new Date(),
): Promise<EarlierPeople> {
  // The files first: a clip registered meanwhile is then in the database.
  const unregistered = await listSidecarSpeakers(sessionDir, before);
  const { userIds, lastClipAt } = await getSessionPeople(sessionId, before);
  return {
    people: new Set([...userIds, ...unregistered.userIds]),
    complete: unregistered.complete,
    lastClipAt: Math.max(lastClipAt?.getTime() ?? 0, unregistered.lastClipAt?.getTime() ?? 0),
  };
}
