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
import { noteDirs } from "./recordings-dir.ts";

const CLIPS_FILE = "removed-clips.json";
// Who was in the session, for when the list of clips turns out damaged.
const PEOPLE_FILE = "session-people.json";

// Remembers beside the session's clips which of them are being removed, for a
// bot that crashes before they are gone everywhere: nothing else says that they
// weren't the session's, but a stranger's or begun after it had ended. Synchronous, so it is there before anything is
// removed. When the session's disk refuses it, it goes to the other recordings folder,
// and whoever reads it looks in both. A failure is only logged, as the removal goes on
// either way.
export function noteRemovedClips(
  sessionDir: string,
  segmentIds: Iterable<string>,
  people: Iterable<string>,
): void {
  const clips = [...segmentIds];
  const known = [...people];
  for (const directory of noteDirs(sessionDir)) {
    try {
      mkdirSync(directory, { recursive: true });
      writeNote(directory, CLIPS_FILE, clips);
      writeNote(directory, PEOPLE_FILE, known);
      return;
    } catch (error) {
      console.error(`[session] could not note the clips to remove in ${directory}:`, error);
    }
  }
}

// Beside the old one before replacing it, and on the disk before that, so that
// a crash or a power cut leaves one of them whole.
export function writeNote(sessionDir: string, name: string, content: unknown): void {
  replaceNote(sessionDir, name, content, { flush: true });
  const directory = openSync(sessionDir, "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

// Without the flush a power cut may lose the note, but not a crash of the bot.
export function replaceNote(
  sessionDir: string,
  name: string,
  content: unknown,
  { flush = false } = {},
): void {
  const file = path.join(sessionDir, name);
  writeFileSync(`${file}.tmp`, JSON.stringify(content), { flush });
  renameSync(`${file}.tmp`, file);
}

// The clips whose removal is not finished, null without any. "damaged" when
// what the list says makes no sense: the session was ending all the same. Throws
// when the disk fails to say, which may pass.
export function readRemovedClips(sessionDir: string): string[] | "damaged" | null {
  return readList(sessionDir, CLIPS_FILE);
}

// Whether a file in unusable/ is of that clip: the clip itself (setAside in
// clip-files.ts), or what a cut left out of it, named after it (truncateClip in
// @rainbot/worker).
export const isSetAsideOf = (file: string, segmentId: string) =>
  file.startsWith(segmentId) && /^[-.]/.test(file.slice(segmentId.length));

// Everyone who was in the session when the list was made, null when nothing
// says so. Throws like readRemovedClips.
export function readSessionPeople(sessionDir: string): string[] | null {
  const people = readList(sessionDir, PEOPLE_FILE);
  return people === "damaged" ? null : people;
}

// A list only grows, so what its own disk still has of an earlier one and what went
// to the other place belong together.
function readList(sessionDir: string, name: string): string[] | "damaged" | null {
  const found = noteDirs(sessionDir)
    .map((directory) => readListIn(directory, name))
    .filter((list) => list !== null);
  const whole = found.filter((list) => list !== "damaged");
  return whole.length ? [...new Set(whole.flat())] : (found[0] ?? null);
}

function readListIn(sessionDir: string, name: string): string[] | "damaged" | null {
  let json: string;
  try {
    json = readFileSync(path.join(sessionDir, name), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    // The error itself may not name the file, which somebody may have to repair.
    console.error(
      `[session] can't read ${path.join(sessionDir, name)}. Until it can be read, none of this ` +
        "session's clips are saved or removed, and a stranger's clip may still be in it:",
      error,
    );
    throw error;
  }
  let items: unknown;
  try {
    items = JSON.parse(json);
  } catch {
    return "damaged";
  }
  const whole =
    Array.isArray(items) && items.length > 0 && items.every((item) => typeof item === "string");
  return whole ? (items as string[]) : "damaged";
}

export function forgetRemovedClips(sessionDir: string): void {
  try {
    // The list goes first: while it is there, the people may be needed.
    for (const name of [CLIPS_FILE, PEOPLE_FILE]) {
      for (const directory of noteDirs(sessionDir)) {
        rmSync(path.join(directory, `${name}.tmp`), { force: true });
        rmSync(path.join(directory, name), { force: true });
      }
    }
  } catch (error) {
    // Removing them again changes nothing.
    console.error(`[session] could not delete the removal note in ${sessionDir}:`, error);
  }
}
