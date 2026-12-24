import { execFile, type ChildProcess } from "node:child_process";
import { createReadStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FfmpegStepError, UnrecoverableTaskError } from "./errors.ts";

// ffmpeg work shared by the jobs that cut an upload into clips: speaker
// detection for a room recording and splitting a per-player track.

const run = promisify(execFile);
export const CUT_CONCURRENCY = 4;
// A little either side of a clip, so Whisper hears its first and last words
// whole; clip boundaries sit right on the speech.
export const CLIP_PADDING = 0.25;

// The formats that hold sound themselves. ffmpeg also reads playlists and other
// files that only name what to play (hls, dash, concat, imf, sdp, a numbered row of
// pictures): it would open what an upload names, here or elsewhere, or wait
// for more of it forever.
const SOUND_FORMATS = `
  aa aac aax ac3 ac4 act adx aea aiff amr amrnb amrwb apc ape aptx aptx_hd asf asf_o ast
  au avi avr bonk brstm caf codec2 daud dfpwm dsf dss dts dtshd dv eac3 epaf flac flv g722
  g723_1 g726 g726le g729 gsm gxf hca hcom iff ilbc ircam ivf laf lc3 live_flv loas lxf
  matroska webm mlp mmf mov mp4 m4a 3gp 3g2 mj2 mp3 mpc mpc8 mpeg mpegts msf mxf nc
  nistsphere nsp nsv nut nuv ogg oma osq paf pmp pvf qcp qoa rka rm rso sbc sds sdx shn
  sln sol sox spdif swf tak thp truehd tta vag vivo voc vqf w64 wav wavarc wsaud wsd wtv
  wv xa xwma
`
  .trim()
  .split(/\s+/)
  .join(",");
// Goes before the `-i` of any file that someone uploaded.
const UPLOADED = ["-protocol_whitelist", "file", "-format_whitelist", SOUND_FORMATS];

export interface FfmpegOptions {
  loglevel?: string;
  // Stops it, such as when the worker shuts down.
  signal?: AbortSignal;
  limitMs?: number;
}

// No run on a real recording takes this long: a day of sound, at ten times its
// speed, on a slow and busy computer. Two such runs fit in one attempt at a job
// (SPLIT_TRACK_QUEUE_OPTIONS in @rainbot/db).
const LIMIT_MS = 150 * 60_000;

// How long converting a file may take. A small one that takes long is stuck,
// and would keep others waiting for hours. Half an hour is plenty for the
// longest silence a few megabytes can hold.
export function convertLimitMs(bytes: number): number {
  return Math.min(LIMIT_MS, Math.round(30 * 60_000 + (bytes / 1e6) * 30_000));
}

// An ffmpeg that is stuck puts off a SIGTERM for good, so only SIGKILL surely ends
// one. Node sends SIGTERM for an aborted `signal`, whatever `killSignal` says, so
// `ffmpeg` ends its own. Those still running go when the worker exits; when the
// worker is killed, its container ends with it.
const running = new Set<ChildProcess>();
process.on("exit", () => {
  for (const child of running) child.kill("SIGKILL");
});

