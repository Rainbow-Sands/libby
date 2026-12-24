import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { configuredDirs, fallbackDir } from "./recordings-dir.ts";

// Everything the bot does with files in its recordings folders goes through here.
// A disk that hangs, such as a network mount whose server is gone, never answers: a
// synchronous call on it stops the whole bot, in every server, and each other one
// holds one of the few threads that every file and host name lookup needs. So she looks at
// each folder every LOOK_INTERVAL_MS (watchDisks). While a look has no answer, nothing else
// touches that folder, and whoever wants to gets an error, as from a disk that fails to
// say.
//
// Only a look decides that, as it writes nothing. A slow disk can take a minute to flush a file while
// everything else on it works, and refusing that would lose clips.
//
// What this can't prevent: a synchronous call that comes before anyone noticed.

const LOOK_LIMIT_MS = 2_000;
const LOOK_INTERVAL_MS = 10_000;

export class SilentDiskError extends Error {
  readonly code = "ETIMEDOUT";

  constructor(root: string) {
    super(`the disk of ${root} doesn't answer`);
  }
}

// How many calls of each kind run at once in a folder, so that a disk that begins to hang can't
// take all threads (UV_THREADPOOL_SIZE in the Dockerfile) before anyone looks. What writes a
// file out to the disk has its own places, and never holds up the rest.
const PLACES = { call: 4, flush: 1, test: 2 };
type Kind = keyof typeof PLACES;

interface Turn {
  start: () => Promise<void>;
  giveUp: () => void;
}

interface Disk {
  running: Record<Kind, Set<Turn>>;
  waiting: Record<Kind, Turn[]>;
  // The look under way: settles once it is known whether the disk answers.
  look: Promise<void> | null;
  silent: boolean;
  // Called once it answers again.
  onAnswer: (() => void)[];
}

const disks = new Map<string, Disk>();

function diskOf(root: string): Disk {
  const known = disks.get(root);
  if (known) return known;
  const disk: Disk = {
    running: { call: new Set(), flush: new Set(), test: new Set() },
    waiting: { call: [], flush: [], test: [] },
    look: null,
    silent: false,
    onAnswer: [],
  };
  disks.set(root, disk);
  return disk;
}

// The recordings folder that a file is in. Null for any other file, which is left alone.
function rootOf(file: unknown): string | null {
  if (typeof file !== "string") return null;
  const resolved = path.resolve(file);
  const roots = configuredDirs().filter(
    (dir) => resolved === dir || resolved.startsWith(dir + path.sep),
  );
  // One may be inside the other.
  return roots.toSorted((a, b) => b.length - a.length)[0] ?? null;
}

// Whether the disk that a file is on is known not to answer.
export function isSilent(file: string): boolean {
  const root = rootOf(file);
  return root !== null && diskOf(root).silent;
}

// Resolves once it does.
export function untilAnswering(file: string): Promise<void> {
  const root = rootOf(file);
  if (!root || !diskOf(root).silent) return Promise.resolve();
  return new Promise((resolve) => diskOf(root).onAnswer.push(resolve));
}

// Runs `work`, which touches only that file's folder, once there is a place for it.
// Rejects with SilentDiskError while the disk doesn't answer, also when it stops to
// meanwhile. `work` must not call anything else of this module, which could wait for it.
export function ask<T>(file: string, work: () => Promise<T>, kind: Kind = "call"): Promise<T> {
  const root = rootOf(file);
  if (!root) return work();
  const disk = diskOf(root);
  if (disk.silent) return Promise.reject(new SilentDiskError(root));
  return new Promise<T>((resolve, reject) => {
    disk.waiting[kind].push({
      start: async () => {
        try {
          resolve(await work());
        } catch (error) {
          reject(error);
        }
      },
      giveUp: () => reject(new SilentDiskError(root)),
    });
    startNext(disk, kind);
  });
}

function startNext(disk: Disk, kind: Kind): void {
  const running = disk.running[kind];
  while (running.size < PLACES[kind]) {
    const turn = disk.waiting[kind].shift();
    if (!turn) return;
    running.add(turn);
    void turn.start().then(() => {
      running.delete(turn);
      startNext(disk, kind);
    });
  }
}

