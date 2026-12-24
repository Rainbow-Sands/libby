import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync as exists,
  mkdtempSync,
  openSync,
  rmSync as remove,
  statSync as stat,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  ask,
  existsSync,
  flushToDisk,
  isSilent,
  lookAtDisks,
  mkdir,
  mkdirSync,
  readdir,
  SilentDiskError,
  untilAnswering,
  watchDisks,
  writeFileSync,
} from "./disk.ts";

let base: string;
let usual: string;
let fallback: string;

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  base = mkdtempSync(path.join(tmpdir(), "disk-"));
  [usual, fallback] = ["usual", "fallback"].map((name) => path.join(base, name)) as [
    string,
    string,
  ];
  vi.stubEnv("RECORDINGS_DIR", usual);
  vi.stubEnv("RECORDINGS_FALLBACK_DIR", fallback);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  remove(base, { recursive: true, force: true });
});

it("leaves a folder alone while its disk doesn't answer, and only that one", async () => {
  mkdirSync(usual);
  const file = path.join(usual, "note.json");
  const disk = Promise.withResolvers<string>();
  const hung = ask(file, () => disk.promise);
  // The first four hold the places there are.
  const others = Array.from({ length: 5 }, () => ask(file, () => disk.promise));
  const flush = ask(file, () => disk.promise, "flush");
  const elsewhere = ask(fallback, () => disk.promise);
  const results = Promise.allSettled([hung, ...others, flush]);
  const look = vi.fn((root: string) => (root === usual ? disk.promise : Promise.resolve()));
  await lookAtDisks(look);
  expect(new Set((await results).map(({ status }) => status))).toEqual(new Set(["rejected"]));
  expect([isSilent(usual), isSilent(file), isSilent(fallback)]).toEqual([true, true, false]);

  expect(() => writeFileSync(file, "")).toThrow(SilentDiskError);
  expect(existsSync(usual)).toBe(false);
  await expect(readdir(usual)).rejects.toThrow(SilentDiskError);
  // She doesn't look again until it answers: that would hold another thread.
  look.mockClear();
  await lookAtDisks(look);
  expect(look).toHaveBeenCalledExactlyOnceWith(fallback);
  mkdirSync(fallback);
  writeFileSync(path.join(fallback, "note.json"), "");
  writeFileSync(path.join(base, "elsewhere"), "");

  const answering = untilAnswering(file);
  disk.resolve("back");
  await answering;
  expect(await elsewhere).toBe("back");
  await untilAnswering(file);
  writeFileSync(file, "");
  expect(await readdir(usual)).toEqual(["note.json"]);
});

it("isn't fooled when something else holds up the bot during a look", async () => {
  const looking = lookAtDisks();
  const until = performance.now() + 2_500;
  while (performance.now() < until);
  await looking;
  expect([isSilent(usual), isSilent(fallback)]).toEqual([false, false]);
});

it("looks every 10 seconds, until the bot stops", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const stop = new AbortController();
  const look = vi.fn(async () => {});
  await watchDisks(stop.signal, look);
  expect(look).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(look).toHaveBeenCalledTimes(4);
  stop.abort();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(look).toHaveBeenCalledTimes(4);
});

it("lets nothing wait for a slow flush but the next flush, nor for more than a few calls", async () => {
  const slow = Promise.withResolvers<void>();
  const begun: string[] = [];
  const call = (name: string, kind?: "flush" | "test") =>
    ask(
      path.join(usual, name),
      async () => {
        begun.push(name);
        await slow.promise;
      },
      kind,
    );
  const all = [call("flush 1", "flush"), call("flush 2", "flush"), call("test", "test")];
  all.push(...["a", "b", "c", "d", "e"].map((name) => call(name)));
  await lookAtDisks();
  expect(isSilent(usual)).toBe(false);
  expect(begun).toEqual(["flush 1", "test", "a", "b", "c", "d"]);
  slow.resolve();
  await Promise.all(all);
  expect(begun.slice(6).toSorted()).toEqual(["e", "flush 2"]);
});

it.each([
  ["the fallback inside RECORDINGS_DIR", "usual", "usual/fallback"],
  ["RECORDINGS_DIR inside the fallback", "fallback/usual", "fallback"],
])("counts a file for the inner of two folders, with %s", async (_which, ...dirs) => {
  [usual, fallback] = dirs.map((dir) => path.join(base, dir)) as [string, string];
  vi.stubEnv("RECORDINGS_DIR", usual);
  vi.stubEnv("RECORDINGS_FALLBACK_DIR", fallback);
  const inner = usual.length > fallback.length ? usual : fallback;
  const outer = inner === usual ? fallback : usual;
  const disk = Promise.withResolvers<void>();
  await lookAtDisks((root) => (root === inner ? disk.promise : Promise.resolve()));
  expect(isSilent(path.join(inner, "guild-1"))).toBe(true);
  expect(isSilent(path.join(outer, "guild-1"))).toBe(false);
  expect(isSilent(`${inner}-2`)).toBe(false);
  disk.resolve();
  await untilAnswering(inner);
});

it("reads on while more files are being flushed than there are other places", async () => {
  mkdirSync(usual);
  // Opening one waits for somebody to write to it.
  const pipes = Array.from({ length: 5 }, (_, i) => path.join(usual, `pipe-${i}`));
  execFileSync("mkfifo", pipes);
  const flushes = Promise.allSettled(pipes.map((pipe) => flushToDisk(pipe)));
  const listed = await Promise.race([readdir(usual), sleep(1_000, "held up")]);
  const writers = pipes.map((pipe) => openSync(pipe, constants.O_RDWR));
  await flushes;
  writers.forEach(closeSync);
  expect(listed).toHaveLength(5);
});

it("goes on after a call that fails", async () => {
  await expect(readdir(path.join(usual, "none"))).rejects.toThrow("ENOENT");
  mkdirSync(usual);
  expect(await readdir(usual)).toEqual([]);
});

it("makes folders in the fallback for Libby alone", async () => {
  mkdirSync(path.join(fallback, "guild-1", "s1"), { recursive: true });
  await mkdir(path.join(fallback, "guild-2"), { recursive: true });
  for (const dir of ["", "guild-1", "guild-1/s1", "guild-2"]) {
    expect(stat(path.join(fallback, dir)).mode & 0o777).toBe(0o700);
  }
  expect(exists(usual)).toBe(false);
});
