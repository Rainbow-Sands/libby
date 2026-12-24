import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export const SAMPLE_RATE = 48000;
export const CHANNELS = 2;

export type ClipEncoder = ChildProcessByStdio<Writable, null, Readable>;

// Encode raw s16le PCM from stdin into an ogg/opus file. ffmpeg's stderr is
// always drained: a pipe nobody reads fills up on a long clip, and ffmpeg then
// blocks writing to it, stops reading stdin and never exits.
//
// Each Ogg page is written to disk as it is made, and holds 0.2s of audio, so
// a crash loses about the last 0.4s of a clip. By default ffmpeg holds back
// 256 KB, over half a minute of speech, and a page is a second long.
// -probesize 32 (the least allowed) keeps newer versions from first reading
// seconds of input to work out its format: ffmpeg 8 wrote nothing until then.
//
// Throws when ffmpeg can't be started, such as with no file handles left.
export function spawnClipEncoder(outputPath: string, label: string): ClipEncoder {
  const ffmpegProcess = spawn(
    "ffmpeg",
    [
      "-hide_banner",
      "-nostats",
      "-loglevel",
      "error",
      "-probesize",
      "32",
      "-f",
      "s16le",
      "-ar",
      String(SAMPLE_RATE),
      "-ac",
      String(CHANNELS),
      "-i",
      "pipe:0",
      "-c:a",
      "libopus",
      "-b:a",
      "64k",
      "-page_duration",
      "200000", // microseconds
      "-flush_packets",
      "1",
      // The recorder makes the file first (session.ts).
      "-y",
      outputPath,
    ],
    { stdio: ["pipe", "ignore", "pipe"] },
  );
  // First: Node also reports a failed start as an "error" event a moment later,
  // which crashes the bot if nobody listens.
  ffmpegProcess.on("error", (err) => console.error(`ffmpeg error (${label}):`, err));
  // Without file handles there are no pipes either, whatever the types say.
  if (ffmpegProcess.pid === undefined) throw new Error("ffmpeg could not be started");
  ffmpegProcess.stderr.setEncoding("utf8");
  ffmpegProcess.stderr.on("data", (chunk: string) => {
    console.error(`ffmpeg (${label}): ${chunk.trimEnd()}`);
  });
  // Writes after ffmpeg has exited (e.g. it was killed) fail with EPIPE. The
  // "close" handler reports the clip, so don't let that crash the bot.
  ffmpegProcess.stdin.on("error", (err) => {
    console.error(`ffmpeg stdin (${label}):`, err.message);
  });
  return ffmpegProcess;
}
