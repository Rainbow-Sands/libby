import { randomUUID } from "node:crypto";
import * as fsp from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ask, makeFolder, readFile, SilentDiskError, statfs } from "./disk.ts";
import { configuredDirs, recordingsDirs, refuseFallback } from "./recordings-dir.ts";
import { replaceNote } from "./removed-clips.ts";

export class NoRecordingsDirError extends Error {}

// Enough to notice a full disk, and written in no time.
const PROBE_BYTES = 1024 * 1024;
// Clips are deleted once they are uploaded, so this is hours of speech.
// The failures page and docs/deployment.md name it.
export const MIN_FREE_BYTES = 100 * 1024 * 1024;
const TRIES = 3;
const PAUSE_MS = 300;
// For a disk that is only slow, when there is no other. People wait for /start's answer.
const PATIENCE_MS = 45_000;

// Permissions, a read-only disk, a quota and a full disk show only when a file is
// really written. Runs as one call to the disk.
async function write(dir: string): Promise<void> {
  await makeFolder(dir);
  const probe = path.join(dir, `.write-test-${randomUUID()}`);
  try {
    const file = await fsp.open(probe, "wx");
    try {
      await file.writeFile(Buffer.alloc(PROBE_BYTES));
      await file.sync();
    } finally {
      await file.close();
    }
  } finally {
    await fsp.rm(probe, { force: true });
  }
}

interface Test {
  // Why the folder can't take a file, null when it can.
  why: unknown;
  // Null when the disk doesn't say.
  free: number | null;
}

// Whoever asks while a folder is being tested gets the same answer, in the order they
// asked: a second test would tell nothing new.
const underWay = new Map<string, Promise<Test>>();

// Never rejects.
function test(dir: string): Promise<Test> {
  const earlier = underWay.get(dir);
  if (earlier) return earlier;
  const testing = tryWriting(dir).finally(() => underWay.delete(dir));
  underWay.set(dir, testing);
  return testing;
}

// Not after one failed write, which may have been a moment's trouble.
async function tryWriting(dir: string): Promise<Test> {
  let why: unknown;
  for (let tries = 0; tries < TRIES; tries++) {
    if (tries) await sleep(PAUSE_MS);
    try {
      await ask(dir, () => write(dir));
      return { why: null, free: await freeBytes(dir) };
    } catch (error) {
      why = error;
      if (error instanceof SilentDiskError) break;
    }
  }
  return { why, free: null };
}

// Whether a small file can be made in a folder on a disk that works.
export async function takesFiles(dir: string): Promise<boolean> {
  const file = path.join(dir, `.write-test-${randomUUID()}`);
  return ask(dir, () => fsp.writeFile(file, "").finally(() => fsp.rm(file, { force: true }))).then(
    () => true,
    () => false,
  );
}

async function freeBytes(dir: string): Promise<number | null> {
  return statfs(dir).then(
    ({ bavail, bsize }) => bavail * bsize,
    () => null,
  );
}

const hasRoom = ({ why, free }: Test) => why === null && (free === null || free >= MIN_FREE_BYTES);
const problem = ({ why, free }: Test) => why ?? `only ${Math.floor(free! / 2 ** 20)} MB left`;

// The place for a new recording: RECORDINGS_DIR while it can take files and isn't nearly
// full, else the fallback if that has room, else RECORDINGS_DIR as long as it takes
// anything, else null. `within` is the folder there that has to be writable. Never rejects.
export async function findRecordingsDir(within = ""): Promise<string | null> {
  await checkFallback();
  const [usual, fallback] = recordingsDirs();
  const dir = path.join(usual!, within);
  const first = await test(dir);
  if (hasRoom(first)) return usual!;
  console.error(`[recordings] can't use ${dir}:`, problem(first));
  if (fallback) {
    const second = await test(path.join(fallback, within));
    if (hasRoom(second)) return fallback;
    console.error(
      `[recordings] nor the fallback folder ${path.join(fallback, within)}:`,
      problem(second),
    );
    if (first.why !== null && second.why instanceof SilentDiskError) {
      return waitForOne([usual!, fallback], within);
    }
  }
  if (first.why === null) return usual!;
  return first.why instanceof SilentDiskError ? waitForOne([usual!], within) : null;
}

