import { access, readdir } from "node:fs/promises";
import path from "node:path";
import { getClosedSessionDirs, saveUnusedClips } from "@rainbot/db";
import { checkClipAudio } from "./clip-files.ts";
import { getActiveSessions } from "./recording.ts";

// Clips that can't be put in their session are kept in unusable/ in its
// directory (setAside in clip-files.ts). How many there are is saved for the
// failures page and the session page, which can't see this disk, by the clips'
// random ids, so that none is counted twice. Neither the audio nor whose it may
// be leaves the bot.

interface SessionDir {
  id: string;
  sessionDir: string;
}

// Every closed session with files left on disk. Never rejects.
export async function noteAllUnusedClips(root: string): Promise<void> {
  for (const guildId of await readdir(root).catch(() => [])) {
    try {
      const names = await readdir(path.join(root, guildId)).catch(() => []);
      await noteUnusedClips(await getClosedSessionDirs(guildId, names));
    } catch (error) {
      console.error(`[clips] could not look for unused clips of ${guildId}:`, error);
    }
  }
}

// To be called before anything removes the sessions' directories: once one is
// gone, nothing says any more that its folder was empty. Never rejects.
export async function noteUnusedClips(closed: readonly SessionDir[]): Promise<void> {
  const live = new Set(getActiveSessions().map(({ sessionId }) => sessionId));
  const found: { sessionId: string; segmentIds: string[] }[] = [];
  for (const { id: sessionId, sessionDir } of closed) {
    if (live.has(sessionId)) continue;
    const segmentIds = await listUnused(sessionDir);
    if (segmentIds !== null) found.push({ sessionId, segmentIds });
  }
  if (!found.length) return;
  try {
    await saveUnusedClips(found);
  } catch (error) {
    console.error(
      "[clips] could not save how many clips can't be used, trying again later:",
      error,
    );
  }
}

// Null when the disk doesn't say, so that the last count stands: the folder
// can't be read now, or the session's directory isn't there, as after a move to
// another computer without it.
async function listUnused(sessionDir: string): Promise<string[] | null> {
  const folder = path.join(sessionDir, "unusable");
  try {
    const clips = (await readdir(folder)).filter((file) => path.extname(file) === ".ogg");
    const audio = clips.map((file) => checkClipAudio(path.join(folder, file)));
    if (audio.includes("unreadable")) return null;
    // A file too short to hold any audio is no clip.
    return clips.filter((_, i) => audio[i] === "usable").map((file) => path.parse(file).name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`[clips] could not list the clips in ${folder}:`, error);
      return null;
    }
  }
  return access(sessionDir).then(
    () => [],
    () => null,
  );
}
