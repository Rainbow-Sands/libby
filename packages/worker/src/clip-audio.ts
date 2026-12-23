import { execFile } from "node:child_process";
import { rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { oggOpusSeconds } from "./clip-length.ts";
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
    throw new FfmpegError(`ffmpeg failed: ${stderr || String(error)}`, isMediaFailure(error), {
      code: (error as { code?: unknown }).code,
      stderr,
    });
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
  // Its exit status, or why it never started, and what it said.
  readonly exit: { code?: unknown; stderr?: string };

  constructor(
    message: string,
    mediaFailure: boolean,
    exit: { code?: unknown; stderr?: string } = {},
  ) {
    super(message);
    this.name = "FfmpegError";
    this.mediaFailure = mediaFailure;
    this.exit = exit;
  }
}

// What ffmpeg exits with when it caught a signal, and what the system does
// when it can't run ffmpeg or load its libraries (no memory or file handles
// left): never a word about the file.
const NOT_ABOUT_THE_FILE = new Set([126, 127, 255]);

// Whether ffmpeg itself said that it can't read this file. Stricter than
// mediaFailure, for deciding to delete the only copy of a recording: anything
// not said in so many words is no proof.
export function provesDamaged(error: unknown, file: string): boolean {
  if (!(error instanceof FfmpegError) || !error.mediaFailure) return false;
  const { code, stderr } = error.exit;
  if (typeof code !== "number" || NOT_ABOUT_THE_FILE.has(code) || !stderr) return false;
  // "clip.ogg: End of file", or since ffmpeg 6 "Error opening input: End of file".
  return stderr
    .split("\n")
    .some(
      (line) =>
        (line.includes(`${file}: `) || line.includes("Error opening input")) &&
        /: (Invalid data found when processing input|End of file)\s*$/.test(line),
    );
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

// A recorded clip runs up to about 220ms behind the real clock (the recorder
// only fills pauses once it lags by 200ms, OpusGapFiller), and a cut falls
// between two 20ms packets, so audio this close to one may have been said
// after it.
const CUT_MARGIN_SECONDS = 0.35;
// How much shorter than asked a whole cut may come out.
const CUT_TOLERANCE_SECONDS = 0.1;
// As in the recorder: an Ogg Opus file smaller than this holds no audio.
const MIN_CLIP_BYTES = 1024;
// Copying a clip takes well under a second. Past this ffmpeg is stuck, and
// would hold the clip until the bot restarts.
const CUT_TIMEOUT_MS = 30_000;

// Drops everything said later than `seconds` into a recorded clip, without
// encoding it again. The file is replaced only by a whole new one, checked by
// its length: ffmpeg 5 can exit 0 though the disk filled up. Returns false when
// nothing is left. A shorter clip keeps all its audio.
export async function truncateClip(
  file: string,
  seconds: number,
  timeoutMs = CUT_TIMEOUT_MS,
): Promise<boolean> {
  const length = seconds - CUT_MARGIN_SECONDS;
  if (length <= 0) return false;
  const temporary = path.format({ ...path.parse(file), base: "", ext: ".cut" });
  const cut = ["-t", length.toFixed(3), "-c", "copy", "-flush_packets", "1", "-f", "ogg"];
  try {
    const said = await ffmpeg(["-xerror", "-i", file, ...cut, temporary], "error", timeoutMs);
    if (SYSTEM_FAILURE.test(said)) throw new Error(`ffmpeg could not write the cut: ${said}`);
    const before = await oggOpusSeconds(file);
    const after = await oggOpusSeconds(temporary);
    if (before === null || after === null) throw new Error(`could not check the cut of ${file}`);
    if (after < Math.min(before, length) - CUT_TOLERANCE_SECONDS) {
      throw new Error(
        `the cut of ${file} is incomplete: ${after}s of ${Math.min(before, length)}s`,
      );
    }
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
