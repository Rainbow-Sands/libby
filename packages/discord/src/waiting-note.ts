import path from "node:path";
import { readFileSync, rmSync } from "./disk.ts";
import { replaceNote } from "./removed-clips.ts";

// Beside a session's clips while Libby waits in a voice channel that everyone
// from the session has left: {"since": "<ISO time>", "toldIn": "<channel id>" or
// null}. So a restart meanwhile doesn't end the wait because of people who only
// came since, and doesn't tell them again that they aren't recorded.
const FILE_NAME = "waiting.json";

export interface Waiting {
  // When the last one left. Null when that isn't known.
  since: Date | null;
  // Where people who aren't part of the session were told that they aren't recorded.
  toldIn: string | null;
}

// A disk that fails costs at most a message too many. Never throws.
export function noteWaiting(sessionDir: string, since: number, toldIn: string | null): void {
  try {
    replaceNote(sessionDir, FILE_NAME, { since: new Date(since).toISOString(), toldIn });
  } catch (error) {
    console.error(`[session] could not note the wait in ${sessionDir}:`, error);
  }
}

export function forgetWaiting(sessionDir: string): void {
  for (const name of [FILE_NAME, `${FILE_NAME}.tmp`]) {
    try {
      rmSync(path.join(sessionDir, name), { force: true });
    } catch (error) {
      console.error(`[session] could not remove ${name} in ${sessionDir}:`, error);
    }
  }
}

// Null without a wait. One that can't be read counts, as waiting for nothing is
// better than ending a session whose people may come back.
export function readWaiting(sessionDir: string): Waiting | null {
  try {
    const note = JSON.parse(readFileSync(path.join(sessionDir, FILE_NAME), "utf8")) as Record<
      string,
      unknown
    > | null;
    const since = typeof note?.since === "string" ? new Date(note.since) : null;
    return {
      since: since && !Number.isNaN(since.getTime()) ? since : null,
      toldIn: typeof note?.toldIn === "string" ? note.toldIn : null,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    console.error(`[session] could not read the note of a wait in ${sessionDir}:`, error);
    return { since: null, toldIn: null };
  }
}
