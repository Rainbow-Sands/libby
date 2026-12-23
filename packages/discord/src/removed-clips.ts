import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const CLIPS_FILE = "removed-clips.json";
// Who was in the session, for when the list of clips turns out damaged.
const PEOPLE_FILE = "session-people.json";

// Remembers beside the session's clips which of them are being removed, for a
// bot that crashes before they are gone everywhere: nothing else says that they
// weren't the session's. Synchronous, so it is there before anything is
// removed. A failure is only logged, as the removal goes on either way.
export function noteRemovedClips(
  sessionDir: string,
  segmentIds: Iterable<string>,
  people: Iterable<string>,
): void {
  try {
    mkdirSync(sessionDir, { recursive: true });
    writeList(sessionDir, CLIPS_FILE, segmentIds);
    writeList(sessionDir, PEOPLE_FILE, people);
  } catch (error) {
    console.error(`[session] could not note the clips to remove in ${sessionDir}:`, error);
  }
}

// Beside the old one before replacing it, and on the disk before that, so that
// a crash or a power cut leaves one of them whole.
function writeList(sessionDir: string, name: string, items: Iterable<string>): void {
  const file = path.join(sessionDir, name);
  writeFileSync(`${file}.tmp`, JSON.stringify([...items]), { flush: true });
  renameSync(`${file}.tmp`, file);
  const directory = openSync(sessionDir, "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

// The clips whose removal is not finished, null without any. "damaged" when
// there is a list that can't be read: the session was ending all the same.
export function readRemovedClips(sessionDir: string): string[] | "damaged" | null {
  return readList(sessionDir, CLIPS_FILE);
}

// Everyone who was in the session when the list was made, null when that can't
// be read.
export function readSessionPeople(sessionDir: string): string[] | null {
  const people = readList(sessionDir, PEOPLE_FILE);
  return people === "damaged" ? null : people;
}

function readList(sessionDir: string, name: string): string[] | "damaged" | null {
  const file = path.join(sessionDir, name);
  try {
    const items: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(items) && items.length && items.every((item) => typeof item === "string")) {
      return items;
    }
    console.error(`[session] ${file} is damaged`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    console.error(`[session] ${file} can't be read:`, error);
  }
  return "damaged";
}

export function forgetRemovedClips(sessionDir: string): void {
  try {
    // The list goes last: while it is there, the people may be needed.
    for (const name of [PEOPLE_FILE, CLIPS_FILE]) {
      rmSync(path.join(sessionDir, `${name}.tmp`), { force: true });
      rmSync(path.join(sessionDir, name), { force: true });
    }
  } catch (error) {
    // Removing them again changes nothing.
    console.error(`[session] could not delete the removal note in ${sessionDir}:`, error);
  }
}
