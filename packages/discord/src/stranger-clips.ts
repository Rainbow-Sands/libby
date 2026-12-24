import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { replaceNote } from "./removed-clips.ts";

// Beside a session's clips: which of them are of people who weren't known to be
// part of the session, as {"<segment id>": "<user id>"}. While the gateway is down
// Libby records people without seeing who they are, and checks once it is back. If
// the process ends before that, the next one would take everybody who has a clip
// for one of the session's people.
const FILE_NAME = "stranger-clips.json";

export interface StrangerClips {
  // A clip has begun.
  add: (segmentId: string, userId: string) => void;
  // Someone may have become part of the session.
  update: () => void;
}

/** Keeps the note up to date. `knows` is SessionCompany's. */
export function trackStrangerClips(
  sessionDir: string,
  knows: (userId: string) => boolean,
): StrangerClips {
  let clips = new Map<string, string>();
  // Until the note of the process before could be read, it isn't replaced: who is
  // in it would count as one of the session's people.
  let read = false;
  const readNote = () => {
    if (read) return true;
    try {
      clips = new Map([...readStrangerClips(sessionDir), ...clips]);
      read = true;
    } catch (error) {
      console.error(`[session] could not read the strangers' clips of ${sessionDir}:`, error);
    }
    return read;
  };
  readNote();
  // Whether the note on disk says something else.
  let changed = false;
  const update = () => {
    if (!readNote()) return;
    const strangers = new Map([...clips].filter(([, userId]) => !knows(userId)));
    changed ||= strangers.size !== clips.size;
    clips = strangers;
    if (!changed) return;
    try {
      if (clips.size) replaceNote(sessionDir, FILE_NAME, Object.fromEntries(clips));
      else remove(sessionDir);
      changed = false;
    } catch (error) {
      console.error(`[session] could not note strangers' clips in ${sessionDir}:`, error);
    }
  };
  return {
    add: (segmentId, userId) => {
      if (!knows(userId)) {
        clips.set(segmentId, userId);
        changed = true;
      }
      update();
    },
    update,
  };
}

// Throws when the disk fails to say, which may pass. A damaged note counts as none:
// better a stranger who counts as one of the session's people than its people
// who don't.
export function readStrangerClips(sessionDir: string): Map<string, string> {
  let json: string;
  try {
    json = readFileSync(path.join(sessionDir, FILE_NAME), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw error;
  }
  try {
    const clips = Object.entries(JSON.parse(json) as Record<string, unknown>);
    if (clips.every((clip): clip is [string, string] => typeof clip[1] === "string")) {
      return new Map(clips);
    }
  } catch {
    // Below.
  }
  console.error(`[session] the note of strangers' clips in ${sessionDir} is damaged`);
  return new Map();
}

// Once nobody can go on with the session.
export function forgetStrangerClips(sessionDir: string): void {
  try {
    remove(sessionDir);
  } catch (error) {
    console.error(`[session] could not remove ${FILE_NAME} in ${sessionDir}:`, error);
  }
}

function remove(sessionDir: string): void {
  for (const name of [FILE_NAME, `${FILE_NAME}.tmp`]) {
    rmSync(path.join(sessionDir, name), { force: true });
  }
}
