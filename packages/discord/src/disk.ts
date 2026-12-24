import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { configuredDirs, fallbackDir } from "./recordings-dir.ts";

// Everything the bot does with files in its recordings folders goes through here.
// A disk that hangs, such as a network mount whose server is gone, never answers: a
// synchronous call on it stops the whole bot, in every server, and each other one
// holds one of the few threads that every file and host name lookup needs. So in each
// folder one asynchronous call runs at a time. Once one has had no answer for a while,
// nothing else touches that folder until it has, and whoever wants to gets an
// error, as from a disk that fails to say.
//
// What this can't prevent: a synchronous call that comes before anyone noticed. She
// looks every LOOK_INTERVAL_MS (watchDisks).

export const ANSWER_LIMIT_MS = 5_000;
// For a call that nothing but a hanging disk holds up, unlike a flush.
const LOOK_LIMIT_MS = 2_000;
const LOOK_INTERVAL_MS = 10_000;

export class SilentDiskError extends Error {
  readonly code = "ETIMEDOUT";

  constructor(root: string) {
    super(`the disk of ${root} doesn't answer`);
  }
}

interface Turn {
  start: () => Promise<void>;
  giveUp: () => void;
  patient: boolean;
  limitMs: number;
}

interface Disk {
  running: Turn | null;
  waiting: Turn[];
  silent: boolean;
}

const disks = new Map<string, Disk>();

function diskOf(root: string): Disk {
  const known = disks.get(root);
  if (known) return known;
  const disk: Disk = { running: null, waiting: [], silent: false };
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

export const isSilent = (root: string): boolean => disks.get(root)?.silent ?? false;

// Runs `work`, which touches only that file's folder, once the calls before it are
// done. Rejects with SilentDiskError when the disk doesn't answer within `limitMs`, or
// after `patienceMs` when that is given, which waits also for a disk known not to answer.
// `work` must not call anything else of this module, which would wait for it.
export function ask<T>(
  file: string,
  work: () => Promise<T>,
  { patienceMs = 0, limitMs = ANSWER_LIMIT_MS }: { patienceMs?: number; limitMs?: number } = {},
): Promise<T> {
  const root = rootOf(file);
  if (!root) return work();
  const disk = diskOf(root);
  if (disk.silent && !patienceMs) return Promise.reject(new SilentDiskError(root));
  return new Promise<T>((resolve, reject) => {
    const turn: Turn = {
      start: () => work().then(resolve, reject),
      giveUp: () => {
        disk.waiting = disk.waiting.filter((one) => one !== turn);
        reject(new SilentDiskError(root));
      },
      patient: patienceMs > 0,
      limitMs,
    };
    disk.waiting.push(turn);
    if (patienceMs) void sleep(patienceMs, undefined, { ref: false }).then(turn.giveUp);
    void takeTurns(disk);
  });
}

async function takeTurns(disk: Disk): Promise<void> {
  if (disk.running) return;
  for (let turn = disk.waiting.shift(); turn; turn = disk.waiting.shift()) {
    disk.running = turn;
    const answered = new AbortController();
    void watch(disk, turn.limitMs, answered.signal);
    await turn.start();
    answered.abort();
    disk.running = null;
    disk.silent = false;
  }
}

async function watch(disk: Disk, limitMs: number, answered: AbortSignal): Promise<void> {
  try {
    await sleep(limitMs, undefined, { signal: answered });
  } catch {
    return;
  }
  disk.silent = true;
  for (const turn of [disk.running!, ...disk.waiting]) if (!turn.patient) turn.giveUp();
}

// Looks whether each folder answers. Resolves once it is known.
export async function lookAtDisks(
  look: (root: string) => Promise<unknown> = (root) => fsp.statfs(root),
): Promise<void> {
  await Promise.all(
    configuredDirs().map(async (root) => {
      // It is known already, until the call under way returns.
      if (isSilent(root)) return;
      await ask(root, () => look(root), { limitMs: LOOK_LIMIT_MS }).catch((error: unknown) => {
        if (error instanceof SilentDiskError) {
          console.error(`[recordings] ${error.message}, leaving it alone until it does`);
        }
      });
    }),
  );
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
    const root = rootOf(file);
    if (root && isSilent(root)) throw new SilentDiskError(root);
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
  const root = rootOf(file);
  return !(root && isSilent(root)) && fs.existsSync(file);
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
export const statfs = async(fsp.statfs);
export const mkdir = (dir: string, options: { recursive?: boolean } = {}) =>
  ask(dir, () => fsp.mkdir(dir, { ...modeIn(dir), ...options }));

// Waits until the disk has what was written there.
export const flushToDisk = (file: string): Promise<void> =>
  ask(file, async () => {
    const handle = await fsp.open(file, "r");
    await handle.sync().finally(() => handle.close());
  });

// The rights of a folder that is made while such a call of its own is under way (ask).
export const makeFolder = (dir: string) => fsp.mkdir(dir, { recursive: true, ...modeIn(dir) });
