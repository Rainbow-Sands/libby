import { randomUUID } from "node:crypto";
import * as fsp from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ask, isSilent, lookAtDisks, makeFolder, readFile, SilentDiskError } from "./disk.ts";
import { configuredDirs, recordingsDirs, refuseFallback } from "./recordings-dir.ts";
import { DIRS_FILE, noteRecordingsDirs } from "./note-places.ts";
import { replaceNote } from "./removed-clips.ts";

export class NoRecordingsDirError extends Error {}

// Enough to notice a full disk, and written in no time.
const PROBE_BYTES = 1024 * 1024;
// Clips are deleted once they are uploaded, so this is hours of speech.
// The failures page and docs/deployment.md name it.
export const MIN_FREE_BYTES = 100 * 1024 * 1024;
// Once RECORDINGS_DIR had less, so that she doesn't go back and forth.
export const FREE_AGAIN_BYTES = 2 * MIN_FREE_BYTES;
const TRIES = 3;
const PAUSE_MS = 300;
// A disk may work and still take longer to write a file out. Then the other folder is
// the better place, if it is faster. It says nothing about the disk (disk.ts).
export const WRITE_LIMIT_MS = 5_000;
// When there is no better place. People wait for /start's answer.
const PATIENCE_MS = 45_000;

// Permissions, a read-only disk, a quota and a full disk show only when a file is
// really written. `wrote` hears how much is free then, before the flush, which may take a
// minute on a slow disk. Runs as one call to the disk.
async function write(dir: string, wrote: (free: number | null) => void): Promise<void> {
  const probe = path.join(dir, `.write-test-${randomUUID()}`);
  try {
    const file = await fsp.open(probe, "wx");
    try {
      await file.writeFile(Buffer.alloc(PROBE_BYTES));
      wrote(
        await fsp.statfs(dir).then(
          ({ bavail, bsize }) => bavail * bsize,
          () => null,
        ),
      );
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
  // Null when the disk doesn't say, or not yet.
  free: number | null;
  // It took the file, though it may not have flushed it yet.
  written: boolean;
}

class SlowFolderError extends Error {}

// Null until the file is written.
type Written = Promise<number | null>;

// The one write under way in each recordings folder. Whoever needs one meanwhile shares it: it
// says how the disk does, whichever server's folder it is in.
const writes = new Map<string, { written: Written; done: Promise<void> }>();

function writeIn(root: string, dir: string): { written: Written; done: Promise<void> } {
  const earlier = writes.get(root);
  if (earlier) return earlier;
  const {
    promise: written,
    resolve: wrote,
    reject: failed,
  } = Promise.withResolvers<number | null>();
  const done = ask(dir, () => write(dir, wrote), "test").finally(() => writes.delete(root));
  // Also when it is given up on before it wrote anything.
  done.catch(failed);
  written.catch(() => undefined);
  const writing = { written, done };
  writes.set(root, writing);
  return writing;
}

interface Testing {
  since: number;
  answer: Promise<Test>;
  // While its write isn't flushed yet.
  written: Test | null;
}

// Whoever asks while a folder is being tested gets the same answer, in the order they
// asked: a second test would tell nothing new, and one on a slow disk may be nearly done.
const underWay = new Map<string, Testing>();

// Waits until the test has gone on for so long, or for `patienceMs` more. Never rejects.
async function test(root: string, within: string, patienceMs?: number): Promise<Test> {
  const dir = path.join(root, within);
  let testing = underWay.get(dir);
  if (!testing) {
    testing = { since: performance.now(), written: null } as Testing;
    testing.answer = tryWriting(root, dir, testing).finally(() => underWay.delete(dir));
    underWay.set(dir, testing);
  }
  const { answer } = testing;
  const waitMs = patienceMs ?? testing.since + WRITE_LIMIT_MS - performance.now();
  const answered = new AbortController();
  const tooSlow = sleep(Math.max(0, waitMs), undefined, { signal: answered.signal }).then(
    (): Test =>
      testing.written ?? {
        why: new SlowFolderError(`${dir} takes too long to write a file`),
        free: null,
        written: false,
      },
    // Answered.
    () => answer,
  );
  return Promise.race([answer, tooSlow]).finally(() => answered.abort());
}

// Not after one failed write, which may have been a moment's trouble.
async function tryWriting(root: string, dir: string, testing: Testing): Promise<Test> {
  let why: unknown;
  for (let tries = 0; tries < TRIES; tries++) {
    if (tries) await sleep(PAUSE_MS);
    try {
      // Its own rights, as the write may be in another server's folder.
      await ask(dir, () => makeFolder(dir).then(() => makeFile(dir)), "test");
      const { written, done } = writeIn(root, dir);
      const free = await written;
      const slow = new SlowFolderError(`${dir} takes too long to flush a file`);
      testing.written = { why: slow, free, written: true };
      await done;
      return { why: null, free, written: true };
    } catch (error) {
      testing.written = null;
      why = error;
      if (error instanceof SilentDiskError) break;
    }
  }
  return { why, free: null, written: false };
}

function makeFile(dir: string): Promise<void> {
  const file = path.join(dir, `.write-test-${randomUUID()}`);
  return fsp.writeFile(file, "").finally(() => fsp.rm(file, { force: true }));
}

// Whether a small file can be made in a folder on a disk that works.
export async function takesFiles(dir: string): Promise<boolean> {
  return ask(dir, () => makeFile(dir)).then(
    () => true,
    () => false,
  );
}

const hasRoom = ({ written, free }: Test, enough = MIN_FREE_BYTES) =>
  written && (free === null || free >= enough);
const problem = ({ why, free }: Test) => why ?? `only ${Math.floor(free! / 2 ** 20)} MB left`;
// A disk that took the file and is only slow to flush it does for a recording, which
// waits for no flush.
async function takesIt({ why, written }: Test, root: string): Promise<boolean> {
  if (why === null || !written) return written;
  await lookAtDisks();
  return !isSilent(root);
}
// It may still take one.
const isLate = ({ why }: Test) => why instanceof SilentDiskError || why instanceof SlowFolderError;

// A disk that isn't done in that time may have begun to hang since the last look. That is known
// before anyone goes on, as one synchronous call there, such as for a note, would stop the bot.
async function testInTime(root: string, within: string): Promise<Test> {
  const answer = await test(root, within);
  if (answer.why instanceof SlowFolderError) await lookAtDisks();
  return answer;
}

// The RECORDINGS_DIR that was nearly full, until it has room again.
let nearlyFull: string | null = null;

// The place for a new recording: the first that takes a file in good time and isn't nearly full,
// RECORDINGS_DIR before the fallback. Else the first that has room and is only slow to flush. Else
// RECORDINGS_DIR as long as it takes anything, else null. `within` is the folder there that has
// to be writable. Whoever asks for the same one meanwhile gets the same answer, so that of two
// /starts in a server the first goes first: two timers that end together do so in any order.
// Never rejects.
export function findRecordingsDir(within = ""): Promise<string | null> {
  let choice = choices.get(within);
  if (!choice) {
    choice = choose(within).finally(() => choices.delete(within));
    choices.set(within, choice);
  }
  return choice;
}

const choices = new Map<string, Promise<string | null>>();

async function choose(within: string): Promise<string | null> {
  await checkFallback();
  const [usual, fallback] = recordingsDirs();
  const first = await testInTime(usual!, within);
  const enough = nearlyFull === usual ? FREE_AGAIN_BYTES : MIN_FREE_BYTES;
  const roomy = hasRoom(first, enough);
  if (first.written) nearlyFull = roomy ? null : usual!;
  if (roomy && first.why === null) return usual!;
  console.error(`[recordings] can't use ${path.join(usual!, within)} at once:`, problem(first));
  let second: Test | null = null;
  if (fallback) {
    second = await testInTime(fallback, within);
    if (second.why === null && hasRoom(second)) return fallback;
    console.error(
      `[recordings] nor the fallback folder ${path.join(fallback, within)}:`,
      problem(second),
    );
  }
  if (roomy && (await takesIt(first, usual!))) return usual!;
  if (second && hasRoom(second) && (await takesIt(second, fallback!))) return fallback!;
  if (await takesIt(first, usual!)) return usual!;
  const late = [isLate(first) && usual!, second && isLate(second) && fallback!];
  return waitForOne(
    late.filter((root) => typeof root === "string"),
    within,
  );
}

const LOOK_AGAIN_MS = 500;

// Neither works, but these only haven't answered in time. The first that takes a file
// after all, and has room. RECORDINGS_DIR needs none.
async function waitForOne(roots: string[], within: string): Promise<string | null> {
  const until = performance.now() + PATIENCE_MS;
  const tries = roots.map(async (root) => {
    while (performance.now() < until) {
      const answer = await test(root, within, LOOK_AGAIN_MS);
      if (await takesIt(answer, root)) {
        if (root === recordingsDirs()[0] || hasRoom(answer)) return root;
        throw new Error("no room");
      }
      if (!isLate(answer)) throw answer.why;
      if (isSilent(root)) await sleep(LOOK_AGAIN_MS);
    }
    throw new SlowFolderError();
  });
  return Promise.any(tries).catch(() => null);
}

// For a new session of this server. Throws NoRecordingsDirError when there is none.
export async function pickRecordingsDir(guildId: string): Promise<string> {
  const dir = await findRecordingsDir(guildId);
  if (!dir) throw new NoRecordingsDirError(`no folder can take a recording for ${guildId}`);
  noteRecordingsDirs(dir);
  if (dir !== recordingsDirs()[0]) {
    console.error(
      `[recordings] recording in the fallback folder ${dir}. Keep this container until its audio is uploaded`,
    );
  }
  return dir;
}

// What was warned about already.
const warnings = new Set<string>();

function warnOnce(what: string): void {
  if (!warnings.has(what)) console.error(`[recordings] ${what}`);
  warnings.add(what);
}

// Audio in it is only hers to read. Runs within a call to the disk. Never keeps her
// from using it.
async function checkRights(dir: string): Promise<void> {
  // A folder that somebody set may be there for others too, such as /tmp itself.
  if (!process.env.RECORDINGS_FALLBACK_DIR) await keepToHerself(dir).catch(() => undefined);
  if (((await fsp.stat(dir)).mode & 0o066) !== 0) {
    warnOnce(
      `other users of this computer may be able to read or change what is in the fallback folder ${dir}. Set RECORDINGS_FALLBACK_DIR to a folder of its own that only Libby's user can open`,
    );
  }
  for (let at = await fsp.realpath(dir); at !== path.dirname(at); ) {
    at = path.dirname(at);
    const above = await fsp.stat(at);
    if (above.uid === 0 || above.uid === process.getuid?.()) continue;
    warnOnce(
      `the fallback folder ${dir} is inside ${at}, which belongs to another user of this computer. They could replace it`,
    );
    return;
  }
}

// The default folder, when she made it but it is open to others. Never through a link, also one
// that is put there meanwhile.
async function keepToHerself(dir: string): Promise<void> {
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fsp.constants;
  const folder = await fsp.open(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const { uid, mode } = await folder.stat();
    if (uid === process.getuid?.() && (mode & 0o077) !== 0) await folder.chmod(0o700);
  } finally {
    await folder.close();
  }
}

// The default is in a directory where everyone on the computer may make folders. One
// that somebody else made there isn't used: they could read or delete audio, or plant a note.
// Neither is a link of theirs. Where only its owner may make one, an admin did, as with a
// volume. Never rejects.
let lastRefused: string | null = null;
let checking: Promise<void> | null = null;
// One look for all who ask meanwhile: of two /starts at once, the first has to go first.
const checkFallback = (): Promise<void> =>
  (checking ??= lookAtFallback().finally(() => (checking = null)));

async function lookAtFallback(): Promise<void> {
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
      await checkRights(dir);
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
      `[recordings] not using the fallback folder ${dir}: another user of this computer made ${stranger}. Audio may be in it that isn't uploaded yet, so don't delete it. If it is Libby's, such as after copying it, give it to the user she runs as (chown -R ${process.getuid?.()} ${stranger}). If not, set RECORDINGS_FALLBACK_DIR to another folder`,
    );
  }
  lastRefused = stranger && dir;
}

// Notes and audio in a folder that is no longer one of the two are never found, and without
// the note of a stop she records again. Each says which two were in use (DIRS_FILE).
//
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