// Runs ffmpeg and returns what it wrote to stderr, without its progress
// lines (-nostats): nothing at the default level, or its log at `loglevel`,
// which filters such as silencedetect write to. Rejects also when ffmpeg says
// that it could not read or write everything but calls it a success: it then
// made do with what it had read or written until then.
export async function ffmpeg(
  args: string[],
  { loglevel = "error", signal, limitMs = LIMIT_MS }: FfmpegOptions = {},
): Promise<string> {
  const inputs = args.filter((_, index) => args[index - 1] === "-i");
  const stoppedWithJob = () => new FfmpegError("ffmpeg was stopped with its job", false);
  if (signal?.aborted) throw stoppedWithJob();
  const started = run(
    "ffmpeg",
    ["-hide_banner", "-nostats", "-loglevel", loglevel, "-y", ...args],
    { maxBuffer: 256 * 1024 * 1024, timeout: limitMs, killSignal: "SIGKILL" },
  );
  const { child } = started;
  const stop = () => child.kill("SIGKILL");
  running.add(child);
  signal?.addEventListener("abort", stop, { once: true });
  let stderr: string;
  try {
    ({ stderr } = await started);
  } catch (error) {
    if (signal?.aborted) throw stoppedWithJob();
    const said = (error as { stderr?: string }).stderr?.trim();
    const suspect = isFileSuspect(error);
    const how = suspect ? ` (${suspect})` : "";
    throw new FfmpegError(
      `ffmpeg failed${how}: ${said || String(error)}`,
      isMediaFailure(error),
      null,
      suspect,
      isUnread(error, inputs),
    );
  } finally {
    running.delete(child);
    signal?.removeEventListener("abort", stop);
  }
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

// Whether ffmpeg exited by itself over "Input/output error" while reading. A disk
// that fails causes that, but so does a file cut off in its first few hundred bytes
// (FLAC, WebM, MKV): toWav tells which. Every line that blames the machine must
// be about the input. 5.1 says "<file>: <reason>", and 7 "[in#0 @ 0x55] Error
// opening input: <reason>" and "Error opening input files: <reason>".
function isUnread(error: unknown, inputs: readonly string[]): boolean {
  const stderr = (error as { stderr?: unknown }).stderr;
  if (typeof stderr !== "string" || SHUTDOWN.test(stderr)) return false;
  if (!isMediaFailure({ ...(error as object), stderr: "" })) return false;
  const blaming = stderr.split("\n").filter((line) => MACHINE_FAILURE.test(line));
  return (
    blaming.length > 0 &&
    blaming.every(
      (line) =>
        line.endsWith(": Input/output error") &&
        (inputs.some((input) => line.startsWith(`${input}: `)) ||
          /^(?:\[in#[^\]]*\] )?Error opening input/.test(line)),
    )
  );
}

// How a file that is made to break ffmpeg ends a run: a crash in ffmpeg's own
// code, or no end at all. Once, either can still be the machine's doing, so it
// only casts suspicion. SIGKILL (the OOM killer) and SIGBUS (a disk that fails
// under a mapped file) are never the file's, nor is a crash after ffmpeg said
// that memory or the disk ran out.
const CRASHES = ["SIGSEGV", "SIGABRT", "SIGFPE", "SIGILL"];
export function isFileSuspect(error: unknown): "crashed" | "too slow" | null {
  if (typeof error !== "object" || error === null) return null;
  const { code, signal, killed, stderr } = error as {
    code?: unknown;
    signal?: unknown;
    killed?: unknown;
    stderr?: unknown;
  };
  // A string `code`: never started, or too much output.
  if (typeof code === "string") return null;
  if (typeof stderr === "string" && MACHINE_FAILURE.test(stderr)) return null;
  if (killed) return "too slow";
  return CRASHES.includes(String(signal)) ? "crashed" : null;
}

// An ffmpeg run that failed. `mediaFailure` says whether ffmpeg refused the
// file itself (isMediaFailure); the jobs retry everything else (ffmpegStep).
// `cutShort`: it exited well, but stopped early, reading or writing. `suspect`:
// the file may be what broke it (isFileSuspect). `unread`: it couldn't read the
// file (isUnread).
export class FfmpegError extends UnrecoverableTaskError {
  readonly mediaFailure: boolean;
  readonly cutShort: "reading" | "writing" | null;
  readonly suspect: ReturnType<typeof isFileSuspect>;
  readonly unread: boolean;

  constructor(
    message: string,
    mediaFailure: boolean,
    cutShort: FfmpegError["cutShort"] = null,
    suspect: FfmpegError["suspect"] = null,
    unread = false,
  ) {
    super(message);
    this.name = "FfmpegError";
    this.mediaFailure = mediaFailure;
    this.cutShort = cutShort;
    this.suspect = suspect;
    this.unread = unread;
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
// that holds only when ffmpeg stopped reading, not writing. A crash is tried once
// more too. Neither a crash, the time limit nor a file that can't be read to the
// end counts against the file while ffmpeg fails on good ones as well.
export async function toWav(
  input: string,
  wav: string,
  options: Omit<FfmpegOptions, "loglevel"> = {},
): Promise<void> {
  const limitMs = options.limitMs ?? convertLimitMs((await stat(input)).size);
  const convert = async (): Promise<FfmpegError | null> => {
    try {
      await ffmpeg(wavArgs(input, wav), { ...options, limitMs });
      return null;
    } catch (error) {
      if (!(error instanceof FfmpegError)) throw error;
      const { mediaFailure, unread, cutShort, suspect } = error;
      if (mediaFailure || unread || cutShort === "reading" || suspect) return error;
      throw error;
    }
  };
  // Only what the machine does right with good files counts against this one. A
  // crash is asked about before and after the second try, since a machine that
  // is short of memory may be so for a moment only.
  const unlessMachine = async (error: FfmpegError): Promise<FfmpegError> =>
    (await convertsGoodSounds(wav, { signal: options.signal, limitMs }))
      ? error
      : new FfmpegError(`${error.message}; nor does it convert a good file`, false);

  const first = await convert();
  if (!first) return;
  if (first.suspect) {
    const failure = await unlessMachine(first);
    // Another run without an end could take hours more.
    if (!failure.suspect || failure.suspect === "too slow") throw failure;
  }
  const size = first.cutShort ? (await stat(wav)).size : null;
  await readWhole(input);
  const again = await convert();
  if (!again) return;
  if (size !== null && again.cutShort && (await stat(wav)).size === size) {
    console.warn(`[ffmpeg] using what can be read of a damaged file: ${again.message}`);
    return;
  }
  if (refused(first) && refused(again) && (first.unread || again.unread)) {
    // The disk just gave all of the file, so it is the file that ends too soon.
    throw await unlessMachine(new FfmpegError(again.message, true));
  }
  // A file that gave some audio once isn't one ffmpeg refuses.
  const failure = first.mediaFailure ? again : first;
  throw failure.suspect ? await unlessMachine(failure) : failure;
}

const refused = (error: FfmpegError) => error.mediaFailure || error.unread;

function wavArgs(input: string, wav: string): string[] {
  const output = ["-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav];
  return [...UPLOADED, "-i", input, ...output];
}

// A third of a second of sound, in the formats most uploads have.
const GOOD_SOUNDS = ["flac", "mp3", "m4a", "ogg"].map((extension) =>
  fileURLToPath(new URL(`./known-good/sound.${extension}`, import.meta.url)),
);
const GOOD_SOUND_MIN_BYTES = 0.25 * 16_000 * 2;
const GOOD_SOUND_LIMIT_MS = 60_000;

// Whether ffmpeg works on this machine now: it turns sounds known to be good into
// WAV, as it would an upload, in the same folder. No answer in a minute means no.
async function convertsGoodSounds(
  wav: string,
  { signal, limitMs }: { signal: AbortSignal | undefined; limitMs: number },
): Promise<boolean> {
  const result = `${wav}.check.wav`;
  try {
    for (const sound of GOOD_SOUNDS) {
      await ffmpeg(wavArgs(sound, result), {
        signal,
        limitMs: Math.min(GOOD_SOUND_LIMIT_MS, limitMs),
      });
      const { size } = await stat(result);
      if (size < GOOD_SOUND_MIN_BYTES) throw new Error(`${sound} gave only ${size} bytes`);
    }
    return true;
  } catch (error) {
    if (!signal?.aborted) {
      console.error("[ffmpeg] can't convert a file known to be good on this machine:", error);
    }
    return false;
  } finally {
    await rm(result, { force: true });
  }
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
  signal?: AbortSignal,
): Promise<void> {
  const span = paddedSpan(clip);
  await ffmpeg(
    [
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
    ],
    { signal },
  );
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
