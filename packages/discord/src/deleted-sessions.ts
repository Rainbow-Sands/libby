import path from "node:path";
import { getDeletedSessionIds } from "@rainbot/db";
import { readdir, rm } from "./disk.ts";
import { forgetUnwrittenSidecars } from "./clip-files.ts";
import { getActiveSessions } from "./recording.ts";

// Deletes what is left on disk of sessions someone deleted. Only a session
// deleteSession listed counts: one merely missing from the database may mean
// that this is the wrong or a new one. Goes by the directories, not the
// servers the bot is in. One still being recorded here is left for the next
// time, once its recording has ended. Never rejects.
export async function clearDeletedSessions(root: string): Promise<void> {
  for (const guildId of await readdir(root).catch(() => [])) {
    try {
      const names = await readdir(path.join(root, guildId)).catch(() => []);
      for (const sessionId of await getDeletedSessionIds(names)) {
        if (getActiveSessions().some((session) => session.sessionId === sessionId)) continue;
        const sessionDir = path.join(root, guildId, sessionId);
        await rm(sessionDir, { recursive: true, force: true });
        forgetUnwrittenSidecars(sessionDir);
        console.log(`[clips] removed the clips of deleted session ${sessionId}`);
      }
    } catch (error) {
      console.error(`[clips] could not clear deleted sessions of ${guildId}:`, error);
    }
  }
}
