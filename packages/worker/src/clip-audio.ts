import { execFile } from "node:child_process";
import { rename, rm, stat } from "node:fs/promises";
import path from "node:path";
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
// which filters such as silencedetect write to. One still running after
// `timeoutMs` is killed, which is no media failure.
export async function ffmpeg(args: string[], loglevel = "error", timeoutMs = 0): Promise<string> {
  try {
    const { stderr } = await run(
      "ffmpeg",
      ["-hide_banner", "-nostats", "-loglevel", loglevel, "-y", ...args],
      {
        maxBuffer: 256 * 1024 * 1024,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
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
  /No space left on device|Disk quota exceeded|Input\/output error|Read-only file system|Permission denied|Operation not permitted|Cannot allocate memory|Too many open files|Resource temporarily unavailable|Broken pipe|received signal|system signals/i;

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

// A recorded clip runs up to this much behind the real clock (the recorder
// only fills pauses once it lags by 200ms, OpusGapFiller), so audio this
// close to a cut may have been said after it.
const CUT_MARGIN_SECONDS = 0.25;
// As in the recorder: an Ogg Opus file smaller than this holds no audio.
const MIN_CLIP_BYTES = 1024;
// Copying a clip takes well under a second. Past this ffmpeg is stuck, and
// would hold the clip until the bot restarts.
const CUT_TIMEOUT_MS = 30_000;

// Drops everything said later than `seconds` into a recorded clip, without
// encoding it again. The file is replaced only by a whole new one. Returns
// false when nothing is left. A shorter clip keeps all its audio.
export async function truncateClip(
  file: string,
  seconds: number,
  timeoutMs = CUT_TIMEOUT_MS,
): Promise<boolean> {
  const length = seconds - CUT_MARGIN_SECONDS;
  if (length <= 0) return false;
  const temporary = path.format({ ...path.parse(file), base: "", ext: ".cut" });
  const args = ["-i", file, "-t", length.toFixed(3), "-c", "copy", "-f", "ogg", temporary];
  try {
    await ffmpeg(args, "error", timeoutMs);
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return (await stat(file)).size > MIN_CLIP_BYTES;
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
