import { existsSync as exists, mkdtempSync, rmSync as remove, statSync as stat } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  ANSWER_LIMIT_MS,
  ask,
  existsSync,
  isSilent,
  lookAtDisks,
  mkdir,
  mkdirSync,
  readdir,
  SilentDiskError,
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
  vi.unstubAllEnvs();
  remove(base, { recursive: true, force: true });
});

it("leaves a folder alone while its disk doesn't answer, and only that one", async () => {
  mkdirSync(usual);
  const disk = Promise.withResolvers<string>();
  const began = performance.now();
  await lookAtDisks((root) => (root === usual ? disk.promise : Promise.resolve()));
  expect(performance.now() - began).toBeLessThan(ANSWER_LIMIT_MS);
  expect([isSilent(usual), isSilent(fallback)]).toEqual([true, false]);

  const file = path.join(usual, "note.json");
  expect(() => writeFileSync(file, "")).toThrow(SilentDiskError);
  expect(existsSync(usual)).toBe(false);
  await expect(readdir(usual)).rejects.toThrow(SilentDiskError);
  const patient = ask(file, async () => "answer", { patienceMs: 10_000 });
  await expect(ask(file, async () => "", { patienceMs: 50 })).rejects.toThrow(SilentDiskError);
  mkdirSync(fallback);
  writeFileSync(path.join(fallback, "note.json"), "");
  writeFileSync(path.join(base, "elsewhere"), "");

  disk.resolve("back");
  expect(await patient).toBe("answer");
  writeFileSync(file, "");
  expect(await readdir(usual)).toEqual(["note.json"]);
});

it("runs one call at a time in each folder, and gives up on all that wait", async () => {
  const disk = Promise.withResolvers<void>();
  const calls: string[] = [];
  const call = (name: string, wait?: Promise<void>) =>
    ask(path.join(usual, name), async () => {
      calls.push(name);
      await wait;
    });
  await Promise.all([call("a"), call("b")]);
  const results = Promise.allSettled([call("c", disk.promise), call("d"), call("e")]);
  await ask(fallback, async () => calls.push("other"));
  expect((await results).map(({ status }) => status)).toEqual(["rejected", "rejected", "rejected"]);
  expect(calls).toEqual(["a", "b", "c", "other"]);
  disk.resolve();
  await vi.waitFor(() => expect(isSilent(usual)).toBe(false));
  await call("f");
  // Nobody waited for the others any more.
  expect(calls).toEqual(["a", "b", "c", "other", "f"]);
}, 10_000);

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