async function lookAt(root: string, look: (root: string) => Promise<unknown>): Promise<void> {
  const disk = diskOf(root);
  let answered = false;
  const answer = look(root)
    .catch(() => undefined)
    .then(() => {
      answered = true;
      disk.look = null;
      disk.silent = false;
      for (const tell of disk.onAnswer.splice(0)) tell();
    });
  await Promise.race([answer, sleep(LOOK_LIMIT_MS, undefined, { ref: false })]);
  // When something else held up the bot, the time is over before she hears the answer.
  if (!answered) await setImmediate();
  if (answered) return;
  disk.silent = true;
  console.error(
    `[recordings] ${new SilentDiskError(root).message}, leaving it alone until it does`,
  );
  for (const kind of Object.keys(PLACES) as Kind[]) {
    for (const turn of [...disk.running[kind], ...disk.waiting[kind].splice(0)]) turn.giveUp();
  }
}

// Looks whether each folder answers. Resolves once it is known.
export async function lookAtDisks(
  look: (root: string) => Promise<unknown> = (root) => fsp.statfs(root),
): Promise<void> {
  // One look at a time in each, also while it has no answer.
  await Promise.all(configuredDirs().map((root) => (diskOf(root).look ??= lookAt(root, look))));
}

// From startup on, so that a disk that begins to hang is noticed before the bot has to
// wait for it, if possible. Resolves after the first look.
export async function watchDisks(
  signal?: AbortSignal,
  look?: (root: string) => Promise<unknown>,
): Promise<void> {
  const timer = setInterval(() => void lookAtDisks(look), LOOK_INTERVAL_MS);
  timer.unref();
  signal?.addEventListener("abort", () => clearInterval(timer), { once: true });
  await lookAtDisks(look);
}

// Nobody else on the computer may read what is in the fallback folder, which by default
// is in a directory that everyone shares.
const modeIn = (dir: string) =>
  rootOf(dir) === path.resolve(fallbackDir()) ? { mode: 0o700 } : {};

function sync<F>(call: F): F {
  const guarded = (file: string, ...rest: unknown[]) => {
    if (isSilent(file)) throw new SilentDiskError(rootOf(file)!);
    return (call as (...args: unknown[]) => unknown)(file, ...rest);
  };
  return guarded as unknown as F;
}

function async<F>(call: F): F {
  const guarded = (file: string, ...rest: unknown[]) =>
    ask(file, () => (call as (...args: unknown[]) => Promise<unknown>)(file, ...rest));
  return guarded as unknown as F;
}

// Like the original, false when the disk fails to say.
export function existsSync(file: string): boolean {
  return !isSilent(file) && fs.existsSync(file);
}

export const openSync = sync(fs.openSync);
export const readdirSync = sync(fs.readdirSync);
export const readFileSync = sync(fs.readFileSync);
export const renameSync = sync(fs.renameSync);
export const rmdirSync = sync(fs.rmdirSync);
export const rmSync = sync(fs.rmSync);
export const statSync = sync(fs.statSync);
export const writeFileSync = sync(fs.writeFileSync);
const makeSync = sync(fs.mkdirSync);
export const mkdirSync = (dir: string, options: { recursive?: boolean } = {}) =>
  makeSync(dir, { ...modeIn(dir), ...options });

export const access = async(fsp.access);
export const readdir = async(fsp.readdir);
export const readFile = async(fsp.readFile);
export const rename = async(fsp.rename);
export const rm = async(fsp.rm);
export const rmdir = async(fsp.rmdir);
export const mkdir = (dir: string, options: { recursive?: boolean } = {}) =>
  ask(dir, () => fsp.mkdir(dir, { ...modeIn(dir), ...options }));

// Waits until the disk has what was written there.
export const flushToDisk = (file: string): Promise<void> =>
  ask(
    file,
    async () => {
      const handle = await fsp.open(file, "r");
      await handle.sync().finally(() => handle.close());
    },
    "flush",
  );

// Like writeFile, but the disk has it afterwards.
export const writeFlushed = (file: string, text: string): Promise<void> =>
  ask(
    file,
    async () => {
      const handle = await fsp.open(file, "w");
      try {
        await handle.writeFile(text);
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
    "flush",
  );

// The rights of a folder that is made while such a call of its own is under way (ask).
export const makeFolder = (dir: string) => fsp.mkdir(dir, { recursive: true, ...modeIn(dir) });
