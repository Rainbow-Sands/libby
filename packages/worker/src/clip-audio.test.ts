import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isMediaFailure, provesDamaged, truncateClip } from "./clip-audio.ts";

// What execFile rejects with when ffmpeg fails, and whether that means the
// file itself can't be read (a gap) or only this attempt failed (a retry).

function exited(code: number | string, stderr: string, extra: object = {}) {
  return Object.assign(new Error("Command failed: ffmpeg"), {
    code,
    signal: null,
    killed: false,
    stderr,
    ...extra,
  });
}

describe("isMediaFailure", () => {
  it("is a media failure when ffmpeg ran to the end and refused the file", () => {
    expect(
      isMediaFailure(exited(1, "original.flac: Invalid data found when processing input")),
    ).toBe(true);
    expect(isMediaFailure(exited(183, "Unknown format"))).toBe(true);
  });

  it("is not when ffmpeg was killed by a signal", () => {
    expect(isMediaFailure(exited(1, "", { code: null, signal: "SIGKILL", killed: true }))).toBe(
      false,
    );
    expect(
      isMediaFailure(exited(255, "Exiting normally, received signal 15.", { signal: "SIGTERM" })),
    ).toBe(false);
  });

  it.each([
    "Exiting normally, received signal 15.",
    "Exiting normally, received signal 2.",
    "Received > 3 system signals, hard exiting.",
  ])("is not when ffmpeg caught a signal and exited 255 by itself: %s", (stderr) => {
    // A deploy stopping the worker: no `signal` on the error, only this line.
    expect(isMediaFailure(exited(255, `original.flac: some output\n${stderr}`))).toBe(false);
  });

  it.each([
    "audio.wav: No space left on device",
    "Error writing trailer of audio.wav: Disk quota exceeded",
    "original.flac: Input/output error",
    "Cannot allocate memory",
    "audio.wav: Read-only file system",
    "clip.cut: Permission denied",
  ])("is not for a system error: %s", (stderr) => {
    expect(isMediaFailure(exited(1, stderr))).toBe(false);
  });

  it("is not when ffmpeg never started or its output overflowed", () => {
    expect(isMediaFailure(exited("ENOENT", ""))).toBe(false);
    expect(isMediaFailure(exited("ERR_CHILD_PROCESS_STDIO_MAXBUFFER", "", { killed: true }))).toBe(
      false,
    );
    expect(isMediaFailure(new Error("spawn failed"))).toBe(false);
    expect(isMediaFailure(null)).toBe(false);
  });
});

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

function seconds(file: string): number {
  const args = ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file];
  return Number(execFileSync("ffprobe", args));
}

