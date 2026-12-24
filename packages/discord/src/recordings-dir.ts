import { randomUUID } from "node:crypto";
import { mkdir, open, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// Where clips are written until they are uploaded. A clip's local file is the
// only copy of its audio until then, so in a container this should be a
// volume that survives the container being recreated (see docker-compose.yml).
// Read here rather than in env.ts: it is optional, and env.ts asserts the
// required variables at import time, which tests of /start can't provide.
export function recordingsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.RECORDINGS_DIR || path.join(tmpdir(), "rainbot");
}

// Where a session is recorded when that one can't take a file. By default a new
// container starts without it, so it is only for when Libby couldn't record at all.
export function fallbackDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.RECORDINGS_FALLBACK_DIR || path.join(tmpdir(), "rainbot-fallback");
}

// Everywhere that sessions, clips and notes may be. Whatever looks for them has
// to look in each.
export function recordingsDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set([recordingsDir(env), fallbackDir(env)].map((dir) => path.resolve(dir)))];
}

// The directory that a session would have in the other place, where its notes go
// when its own disk refuses them. Null for one that is in neither.
export function otherSessionDir(sessionDir: string): string | null {
  const guildDir = path.dirname(path.resolve(sessionDir));
  const root = path.dirname(guildDir);
  const dirs = recordingsDirs();
  const other = dirs.includes(root) && dirs.find((dir) => dir !== root);
  return other ? path.join(other, path.basename(guildDir), path.basename(sessionDir)) : null;
}

// Where a session's notes may be: in its own directory, or in the other place.
export function noteDirs(sessionDir: string): string[] {
  const other = otherSessionDir(sessionDir);
  return other ? [sessionDir, other] : [sessionDir];
}

export class NoRecordingsDirError extends Error {}

// Enough to notice a full disk, and written in no time.
const PROBE_BYTES = 1024 * 1024;
// Clips are deleted once they are uploaded, so this is hours of speech.
export const MIN_FALLBACK_BYTES = 100 * 1024 * 1024;
const TRIES = 3;
const PAUSE_MS = 300;
export const PROBE_LIMIT_MS = 5_000;

// What becomes of the writes that a disk hasn't answered yet. Whoever asks meanwhile
// gets the same answer: a second write would tell nothing new, and they share a few
// threads with everything else that reads a file.
const underWay = new Map<string, Promise<unknown>>();

// Permissions, a read-only disk, a quota and a full disk show only when a file is
// really written.
async function write(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const probe = path.join(dir, `.write-test-${randomUUID()}`);
  try {
    const file = await open(probe, "wx");
    try {
      await file.writeFile(Buffer.alloc(PROBE_BYTES));
      await file.sync();
    } finally {
      await file.close();
    }
  } finally {
    await rm(probe, { force: true });
  }
}

// Why the directory can't take a file, null when it can. Never rejects.
function tryWriting(dir: string): Promise<unknown> {
  const earlier = underWay.get(dir);
  if (earlier) return earlier;
  const writing = write(dir).then(
    () => null,
    (error: unknown) => error,
  );
  const answer = withinLimit(writing);
  underWay.set(dir, answer);
  void writing.then(() => underWay.delete(dir));
  return answer;
}

async function withinLimit(writing: Promise<unknown>): Promise<unknown> {
  const limit = new AbortController();
  try {
    return await Promise.race([
      writing,
      sleep(PROBE_LIMIT_MS, new Error("the disk doesn't answer"), { signal: limit.signal }),
    ]);
  } finally {
    limit.abort();
  }
}

// Not after one failed write, which may have been a moment's trouble. Null when
// one worked.
async function whyUnwritable(dir: string): Promise<unknown> {
  let why: unknown;
  for (let tries = 0; tries < TRIES; tries++) {
    if (tries) await sleep(PAUSE_MS);
    why = await tryWriting(dir);
    if (why === null || underWay.has(dir)) return why;
  }
  return why;
}

// Null when the disk doesn't say.
export async function freeBytes(dir: string): Promise<number | null> {
  return statfs(dir).then(
    ({ bavail, bsize }) => bavail * bsize,
    () => null,
  );
}

// The place that can take files now: RECORDINGS_DIR for as long as it can, else
// the fallback, else null. `within` is the folder there that has to be writable.
// Never rejects.
export async function findRecordingsDir(within = ""): Promise<string | null> {
  const [usual, fallback] = recordingsDirs();
  const why = await whyUnwritable(path.join(usual!, within));
  if (why === null) return usual!;
  console.error(`[recordings] can't write to ${path.join(usual!, within)}:`, why);
  if (!fallback) return null;
  const whyNot = await whyUnwritable(path.join(fallback, within));
  const free = whyNot === null ? await freeBytes(fallback) : null;
  if (whyNot === null && (free === null || free >= MIN_FALLBACK_BYTES)) return fallback;
  console.error(
    `[recordings] nor to the fallback folder ${path.join(fallback, within)}:`,
    whyNot ?? `only ${Math.floor(free! / 2 ** 20)} MB left`,
  );
  return null;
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
