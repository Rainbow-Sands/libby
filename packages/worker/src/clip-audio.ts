import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { FfmpegStepError, UnrecoverableTaskError } from "./errors.ts";

// ffmpeg work shared by the jobs that cut an upload into clips: speaker
// detection for a room recording and splitting a per-player track.

const run = promisify(execFile);
export const CUT_CONCURRENCY = 4;
// A little either side of a clip, so Whisper hears its first and last words
// whole; clip boundaries sit right on the speech.
export const CLIP_PADDING = 0.25;

// Runs ffmpeg and returns what it wrote to stderr, without its progress
// lines (-nostats): nothing at the default level, or its log at `loglevel`,
// which filters such as silencedetect write to. Rejects also when ffmpeg says
// that it could not read or write everything but calls it a success: it then
// made do with what it had read or written until then.
export async function ffmpeg(args: string[], loglevel = "error"): Promise<string> {
  let stderr: string;
  try {
    ({ stderr } = await run(
      "ffmpeg",
      ["-hide_banner", "-nostats", "-loglevel", loglevel, "-y", ...args],
      {
        maxBuffer: 256 * 1024 * 1024,
      },
    ));
  } catch (error) {
    const said = (error as { stderr?: string }).stderr?.trim();
    throw new FfmpegError(`ffmpeg failed: ${said || String(error)}`, isMediaFailure(error));
  }
  const inputs = args.filter((_, index) => args[index - 1] === "-i");
  const stopped = stoppedEarly(stderr, inputs);
  if (stopped) throw new FfmpegError(`ffmpeg stopped early: ${stopped.line}`, false, stopped.at);
  return stderr;
}

// What ffmpeg says when the machine, not the file, was the problem.
const MACHINE_FAILURE =
  /No space left on device|Disk quota exceeded|Input\/output error|Read-only file system|Cannot allocate memory|Stale file handle|Structure needs cleaning|Too many open files|Resource temporarily unavailable|Broken pipe/i;

// Whatever is wrong with a file can never cause these.
const CANNOT_WRITE = /No space left on device|Disk quota exceeded|Read-only file system/i;
const WRITING = /^(?:av_interleaved_write_frame\(\)|Error (?:writing trailer|closing file))/;
// About reading, when no line above says that it was writing.
const DISK_FAILURE = /Input\/output error|Stale file handle|Structure needs cleaning/i;

// The line of a run that exited well which says that ffmpeg stopped before the
// end, if one does, and whether it stopped reading or writing. Any reason
// counts for reading, since damage in the file can look the same as a failing
// disk. The words differ between versions: when a read fails, 5.1 (the
// worker's image) says "<file>: <reason>" and 7
// "[in#0/flac @ 0x55] Error during demuxing: <reason>". When only the end can't
// be written, 5.1 still exits well, and 7 doesn't. Only ffmpeg's own messages
// count: it indents a file's title or comment, which it also logs.
function stoppedEarly(
  stderr: string,
  inputs: readonly string[],
): { line: string; at: "reading" | "writing" } | null {
  const lines = stderr.split("\n").filter((line) => /^\S/.test(line));
  const writing = lines.find(
    (line) => CANNOT_WRITE.test(line) || (WRITING.test(line) && MACHINE_FAILURE.test(line)),
  );
  if (writing) return { line: writing, at: "writing" };
  const reading = lines.find(
    (line) =>
      inputs.some((input) => line.startsWith(`${input}: `)) ||
      /^\[in#.*?\] Error during demuxing: /.test(line) ||
      DISK_FAILURE.test(line),
  );
  return reading ? { line: reading, at: "reading" } : null;
}

// When ffmpeg caught SIGINT or SIGTERM (a deploy stopping the worker), it exits
// by itself with 255. It says "Exiting normally, received signal 15." only at
// the log level "info", so the code has to tell. After more signals it exits
// with 123, and says "Received > 3 system signals, hard exiting.".
const STOPPED = 255;
const SHUTDOWN = /received signal|system signals/i;
// Exit codes for a program that could not be started, such as when a library
// it needs is missing.
const NEVER_STARTED = [126, 127];

// Whether ffmpeg ran to the end and refused the file: it exited by itself with
// a non-zero status, and not because the disk, memory or file handles ran
// out. A process killed by a signal (the OOM killer, a shutdown) or that
// caught one and exited by itself, one that
// never started (a string `code` such as ENOENT, or NEVER_STARTED) or overflowed its output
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
  if (code === STOPPED || NEVER_STARTED.includes(code)) return false;
  if (signal || killed) return false;
  return !(typeof stderr === "string" && (MACHINE_FAILURE.test(stderr) || SHUTDOWN.test(stderr)));
}

// An ffmpeg run that failed. `mediaFailure` says whether ffmpeg refused the
// file itself (isMediaFailure); the jobs retry everything else (ffmpegStep).
// `cutShort`: it exited well, but stopped early, reading or writing.
export class FfmpegError extends UnrecoverableTaskError {
  readonly mediaFailure: boolean;
  readonly cutShort: "reading" | "writing" | null;

  constructor(message: string, mediaFailure: boolean, cutShort: FfmpegError["cutShort"] = null) {
    super(message);
    this.name = "FfmpegError";
    this.mediaFailure = mediaFailure;
    this.cutShort = cutShort;
  }
}

// Runs one step of cutting an upload into clips. Only an upload ffmpeg read
// and refused is unrecoverable. Every other ffmpeg failure, a killed process
// or a full disk while decoding included, is about the attempt, so it is
// thrown as one that pg-boss retries.
export async function ffmpegStep<T>(
  step: FfmpegStepError["step"],
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (step === "decode" && error instanceof FfmpegError && error.mediaFailure) throw error;
    if (error instanceof UnrecoverableTaskError) throw new FfmpegStepError(step, error);
    throw error;
  }
}

// Turns an upload into a 16 kHz mono 16-bit WAV, which every model and cut
// below reads. An upload is deleted once its clips are cut from this, so it
// resolves only when ffmpeg got to read all of it: a disk that fails halfway
// makes ffmpeg stop early, and one that fails at the start makes the file look
// like no audio at all. Either is settled by reading the whole file here,
// which rejects if the disk still fails, and converting it once more. Damage
// in the file itself gives the same result both times, and what ffmpeg can
// read of it is used. A full disk can stop it at the same place twice too, so
// that holds only when ffmpeg stopped reading, not writing.
export async function toWav(input: string, wav: string): Promise<void> {
  const convert = async (): Promise<FfmpegError | null> => {
    try {
      await ffmpeg(["-i", input, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav]);
      return null;
    } catch (error) {
      if (error instanceof FfmpegError && (error.mediaFailure || error.cutShort === "reading"))
        return error;
      throw error;
    }
  };
  const first = await convert();
  if (!first) return;
  const size = first.cutShort ? (await stat(wav)).size : null;
  await readWhole(input);
  const again = await convert();
  if (!again) return;
  if (size !== null && again.cutShort && (await stat(wav)).size === size) {
    console.warn(`[ffmpeg] using what can be read of a damaged file: ${again.message}`);
    return;
  }
  // A file that gave some audio once isn't one ffmpeg refuses.
  throw first.mediaFailure ? again : first;
}

async function readWhole(file: string): Promise<void> {
  await pipeline(createReadStream(file), async (chunks) => {
    for await (const _ of chunks);
  });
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
