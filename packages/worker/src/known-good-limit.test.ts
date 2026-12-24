import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// How long each run of ffmpeg may take, seen in what it is started with, since a
// test can't wait for a minute.

const limits = vi.hoisted(() => ({ upload: [] as number[], goodSounds: [] as number[] }));
vi.mock("node:child_process", async (importOriginal) => {
  const run = (_command: string, args: string[], { timeout }: { timeout: number }) => {
    const good = args.some((arg) => arg.includes("/known-good/"));
    (good ? limits.goodSounds : limits.upload).push(timeout);
    if (good) writeFileSync(args.at(-1)!, new Uint8Array(9600));
    const over = good
      ? Promise.resolve({ stdout: "", stderr: "" })
      : Promise.reject(Object.assign(new Error("crashed"), { code: null, signal: "SIGSEGV" }));
    return Object.assign(over, { child: { kill: () => true } });
  };
  const execFile = Object.assign(() => undefined, { [promisify.custom]: run });
  return { ...(await importOriginal<typeof import("node:child_process")>()), execFile };
});
const { toWav } = await import("./clip-audio.ts");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "to-wav-"));
  writeFileSync(path.join(dir, "original.flac"), "flac");
  limits.upload = [];
  limits.goodSounds = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it.each([
  [undefined, 30 * 60_000, 60_000],
  [5_000, 5_000, 5_000],
])("gives a good file a minute, or less when the upload has less", async (limitMs, own, good) => {
  const converted = toWav(path.join(dir, "original.flac"), path.join(dir, "audio.wav"), {
    limitMs,
  });
  await expect(converted).rejects.toMatchObject({ suspect: "crashed" });
  expect(limits.upload).toEqual([own, own]);
  expect(limits.goodSounds).toHaveLength(8);
  expect(new Set(limits.goodSounds)).toEqual(new Set([good]));
});
