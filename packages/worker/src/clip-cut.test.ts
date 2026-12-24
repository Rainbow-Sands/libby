import { execFileSync } from "node:child_process";
import {
  existsSync,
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { oggCrc, oggOpusSeconds, oggPages } from "./clip-length.ts";

const disk = vi.hoisted(() => ({ readFails: false, renameFails: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const rename: typeof fs.rename = async (from, to) => {
    if (disk.renameFails) throw new Error("ENOSPC");
    await fs.rename(from, to);
  };
  const readFile = (async (...args: Parameters<typeof fs.readFile>) => {
    if (disk.readFails) throw new Error("EIO");
    return fs.readFile(...args);
  }) as typeof fs.readFile;
  return { ...fs, readFile, rename };
});
const { truncateClip } = await import("./clip-cut.ts");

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

// Flips one bit in the clip's page `index`.
function flipBit(file: string, index: number): void {
  const clip = readFileSync(file);
  const pages = [...oggPages(clip)];
  const start = pages.slice(0, index).reduce((sum, page) => sum + page.length, 0);
  clip[start + pages[index]!.length - 3]! ^= 1;
  writeFileSync(file, clip);
}

const pagesOf = (file: string) => [...oggPages(readFileSync(file))];
// The clip's pages as if they were another recording's.
const asOther = (pages: Buffer[]) =>
  pages.map((page) => {
    const copy = Buffer.from(page);
    copy.writeUInt32LE(7, 14);
    copy.writeUInt32LE(oggCrc(copy), 22);
    return copy;
  });

// CI installs ffmpeg, so there a missing one fails this test.
describe.skipIf(!hasFfmpeg && !process.env.CI)("truncateClip", () => {
  let dir: string;
  let leftOutDir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "truncate-clip-"));
    leftOutDir = path.join(dir, "unusable");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  const leftOut = () => (existsSync(leftOutDir) ? readdirSync(leftOutDir) : []);
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // Encoded as the recorder does: a low tone, then a high one for what was said
  // after the stop.
  function record(low = 2.03, high = 8): string {
    const file = path.join(dir, "clip.ogg");
    const tones = `sine=f=300:d=${low}[a];sine=f=3000:d=${high}[b];[a][b]concat=v=0:a=1,aresample=48000`;
    const encode = [
      "-y",
      "-v",
      "error",
      "-filter_complex",
      tones,
      "-c:a",
      "libopus",
      "-b:a",
      "64k",
    ];
    execFileSync("ffmpeg", encode.concat("-page_duration", "200000", file));
    return file;
  }

  it("keeps only what was said before the cut", async () => {
    // A clip may run 0.22s behind the clock, so what was said after a stop at
    // 2.25s can start at 2.03s.
    const file = record();
    expect(await truncateClip(file, 2.25, leftOutDir)).toBe("cut");
    expect(seconds(file)).toBeGreaterThan(1.85);
    expect(seconds(file)).toBeLessThanOrEqual(1.92);
    expect(highTone(file)).toBeLessThan(-50);
    expect(readdirSync(dir)).toEqual(["clip.ogg"]);
  });

  it("leaves a shorter clip its audio, also one a crash cut off", async () => {
    const file = record();
    truncateSync(file, Math.floor(statSync(file).size * 0.7));
    const before = seconds(file);
    expect(await truncateClip(file, 60, leftOutDir)).toBe("cut");
    expect(seconds(file)).toBeCloseTo(before, 1);
  });

  it("says when nothing came before the cut", async () => {
    expect(await truncateClip(record(), 0.1, leftOutDir)).toBe("nothing");
    expect(await truncateClip(record(), 0.351, leftOutDir)).toBe("nothing");
  });

  it("keeps what can be read of a clip whose end was lost", async () => {
    const file = record(40, 1);
    // Over 64 KB without a page, where ffmpeg gives up.
    expect(zero(file, 25)).toBeGreaterThan(66_000);
    expect(await truncateClip(file, 38, leftOutDir)).toBe("cut");
    expect(seconds(file)).toBeCloseTo(25, 0);
  });

  it("keeps what comes after a hole in a clip, up to the cut", async () => {
    const file = record(40, 5);
    expect(zero(file, 10, 25)).toBeGreaterThan(66_000);
    expect(await truncateClip(file, 40.2, leftOutDir)).toBe("cut");
    expect(await oggOpusSeconds(file)).toBeCloseTo(39.85, 1);
    expect(highTone(file)).toBeLessThan(-50);
  });

  it("cuts a clip whose start was lost by the clock, not from what is left", async () => {
    const file = record(6, 10);
    zero(file, 0.01, 3);
    expect(await truncateClip(file, 6.2, leftOutDir)).toBe("cut");
    expect(await oggOpusSeconds(file)).toBeCloseTo(5.85, 1);
    expect(highTone(file)).toBeLessThan(-50);
  });

  it("cuts a clip damaged right before the cut", async () => {
    const file = record(6, 4);
    zero(file, 5.4, 5.8);
    expect(await truncateClip(file, 6, leftOutDir)).toBe("cut");
    expect(await oggOpusSeconds(file)).toBeGreaterThan(5.3);
    expect(highTone(file)).toBeLessThan(-50);
  });

  it("calls a clip unreadable only when nothing before the cut can be read", async () => {
    const file = path.join(dir, "broken.ogg");
    for (const content of ["not audio", ""]) {
      writeFileSync(file, content);
      expect(await truncateClip(file, 5, leftOutDir)).toBe("unreadable");
    }
    const lost = record(6, 4);
    zero(lost, 0.01, 6);
    expect(await truncateClip(lost, 5, leftOutDir)).toBe("unreadable");
    await expect(truncateClip(path.join(dir, "missing.ogg"), 5, leftOutDir)).rejects.toThrow(
      "ENOENT",
    );
  });

  it.each([
    ["first page", [0]],
    ["second page", [1]],
    ["header pages", [0, 1]],
  ])("keeps the audio of a clip with a flipped bit in its %s", async (_which, damaged) => {
    const file = record();
    for (const index of damaged) flipBit(file, index);
    expect(await truncateClip(file, 2.25, leftOutDir)).toBe("cut");
    expect(seconds(file)).toBeGreaterThan(1.85);
    expect(seconds(file)).toBeLessThanOrEqual(1.92);
    expect(highTone(file)).toBeLessThan(-50);
  });

  it("goes on after a page with a flipped bit", async () => {
    const file = record(6, 4);
    const pages = [...oggPages(readFileSync(file))].length;
    flipBit(file, 10);
    expect(await truncateClip(file, 60, leftOutDir)).toBe("cut");
    expect([...oggPages(readFileSync(file))]).toHaveLength(pages - 1);
    expect(seconds(file)).toBeCloseTo(10, 0);
  });

  it("keeps out the pages of another recording, wherever they are", async () => {
    const other = asOther(pagesOf(record(1, 9)));
    const file = record(6, 4);
    const clip = readFileSync(file);
    const [head, tags, ...audio] = [...oggPages(clip)];
    const whole = async (contents: (Buffer | undefined)[]) => {
      writeFileSync(file, Buffer.concat(contents.map((page) => page!)));
      expect(await truncateClip(file, 6, leftOutDir)).toBe("cut");
      return readFileSync(file);
    };
    const alone = await whole([head, tags, ...audio]);
    // In the middle, more than the clip's own, and as its first pages.
    const mixed = [head, tags, ...audio.slice(0, 9), ...other.slice(5, 20), ...audio.slice(9)];
    expect((await whole(mixed)).equals(alone)).toBe(true);
    expect((await whole([head, tags, ...audio.slice(0, 40), ...other.slice(2)])).length).toBe(
      alone.length,
    );
    expect((await whole([other[0], ...audio])).equals(alone)).toBe(true);
    // A block of the other one at the front, with its headers and some audio.
    const front = await whole([...other.slice(0, 5), ...audio.slice(4)]);
    expect(front.readUInt32LE(14)).toBe(head!.readUInt32LE(14));
    expect(front.length).toBeGreaterThan(alone.length * 0.8);
    expect((await whole([other[9], head, tags, ...audio])).equals(alone)).toBe(true);
  });

  it("keeps the clip's own speech before a long stretch of another recording", async () => {
    const other = asOther(pagesOf(record(20, 20)));
    const file = record(4, 1);
    const own = pagesOf(file).slice(0, 22);
    // Timed after the stop at 6s, so none of it counts.
    const late = other.filter((page) => Number(page.readBigInt64LE(6)) > 7 * 48_000);
    writeFileSync(file, Buffer.concat([...own, ...late]));
    expect(await truncateClip(file, 6, leftOutDir)).toBe("cut");
    expect(pagesOf(file)[0]!.readUInt32LE(14)).toBe(own[0]!.readUInt32LE(14));
    expect(pagesOf(file)).toHaveLength(own.length);
    expect(leftOut()).toEqual([]);
  });

  it("sets aside what it leaves out, cut at the same time, whichever it takes", async () => {
    const other = asOther(pagesOf(record(20, 20)));
    const file = record(4, 1);
    const own = pagesOf(file).slice(0, 22);
    const serial = own[0]!.readUInt32LE(14);
    // Far more of the other, from before the stop at 20.2s: it is taken for the clip.
    writeFileSync(file, Buffer.concat([...own, ...other.slice(2)]));
    expect(await truncateClip(file, 20.2, leftOutDir)).toBe("cut");
    expect(pagesOf(file)[0]!.readUInt32LE(14)).toBe(7);
    expect(leftOut()).toEqual([`clip-${serial}.ogg`]);
    expect(pagesOf(path.join(leftOutDir, leftOut()[0]!))).toHaveLength(own.length);
    expect(console.error).toHaveBeenCalledOnce();

    // Less of it: the clip's own is taken, and the other is what is left out.
    rmSync(leftOutDir, { recursive: true });
    writeFileSync(file, Buffer.concat([...own, ...other.slice(80)]));
    expect(await truncateClip(file, 20.2, leftOutDir)).toBe("cut");
    expect(pagesOf(file)[0]!.readUInt32LE(14)).toBe(serial);
    expect(leftOut()).toEqual(["clip-7.ogg"]);
    const kept = path.join(leftOutDir, "clip-7.ogg");
    expect(await oggOpusSeconds(kept)).toBeLessThanOrEqual(19.85);
    expect(highTone(kept)).toBeLessThan(-50);
  });

  it("leaves the clip as it was when what it leaves out can't be set aside", async () => {
    const other = asOther(pagesOf(record(1, 9)));
    const file = record(6, 4);
    writeFileSync(file, Buffer.concat([...pagesOf(file), ...other.slice(2, 6)]));
    const before = readFileSync(file);
    // Not a directory.
    writeFileSync(leftOutDir, "");
    await expect(truncateClip(file, 6, leftOutDir)).rejects.toThrow("EEXIST");
    expect(readFileSync(file).equals(before)).toBe(true);

    // The directory is there, but the file can't be written.
    rmSync(leftOutDir);
    mkdirSync(path.join(leftOutDir, "clip-7.ogg"), { recursive: true });
    await expect(truncateClip(file, 6, leftOutDir)).rejects.toThrow("EISDIR");
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it("leaves the clip as it was when the disk can't read all of it", async () => {
    const file = record();
    const before = readFileSync(file);
    disk.readFails = true;
    try {
      await expect(truncateClip(file, 5, leftOutDir)).rejects.toThrow("EIO");
    } finally {
      disk.readFails = false;
    }
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it("marks only the last page as the end of the stream", async () => {
    const file = record();
    expect(await truncateClip(file, 2.25, leftOutDir)).toBe("cut");
    const flags = [...oggPages(readFileSync(file))].map((page) => page[5]);
    expect(flags).toEqual([2, ...Array(flags.length - 2).fill(0), 4]);
  });

  it("replaces a .cut file left by a crash, and leaves none when it fails", async () => {
    const file = record();
    const before = readFileSync(file);
    writeFileSync(path.join(dir, "clip.cut"), Buffer.alloc(500_000));
    disk.renameFails = true;
    try {
      await expect(truncateClip(file, 5, leftOutDir)).rejects.toThrow("ENOSPC");
    } finally {
      disk.renameFails = false;
    }
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(readdirSync(dir)).toEqual(["clip.ogg"]);

    writeFileSync(path.join(dir, "clip.cut"), Buffer.alloc(500_000));
    expect(await truncateClip(file, 2.25, leftOutDir)).toBe("cut");
    expect(seconds(file)).toBeLessThanOrEqual(1.92);
    expect(readdirSync(dir)).toEqual(["clip.ogg"]);
  });

  it("leaves the clip as it was when the cut can't be written", async () => {
    const file = record();
    const before = readFileSync(file);
    // Nothing can be written over a directory.
    mkdirSync(path.join(dir, "clip.cut"));
    await expect(truncateClip(file, 5, leftOutDir)).rejects.toThrow("EISDIR");
    expect(readFileSync(file).equals(before)).toBe(true);
  });
});
