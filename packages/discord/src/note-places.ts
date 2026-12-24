import path from "node:path";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "./disk.ts";
import { configuredDirs, otherSessionDir } from "./recordings-dir.ts";

// A session's notes lie beside its clips. When its own folder doesn't take one, it goes to the
// same place in the other recordings folder, and whoever reads it looks in both. But only
// the session's own folder may hold things up: the other one is most likely there because
// something is wrong with it. So when only that one can't be read, it counts as having
// no note, unless one may well be in it: this process wrote one there, or the
// session's own folder takes none.

// The notes that this process wrote to the other folder, by their place in the session's own.
const elsewhere = new Set<string>();

// How the note in the session's own folder has to change for what the other one says;
// null when it says that already.
type Combine = (own: string | null, other: string) => string | null;
const combines = new Map<string, Combine>();

// A note of this name is copied into the session's own folder as soon as that takes it
// again: after a restart, only what is there is certain to be found.
export const comesHome = (name: string, combine: Combine): void => void combines.set(name, combine);

function bringHome(sessionDir: string, name: string): void {
  const combine = combines.get(name);
  const other = otherSessionDir(sessionDir);
  if (!combine || !other) return;
  const file = path.join(sessionDir, name);
  try {
    const text = combine(readIfThere(file), readFileSync(path.join(other, name), "utf8"));
    if (text !== null) {
      // Not flushed, as the other one stays until both are removed.
      writeFileSync(`${file}.tmp`, text);
      renameSync(`${file}.tmp`, file);
    }
    elsewhere.delete(file);
  } catch {
    // Not yet, which was said when it went to the other folder.
  }
}

function readIfThere(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const HOME_INTERVAL_MS = 10_000;

// For as long as the process runs.
export function keepBringingNotesHome(signal?: AbortSignal): void {
  const timer = setInterval(() => {
    for (const file of elsewhere) bringHome(path.dirname(file), path.basename(file));
  }, HOME_INTERVAL_MS);
  timer.unref();
  signal?.addEventListener("abort", () => clearInterval(timer), { once: true });
}

// In the root of each folder: which two were in use (folder-choice.ts).
export const DIRS_FILE = "recordings-dirs.json";

// Once a folder is used, unless it says something already.
export function noteRecordingsDirs(root: string): void {
  try {
    writeFileSync(path.join(root, DIRS_FILE), JSON.stringify(configuredDirs()), { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    console.error(`[recordings] could not note the recordings folders in ${root}:`, error);
  }
}

// Folders already said to fail, as they are looked in all the time.
const reported = new Map<string, string>();

function report(directory: string, error: unknown): void {
  const root = path.dirname(path.dirname(directory));
  const what = (error as NodeJS.ErrnoException).code ?? String(error);
  if (reported.get(root) === what) return;
  reported.set(root, what);
  console.error(
    `[recordings] can't look for notes in ${root}, going by those beside the clips:`,
    error,
  );
}

const works = (directory: string) => reported.delete(path.dirname(path.dirname(directory)));

// In the session's directory, or in the other place when that one refuses. Throws
// when neither takes it. `names`: the notes that it writes.
export function writeSomewhere(
  sessionDir: string,
  names: readonly string[],
  write: (directory: string) => void,
): void {
  try {
    write(sessionDir);
  } catch (error) {
    const other = otherSessionDir(sessionDir);
    if (!other) throw error;
    console.error(`[session] ${sessionDir} takes no note, using ${other}:`, error);
    mkdirSync(other, { recursive: true });
    noteRecordingsDirs(path.dirname(path.dirname(other)));
    // First, as part of it may be there after a failure.
    for (const name of names) elsewhere.add(path.join(sessionDir, name));
    write(other);
  }
}

// What `read` finds of that note in both places; it returns null where there is none. Throws
// when a folder that may hold things up fails to say. A note in one place is enough
// unless `every`: then what the two say belongs together.
export function readPlaces<T>(
  sessionDir: string,
  name: string,
  read: (file: string) => T | null,
  { every = false }: { every?: boolean } = {},
): T[] {
  const found: T[] = [];
  let failure: { error: unknown } | null = null;
  try {
    const own = read(path.join(sessionDir, name));
    if (own !== null) found.push(own);
  } catch (error) {
    if (every) throw error;
    failure = { error };
  }
  const other = otherSessionDir(sessionDir);
  if (other) {
    try {
      const theirs = read(path.join(other, name));
      if (theirs !== null) {
        found.push(theirs);
        if (!failure) bringHome(sessionDir, name);
      }
      works(other);
    } catch (error) {
      const needed = every || !found.length;
      if (!failure && needed && mayBeElsewhere(sessionDir, name)) throw error;
      report(other, error);
    }
  }
  if (failure && !found.length) throw failure.error;
  return found;
}

const mayBeElsewhere = (sessionDir: string, name: string) =>
  elsewhere.has(path.join(sessionDir, name)) || !takesNotes(sessionDir);

// Whether a note would be in the session's own folder. Tried in the nearest directory that is
// there, as a session's own is only made when it is needed.
function takesNotes(sessionDir: string): boolean {
  const guildDir = path.dirname(sessionDir);
  for (const directory of [sessionDir, guildDir, path.dirname(guildDir)]) {
    try {
      if (!statSync(directory, { throwIfNoEntry: false })) continue;
      const file = path.join(directory, ".note-test");
      writeFileSync(file, "{}");
      rmSync(file, { force: true });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

// Removes that note in both places. `failed` hears of one that stayed where it matters.
export function removeFromPlaces(
  sessionDir: string,
  name: string,
  failed: (directory: string, error: unknown) => void,
): void {
  const own = path.join(sessionDir, name);
  const other = otherSessionDir(sessionDir);
  for (const directory of other ? [sessionDir, other] : [sessionDir]) {
    try {
      for (const file of [`${name}.tmp`, name]) rmSync(path.join(directory, file), { force: true });
      if (directory === other) elsewhere.delete(own);
    } catch (error) {
      if (directory === sessionDir || elsewhere.has(own)) failed(directory, error);
      else report(directory, error);
    }
  }
}
