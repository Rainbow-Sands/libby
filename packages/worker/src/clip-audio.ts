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
    throw new FfmpegError(`ffmpeg failed: ${stderr || String(error)}`, isMediaFailure(error));
  }
}

// What ffmpeg's stderr says when the machine, not the file, was the problem,
// or when ffmpeg caught SIGINT or SIGTERM itself (a deploy stopping the
// worker): it then exits 255 with no signal, saying "Exiting normally,
// received signal 15." or "Received > 3 system signals, hard exiting.".
const SYSTEM_FAILURE =
  /No space left on device|Disk quota exceeded|Input\/output error|Read-only file system|Cannot allocate memory|Too many open files|Resource temporarily unavailable|Broken pipe|received signal|system signals/i;

// Whether ffmpeg ran to the end and refused the file: it exited by itself with
// a non-zero status, and not because the disk, memory or file handles ran
// out. A process killed by a signal (the OOM killer, a shutdown) or that
// caught one and exited by itself, one that
// never started (a string `code` such as ENOENT) or overflowed its output
// buffer, or a disk or I/O error is about this attempt, not the file.
export function isMediaFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, signal, killed, stderr } = error as {
    code?: unknown;
    signal?: unknown;
    killed?: unknown;
    stderr?: unknown;
  };
  if (typeof code !== "number" || code === 0) return false;
  if (signal || killed) return false;
  return !(typeof stderr === "string" && SYSTEM_FAILURE.test(stderr));
}

// An ffmpeg run that failed. Unrecoverable for the jobs that treat any ffmpeg
// failure so (speaker detection); `mediaFailure` says whether ffmpeg refused
// the file itself (isMediaFailure), for those that retry everything else.
export class FfmpegError extends UnrecoverableTaskError {
  readonly mediaFailure: boolean;

  constructor(message: string, mediaFailure: boolean) {
    super(message);
    this.name = "FfmpegError";
    this.mediaFailure = mediaFailure;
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

// Starts no more once one fails, and throws that failure only when those
// already going have ended: the caller then removes the folder they write to.
export async function forEachLimit<T>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const failures: unknown[] = [];
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length && failures.length === 0) {
        try {
          await task(items[next++]);
        } catch (error) {
          failures.push(error);
        }
      }
    }),
  );
  if (failures.length > 0) throw failures[0];
}
