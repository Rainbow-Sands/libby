import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { UnrecoverableTaskError } from "./errors.ts";

// ffmpeg work shared by the jobs that cut an upload into clips: speaker
// detection for a room recording and splitting a per-player track.

const run = promisify(execFile);
export const CUT_CONCURRENCY = 4;
// A little either side of a clip, so Whisper hears its first and last words
// whole; clip boundaries sit right on the speech.
export const CLIP_PADDING = 0.25;

// Runs ffmpeg and returns what it wrote to stderr, without its progress
// lines (-nostats): nothing at the default level, or its log at `loglevel`,
// which filters such as silencedetect write to.
export async function ffmpeg(args: string[], loglevel = "error"): Promise<string> {
  try {
    const { stderr } = await run(
      "ffmpeg",
      ["-hide_banner", "-nostats", "-loglevel", loglevel, "-y", ...args],
      {
        maxBuffer: 256 * 1024 * 1024,
      },
    );
    return stderr;
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new UnrecoverableTaskError(`ffmpeg failed: ${stderr || String(error)}`);
  }
}

// 16 kHz mono 16-bit WAV, which every model and cut below reads.
export async function toWav(input: string, wav: string): Promise<void> {
  await ffmpeg(["-i", input, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav]);
}

// Where a clip's audio starts and ends in the recording, padding included.
// Whisper's times are counted from the start of the clip's audio.
export function paddedSpan(clip: { start: number; end: number }): { start: number; end: number } {
  return { start: Math.max(0, clip.start - CLIP_PADDING), end: clip.end + CLIP_PADDING };
}

// One clip of a WAV as Opus, padded either side.
export async function cutClip(
  wav: string,
  clip: { start: number; end: number },
  file: string,
): Promise<void> {
  const span = paddedSpan(clip);
  await ffmpeg([
    "-ss",
    String(span.start),
    "-to",
    String(span.end),
    "-i",
    wav,
    "-c:a",
    "libopus",
    "-b:a",
    "32k",
    file,
  ]);
}

export async function forEachLimit<T>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await task(items[next++]);
    }),
  );
}