// An ffmpeg that ends as given instead of doing its work. "$out" is the file
// it was asked to write, "$in" the clip.
async function withFfmpeg(script: string, act: () => Promise<void>): Promise<void> {
  const bin = mkdtempSync(path.join(tmpdir(), "fake-ffmpeg-"));
  const fake = path.join(bin, "ffmpeg");
  const args = 'for a; do [ "$last" = -i ] && in=$a; last=$a; done; out=$last';
  writeFileSync(fake, `#!/bin/sh\n${args}\n${script}\n`);
  chmodSync(fake, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  try {
    await act();
  } finally {
    process.env.PATH = before;
    rmSync(bin, { recursive: true, force: true });
  }
}

// CI installs ffmpeg, so there a missing one fails this test.
describe.skipIf(!hasFfmpeg && !process.env.CI)("truncateClip", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "truncate-clip-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // A low tone, then a high one for what was said after a stop at 2.25s: a clip
  // may run 0.22s behind the clock, so that can start at 2.03s.
  function record(): string {
    const file = path.join(dir, "clip.ogg");
    const tones = "sine=f=300:d=2.03[a];sine=f=3000:d=8[b];[a][b]concat=v=0:a=1,aresample=48000";
    const encode = ["-v", "error", "-filter_complex", tones, "-c:a", "libopus", "-b:a", "64k"];
    execFileSync("ffmpeg", encode.concat(file));
    return file;
  }
  it("keeps only what was said before the cut", async () => {
    const file = record();
    expect(await truncateClip(file, 2.25)).toBe(true);
    expect(seconds(file)).toBeGreaterThan(1.8);
    expect(seconds(file)).toBeLessThanOrEqual(1.93);
    // Nothing of the high tone is left: the low one alone reads -58 dB here.
    const levels = execFileSync(
      "sh",
      [
        "-c",
        `ffmpeg -hide_banner -i "$1" -af highpass=f=2500,volumedetect -f null - 2>&1`,
        "sh",
        file,
      ],
      { encoding: "utf8" },
    );
    expect(Number(/mean_volume: (-?[\d.]+) dB/.exec(levels)?.[1])).toBeLessThan(-50);
    expect(readdirSync(dir)).toEqual(["clip.ogg"]);
  });

  it("leaves a shorter clip its audio, also one a crash cut off", async () => {
    const file = record();
    truncateSync(file, Math.floor(statSync(file).size * 0.7));
    const before = seconds(file);
    expect(await truncateClip(file, 60)).toBe(true);
    expect(seconds(file)).toBeCloseTo(before, 1);
  });

  it("says when nothing is left, and keeps the clip when it can't be cut", async () => {
    expect(await truncateClip(record(), 0.1)).toBe(false);
    const broken = path.join(dir, "broken.ogg");
    writeFileSync(broken, "not audio");
    for (const content of ["not audio", ""]) {
      writeFileSync(broken, content);
      const error = await truncateClip(broken, 5).catch((e: unknown) => e);
      expect(provesDamaged(error, broken)).toBe(true);
      expect(readFileSync(broken, "utf8")).toBe(content);
    }
    const missing = path.join(dir, "missing.ogg");
    const error = await truncateClip(missing, 5).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(provesDamaged(error, missing)).toBe(false);
  });

  it("cuts to less than one packet without calling it a failure", async () => {
    expect(await truncateClip(record(), 0.351)).toBe(false);
  });

  it.each([
    ["is stopped by a signal", "exit 255"],
    ["can't load its libraries", 'echo "error while loading shared libraries" >&2; exit 127'],
    ["can't be run", "exit 126"],
    ["fails without a word about the clip", "exit 1"],
    ["fails on its output", 'echo "$out: Invalid data found when processing input" >&2; exit 1'],
    // ffmpeg 5.1 when the disk fills up while it finishes the file.
    ["exits 0 with part of the file", 'head -c 6000 "$in" > "$out"; exit 0'],
    ["exits 0 with an empty file", ': > "$out"; exit 0'],
    [
      "exits 0 saying the disk is full",
      'cp "$in" "$out"; echo "Error writing trailer: No space left on device" >&2; exit 0',
    ],
  ])("keeps a healthy clip whole when ffmpeg %s", async (_, script) => {
    const file = record();
    const original = readFileSync(file);
    await withFfmpeg(script, async () => {
      const error = await truncateClip(file, 5).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(provesDamaged(error, file)).toBe(false);
    });
    expect(readFileSync(file).equals(original)).toBe(true);
    expect(readdirSync(dir)).toEqual(["clip.ogg"]);
  });

  it("gives up on an ffmpeg that hangs, without blaming the clip", async () => {
    // Opening a pipe nobody writes to blocks for good.
    const stuck = path.join(dir, "stuck.ogg");
    execFileSync("mkfifo", [stuck]);
    writeFileSync(path.join(dir, "stuck.cut"), "half a clip");
    await expect(truncateClip(stuck, 5, 300)).rejects.toMatchObject({ mediaFailure: false });
    expect(readdirSync(dir)).toEqual(["stuck.ogg"]);
  }, 5_000);
});
