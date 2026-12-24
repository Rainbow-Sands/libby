import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  type FoundUndeletedClips,
  getClosedSessionDirs,
  getSessionsWithUndeletedClips,
  saveUndeletedClips,
} from "@rainbot/db";
import { refusedRemovals } from "./clip-files.ts";
import { findRecordingsDisk } from "./clip-folder.ts";
import { isSetAsideOf, readRemovedClips } from "./removed-clips.ts";
import type { ClosedSessionDir } from "./unused-clips.ts";

// Clips of people from outside the session, or begun after it had ended, that the
// disk won't delete
// (finishRemovingClips in clip-files.ts). Which they are is saved for the failures
// page, by the clips' random ids, until they are gone. To be called after that was
// tried. Never rejects.
export async function noteUndeletedClips(): Promise<void> {
  try {
    const sessions = new Map<string, ClosedSessionDir>();
    // Also those with nothing left on the disk, whose entry has to go.
    for (const session of await getSessionsWithUndeletedClips()) sessions.set(session.id, session);
    for (const session of await listRefused()) sessions.set(session.id, session);

    const found: FoundUndeletedClips[] = [];
    for (const session of sessions.values()) {
      const segmentIds = await listUndeleted(session);
      if (segmentIds === null) continue;
      // An admin may have deleted them, or the whole folder.
      if (!segmentIds.length) refusedRemovals.delete(session.sessionDir);
      const refused = refusedRemovals.has(session.sessionDir);
      found.push({ sessionId: session.id, segmentIds, refused });
    }
    if (found.length) await saveUndeletedClips(found);
  } catch (error) {
    console.error(
      "[clips] could not save which clips can't be deleted, trying again later:",
      error,
    );
  }
}

async function listRefused(): Promise<ClosedSessionDir[]> {
  const byGuild = new Map<string, string[]>();
  for (const sessionDir of refusedRemovals) {
    // In whichever recordings folder it is.
    const guildId = path.basename(path.dirname(sessionDir));
    const sessionId = path.basename(sessionDir);
    byGuild.set(guildId, [...(byGuild.get(guildId) ?? []), sessionId]);
  }
  const closed = [...byGuild].map(([guildId, ids]) => getClosedSessionDirs(guildId, ids));
  return (await Promise.all(closed)).flat();
}

// Null when the disk doesn't say, or isn't there, so that the entry stays as it is.
async function listUndeleted(session: ClosedSessionDir): Promise<string[] | null> {
  const { sessionDir, recordingsDisk } = session;
  let removed: ReturnType<typeof readRemovedClips>;
  try {
    if (findRecordingsDisk(sessionDir, recordingsDisk) === "missing") return null;
    removed = readRemovedClips(sessionDir);
  } catch {
    return null;
  }
  if (removed === "damaged") return null;
  if (removed === null) return [];
  try {
    const files = (
      await Promise.all(["clips", "unusable"].map((name) => list(path.join(sessionDir, name))))
    ).flat();
    return removed.filter((id) => files.some((file) => isSetAsideOf(file, id)));
  } catch {
    // It refused to delete them as well, for all anyone knows.
    return refusedRemovals.has(sessionDir) ? removed : null;
  }
}

async function list(folder: string): Promise<string[]> {
  try {
    return await readdir(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
