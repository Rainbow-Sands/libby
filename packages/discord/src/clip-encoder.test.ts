import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { CHANNELS, SAMPLE_RATE, spawnClipEncoder } from "./clip-encoder.ts";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

// How much of a clip a player can read, in seconds; 0 for an unreadable file.
function playableSeconds(file: string): number {
  try {
    const args = ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file];
    return Number(execFileSync("ffprobe", args, { stdio: ["ignore", "pipe", "ignore"] })) || 0;
  } catch {
    return 0;
  }
}

// CI installs ffmpeg, so there a missing one fails these tests.
describe.skipIf(!hasFfmpeg && !process.env.CI)("spawnClipEncoder", () => {
  // An undrained stderr used to fill after about 9 minutes of continuous
  // audio, freezing ffmpeg so it never exited. ffmpeg prints its progress
  // stats on a wall-clock timer, so encoding faster than real time can't
  // reproduce that here; check instead that stderr is always being read.
  it("always drains stderr, encodes continuous audio and exits", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clip-encoder-"));
    try {
      const outputPath = path.join(dir, "clip.ogg");
      const encoder = spawnClipEncoder(outputPath, "test");
      const closed = once(encoder, "close");
      expect(encoder.stderr.readableFlowing).toBe(true);

      const second = Buffer.alloc(SAMPLE_RATE * CHANNELS * 2);
      for (let i = 0; i < 60; i++) {
        if (!encoder.stdin.write(second)) await once(encoder.stdin, "drain");
      }
      encoder.stdin.end();

      const [code] = await closed;
      expect(code).toBe(0);
      expect(statSync(outputPath).size).toBeGreaterThan(1024);
      expect(playableSeconds(outputPath)).toBeCloseTo(60, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("has a clip's audio on disk while it is still recording, so a crash keeps it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clip-encoder-"));
    try {
      const outputPath = path.join(dir, "clip.ogg");
      const encoder = spawnClipEncoder(outputPath, "test");
      const closed = once(encoder, "close");
      // Noise, since silence would encode to almost nothing.
      // 1.2s of it: with ffmpeg's default pages of a second, still only a header.
      encoder.stdin.write(randomBytes(SAMPLE_RATE * CHANNELS * 2 * 1.2));
      // The clip is still open: its input has not ended.
      await vi.waitFor(() => expect(playableSeconds(outputPath)).toBeGreaterThan(0.5), {
        timeout: 10_000,
        interval: 100,
      });
      encoder.kill("SIGKILL");
      await closed;
      expect(playableSeconds(outputPath)).toBeGreaterThan(0.5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