// Neither works, but one of them only hasn't answered in time. The first that takes a file
// after all, and has room.
async function waitForOne(roots: string[], within: string): Promise<string | null> {
  const tries = roots.map(async (root, at) => {
    const dir = path.join(root, within);
    await ask(dir, () => write(dir), { patienceMs: PATIENCE_MS });
    const free = await freeBytes(dir);
    if (at > 0 && free !== null && free < MIN_FREE_BYTES) throw new Error("no room");
    return root;
  });
  return Promise.any(tries).catch(() => null);
}

// For a new session of this server. Throws NoRecordingsDirError when there is none.
export async function pickRecordingsDir(guildId: string): Promise<string> {
  const dir = await findRecordingsDir(guildId);
  if (!dir) throw new NoRecordingsDirError(`no folder can take a recording for ${guildId}`);
  if (dir !== recordingsDirs()[0]) {
    console.error(
      `[recordings] recording in the fallback folder ${dir}. Keep this container until its audio is uploaded`,
    );
  }
  return dir;
}

// The default is in a directory where everyone on the computer may make folders. One
// that somebody else made there isn't used: they could read or delete audio, or plant a note.
// Neither is a link of theirs. Where only its owner may make one, an admin did, as with a
// volume. Never rejects.
let lastRefused: string | null = null;
async function checkFallback(): Promise<void> {
  const [, dir] = configuredDirs();
  if (!dir) return refuseFallback(null);
  let stranger: string | null;
  try {
    stranger = await ask(dir, async () => {
      for (const find of [() => dir, () => fsp.realpath(dir)]) {
        const place = await find();
        const { uid } = await fsp.lstat(place);
        const parent = await fsp.stat(path.dirname(place));
        const mine = uid === 0 || uid === process.getuid?.();
        if (!mine && (parent.mode & 0o002) !== 0) return place;
      }
      return null;
    });
  } catch (error) {
    // Any other trouble shows when the folder is needed.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    stranger = null;
  }
  refuseFallback(stranger && dir);
  if (stranger && lastRefused !== dir) {
    console.error(
      `[recordings] not using the fallback folder ${dir}: another user of this computer made ${stranger}. Remove it, or set RECORDINGS_FALLBACK_DIR to another folder`,
    );
  }
  lastRefused = stranger && dir;
}

// In the root of each folder: which two were in use. Notes and audio in one that no longer
// is are never found, and without the note of a stop she records again.
const DIRS_FILE = "recordings-dirs.json";

// Once at startup, before anything reads the folders. Never rejects.
export async function prepareRecordingsDirs(): Promise<void> {
  await checkFallback();
  const now = configuredDirs();
  const gone = new Set<string>();
  for (const root of recordingsDirs()) {
    try {
      const file = path.join(root, DIRS_FILE);
      const before = parseDirs(await readFile(file, "utf8").catch(ifMissing));
      for (const dir of before) if (!now.includes(dir)) gone.add(dir);
      if (before.join("\n") !== now.join("\n")) replaceNote(root, DIRS_FILE, now);
    } catch (error) {
      // No folder yet, or a broken one, which is said elsewhere.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      console.error(`[recordings] could not note the recordings folders in ${root}:`, error);
    }
  }
  if (!gone.size) return;
  console.error(
    `[recordings] ${[...gone].join(" and ")} was a recordings folder before and isn't any more. Libby doesn't look for audio or notes there: audio that isn't uploaded yet waits, and a recording that was stopped while the database was down may go on. If anything is left there, set RECORDINGS_DIR and RECORDINGS_FALLBACK_DIR back`,
  );
}

function ifMissing(error: NodeJS.ErrnoException): string {
  if (error.code === "ENOENT") return "[]";
  throw error;
}

function parseDirs(json: string): string[] {
  try {
    const dirs: unknown = JSON.parse(json);
    if (Array.isArray(dirs)) return dirs.filter((dir) => typeof dir === "string");
  } catch {
    // Written again.
  }
  return [];
}
