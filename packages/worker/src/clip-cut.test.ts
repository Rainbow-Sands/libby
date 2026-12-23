import { execFileSync } from "node:child_process";
import {
  mkdirSync,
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
import { truncateClip } from "./clip-cut.ts";
import { oggOpusSeconds, oggPages } from "./clip-length.ts";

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

// How loud the high tone is: the low one alone reads -58 dB here.
function highTone(file: string): number {
  const filter = "highpass=f=2500,volumedetect";
  const command = `ffmpeg -hide_banner -i "$1" -af ${filter} -f null - 2>&1`;
  const levels = execFileSync("sh", ["-c", command, "sh", file], { encoding: "utf8" });
  return Number(/mean_volume: (-?[\d.]+) dB/.exec(levels)?.[1]);
}

// Overwrites part of a clip, from one second of its audio to another.
function zero(file: string, fromSecond: number, toSecond = Infinity): number {
  const clip = readFileSync(file);
  let at = 0;
  let zeroed = 0;
  for (const page of oggPages(clip)) {
    const end = Number(page.readBigInt64LE(6)) / 48_000;
    if (end > fromSecond && end <= toSecond) {
      clip.fill(0, at, at + page.length);
      zeroed += page.length;
    }
    at += page.length;
  }
  writeFileSync(file, clip);
  return zeroed;
}

// CI installs ffmpeg, so there a missing one fails this test.
describe.skipIf(!hasFfmpeg && !process.env.CI)("truncateClip", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "truncate-clip-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // Encoded as the recorder does: a low tone, then a high one for what was said
  // after the stop.
  function record(low = 2.03, high = 8): string {
    const file = path.join(dir, "clip.ogg");
    const tones = `sine=f=300:d=${low}[a];sine=f=3000:d=${high}[b];[a][b]concat=v=0:a=1,aresample=48000`;
    const encode = ["-v", "error", "-filter_complex", tones, "-c:a", "libopus", "-b:a", "64k"];
    execFileSync("ffmpeg", encode.concat("-page_duration", "200000", file));
    return file;
  }

  it("keeps only what was said before the cut", async () => {
    // A clip may run 0.22s behind the clock, so what was said after a stop at
    // 2.25s can start at 2.03s.
    const file = record();
    expect(await truncateClip(file, 2.25)).toBe("cut");
    expect(seconds(file)).toBeGreaterThan(1.85);
    expect(seconds(file)).toBeLessThanOrEqual(1.92);
    expect(highTone(file)).toBeLessThan(-50);
    expect(readdirSync(dir)).toEqual(["clip.ogg"]);
  });

  it("leaves a shorter clip its audio, also one a crash cut off", async () => {
    const file = record();
    truncateSync(file, Math.floor(statSync(file).size * 0.7));
    const before = seconds(file);
    expect(await truncateClip(file, 60)).toBe("cut");
    expect(seconds(file)).toBeCloseTo(before, 1);
  });

  it("says when nothing came before the cut", async () => {
    expect(await truncateClip(record(), 0.1)).toBe("nothing");
    expect(await truncateClip(record(), 0.351)).toBe("nothing");
  });

  it("keeps what can be read of a clip whose end was lost", async () => {
    const file = record(40, 1);
    // Over 64 KB without a page, where ffmpeg gives up.
    expect(zero(file, 25)).toBeGreaterThan(66_000);
    expect(await truncateClip(file, 38)).toBe("cut");
    expect(seconds(file)).toBeCloseTo(25, 0);
  });

  it("keeps what comes after a hole in a clip, up to the cut", async () => {
    const file = record(40, 5);
    expect(zero(file, 10, 25)).toBeGreaterThan(66_000);
    expect(await truncateClip(file, 40.2)).toBe("cut");
    expect(await oggOpusSeconds(file)).toBeCloseTo(39.85, 1);
    expect(highTone(file)).toBeLessThan(-50);
  });

  it("cuts a clip whose start was lost by the clock, not from what is left", async () => {
    const file = record(6, 10);
    zero(file, 0.01, 3);
    expect(await truncateClip(file, 6.2)).toBe("cut");
    expect(await oggOpusSeconds(file)).toBeCloseTo(5.85, 1);
    expect(highTone(file)).toBeLessThan(-50);
  });

  it("cuts a clip damaged right before the cut", async () => {
    const file = record(6, 4);
    zero(file, 5.4, 5.8);
    expect(await truncateClip(file, 6)).toBe("cut");
    expect(await oggOpusSeconds(file)).toBeGreaterThan(5.3);
    expect(highTone(file)).toBeLessThan(-50);
  });

  it("calls a clip unreadable only when nothing before the cut can be read", async () => {
    const file = path.join(dir, "broken.ogg");
    for (const content of ["not audio", ""]) {
      writeFileSync(file, content);
      expect(await truncateClip(file, 5)).toBe("unreadable");
    }
    const lost = record(6, 4);
    zero(lost, 0.01, 6);
    expect(await truncateClip(lost, 5)).toBe("unreadable");
    await expect(truncateClip(path.join(dir, "missing.ogg"), 5)).rejects.toThrow("ENOENT");
  });

  it("leaves the clip as it was when the cut can't be written", async () => {
    const file = record();
    const before = readFileSync(file);
    // Nothing can be written over a directory.
    mkdirSync(path.join(dir, "clip.cut"));
    await expect(truncateClip(file, 5)).rejects.toThrow("EISDIR");
    expect(readFileSync(file).equals(before)).toBe(true);
  });
});
