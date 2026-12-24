import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convertLimitMs, cutClip, ffmpeg, FfmpegError, ffmpegStep, toWav } from "./clip-audio.ts";
import { FfmpegStepError, UnrecoverableTaskError } from "./errors.ts";

// An upload is deleted once its clips are cut, so a disk error must never pass
// for a shorter or an unreadable recording, and damage in the file itself must
// not pass for a disk error.

let dir: string;
let input: string;
let wav: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "to-wav-"));
  input = path.join(dir, "original.flac");
  wav = path.join(dir, "audio.wav");
  writeFileSync(input, "flac");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const pid of started().filter(isRunning)) process.kill(pid, "SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

// The stand-ins for ffmpeg that this test started (fakeFfmpeg). One that is over
// and only waits to be collected isn't running.
function started(): number[] {
  const file = path.join(dir, "pids");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(Number) : [];
}
function isRunning(pid: number): boolean {
  try {
    const [, state] = /\) (\S)/.exec(readFileSync(`/proc/${pid}/stat`, "utf8"))!;
    return state !== "Z" && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(dir);
  } catch {
    return false;
  }
}
// Stuck, and deaf to SIGTERM, as a real one can be. It ends with the process that
// started it, also when that is killed, and takes no core meanwhile.
const STUCK = "trap '' TERM; while kill -0 $PPID 2>/dev/null; do sleep 0.05; done";

// What ffmpeg says when it stops early but exits well, checked with errors
// injected into the real ones: 5.1.9 of the worker's image, and 7.1.
const READING = {
  "ffmpeg 5.1": (why: string) => `$DIR/original.flac: ${why}`,
  "ffmpeg 7.1": (why: string) => `[in#0/flac @ 0x55] Error during demuxing: ${why}`,
};
const WRITING = (why: string) => `Error writing trailer of $DIR/audio.wav: ${why}
Error closing file $DIR/audio.wav: ${why}`;
const IO = "Input/output error";

type Step = string;
const stopped = (bytes: number, message: string): Step =>
  `head -c ${bytes} /dev/zero > "$output"; echo "${message}" >&2`;
const WHOLE: Step = 'head -c 3200 /dev/zero > "$output"';
const REFUSED: Step =
  'echo "Error opening input: Invalid data found when processing input" >&2; exit 183';
// Makes the input unreadable for whoever reads it next.
const thenBroken = (step: Step): Step =>
  `rm "$DIR/original.flac"; mkdir "$DIR/original.flac"; ${step}`;

// Replaces ffmpeg with one that takes these steps, one per run.
function fakeFfmpeg(...steps: Step[]) {
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const cases = steps.map((step, index) => `${index + 1}) ${step};;`);
  writeFileSync(
    path.join(bin, "ffmpeg"),
    `#!/bin/sh
for output; do :; done
echo run >> "$DIR/runs"
echo $$ >> "$DIR/pids"
case $(wc -l < "$DIR/runs" | tr -d ' ') in
${cases.join("\n")}
*) echo "one run too many" >&2; exit 99;;
esac
`,
    { mode: 0o755 },
  );
  vi.stubEnv("DIR", dir);
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
}
const runs = () => readFileSync(path.join(dir, "runs"), "utf8").trim().split("\n").length;
const failureOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: unknown) => error,
  );

describe("toWav", () => {
  it("converts once when nothing goes wrong", async () => {
    fakeFfmpeg(WHOLE);
    await toWav(input, wav);
    expect(runs()).toBe(1);
  });

  it("only lets ffmpeg open the file itself, in a format that holds sound", async () => {
    fakeFfmpeg('echo "$@" > "$DIR/args"; ' + WHOLE);
    await toWav(input, wav);
    const args = readFileSync(path.join(dir, "args"), "utf8").split(" ");
    const before = args.slice(0, args.indexOf("-i"));
    expect(before.slice(before.indexOf("-protocol_whitelist"))).toEqual([
      "-protocol_whitelist",
      "file",
      "-format_whitelist",
      expect.stringContaining("flac"),
    ]);
    const formats = before.at(-1)!.split(",");
    for (const list of ["hls", "dash", "concat", "imf", "sdp", "rtsp", "rtp", "image2", "vobsub"]) {
      expect(formats).not.toContain(list);
    }
  });

  describe("when the file may be what breaks ffmpeg", () => {
    const CRASH: Step = "kill -SEGV $$";

    it("converts again after a crash", async () => {
      fakeFfmpeg(CRASH, WHOLE);
      await toWav(input, wav);
      expect(statSync(wav).size).toBe(3200);
    });

    it("suspects the file when ffmpeg crashes twice, and leaves it to a later attempt", async () => {
      fakeFfmpeg(CRASH, CRASH);
      const failure = await failureOf(ffmpegStep("decode", () => toWav(input, wav)));
      expect(failure).toBeInstanceOf(FfmpegStepError);
      expect(failure).toMatchObject({ cause: { suspect: "crashed", mediaFailure: false } });
    });

    it("stops a run that doesn't end, even one that ignores being asked to", async () => {
      fakeFfmpeg(STUCK);
      const failure = await failureOf(toWav(input, wav, { limitMs: 300 }));
      expect(started().filter(isRunning)).toEqual([]);
      expect(failure).toMatchObject({ suspect: "too slow", mediaFailure: false });
      expect(runs()).toBe(1);
    });

    it.each([
      ["the OOM killer", "kill -KILL $$"],
      ["a failing disk under a mapped file", "kill -BUS $$"],
      ["no memory left", `echo "Cannot allocate memory" >&2; ${CRASH}`],
      ["a full disk", `echo "No space left on device" >&2; ${CRASH}`],
      ["a shutdown", "exit 255"],
    ])("never suspects it for %s", async (_what, step) => {
      fakeFfmpeg(step, step);
      expect(await failureOf(toWav(input, wav))).toMatchObject({
        suspect: null,
        mediaFailure: false,
      });
    });

    it("ends with the job, which says nothing of the file", async () => {
      fakeFfmpeg(STUCK);
      const stop = new AbortController();
      const failure = failureOf(toWav(input, wav, { signal: stop.signal }));
      await vi.waitFor(() => expect(started().filter(isRunning)).toHaveLength(1));
      stop.abort();
      expect(await failure).toMatchObject({ suspect: null, mediaFailure: false });
      expect(started().filter(isRunning)).toEqual([]);
      // Nor does it start one for a job that was stopped before.
      await failureOf(toWav(input, wav, { signal: stop.signal }));
      expect(runs()).toBe(1);
    });

    it("ends with the worker", async () => {
      fakeFfmpeg(STUCK.replace("kill -0 $PPID 2>/dev/null", "[ -d $DIR ]"));
      const code = `
        const { toWav } = await import(${JSON.stringify(new URL("./clip-audio.ts", import.meta.url).href)});
        process.once("SIGTERM", () => process.exit(0));
        await toWav(${JSON.stringify(input)}, ${JSON.stringify(wav)});`;
      const worker = spawn(process.execPath, ["--input-type=module", "-e", code]);
      try {
        await vi.waitFor(() => expect(started().filter(isRunning)).toHaveLength(1), 10_000);
        worker.kill("SIGTERM");
        await vi.waitFor(() => expect(started().filter(isRunning)).toEqual([]), 5_000);
      } finally {
        worker.kill("SIGKILL");
      }
    }, 20_000);

    it("gives a real recording of any size hours", () => {
      expect(convertLimitMs(1e6)).toBe(30.5 * 60_000);
      expect(convertLimitMs(100e6)).toBe(80 * 60_000);
      expect(convertLimitMs(10e9)).toBe(150 * 60_000);
      // Node takes whole milliseconds only.
      expect(convertLimitMs(1234)).toSatisfy(Number.isInteger);
    });
  });

  it("converts again a file that ffmpeg refused once", async () => {
    fakeFfmpeg(REFUSED, WHOLE);
    await toWav(input, wav);
    expect(statSync(wav).size).toBe(3200);
  });

  it("fails this attempt, not the recording, when a refused file can't be read", async () => {
    fakeFfmpeg(thenBroken(REFUSED));
    const failure = await failureOf(toWav(input, wav));
    expect(failure).toMatchObject({ code: "EISDIR" });
    expect(failure).not.toBeInstanceOf(UnrecoverableTaskError);
  });

  describe.each(Object.entries(READING))("when reading stops early, with %s", (_version, says) => {
    it.each([IO, "Cannot allocate memory", "Stale file handle", "Structure needs cleaning"])(
      "converts the whole file again: %s",
      async (why) => {
        fakeFfmpeg(stopped(1600, says(why)), WHOLE);
        await toWav(input, wav);
        expect(statSync(wav).size).toBe(3200);
      },
    );

    it("fails this attempt, not the recording, while the disk can't read it", async () => {
      fakeFfmpeg(thenBroken(stopped(1600, says(IO))));
      const failure = await failureOf(toWav(input, wav));
      expect(failure).toMatchObject({ code: "EISDIR" });
      expect(failure).not.toBeInstanceOf(UnrecoverableTaskError);
    });

    it("fails this attempt when it stops somewhere else each time", async () => {
      fakeFfmpeg(stopped(1600, says(IO)), stopped(2400, says(IO)));
      const failure = await failureOf(ffmpegStep("decode", () => toWav(input, wav)));
      expect(failure).toBeInstanceOf(FfmpegStepError);
      expect(failure).not.toBeInstanceOf(UnrecoverableTaskError);
    });

    it("uses what can be read of a file whose own damage looks the same", async () => {
      fakeFfmpeg(stopped(1600, says(IO)), stopped(1600, says(IO)));
      await toWav(input, wav);
      expect(statSync(wav).size).toBe(1600);
    });
  });

  it.each(["No space left on device", "Disk quota exceeded", "Read-only file system", IO])(
    "never uses a file that couldn't be written to the end, though it stops at the same place: %s",
    async (why) => {
      const full = stopped(1600, WRITING(why));
      fakeFfmpeg(full, full);
      const failure = await failureOf(ffmpegStep("decode", () => toWav(input, wav)));
      expect(failure).toBeInstanceOf(FfmpegStepError);
      expect(failure).not.toBeInstanceOf(UnrecoverableTaskError);
    },
  );

  it("nor when it can't be written only the second time", async () => {
    fakeFfmpeg(
      stopped(1600, READING["ffmpeg 5.1"](IO)),
      stopped(1600, `${READING["ffmpeg 5.1"](IO)}\n${WRITING(IO)}`),
    );
    expect(await failureOf(toWav(input, wav))).toMatchObject({ cutShort: "writing" });
  });

  it("fails this attempt when only the second try is refused", async () => {
    fakeFfmpeg(stopped(1600, READING["ffmpeg 5.1"](IO)), REFUSED);
    // The first try's file is still there.
    expect(await failureOf(toWav(input, wav))).toMatchObject({ mediaFailure: false });
  });

  it("refuses a file that is no audio, after reading all of it", async () => {
    fakeFfmpeg(REFUSED, REFUSED);
    const failure = await failureOf(ffmpegStep("decode", () => toWav(input, wav)));
    expect(failure).toBeInstanceOf(FfmpegError);
    expect(failure).toMatchObject({ mediaFailure: true });
  });
});

describe("ffmpeg", () => {
  it.each([
    [READING["ffmpeg 5.1"](IO), "reading"],
    [READING["ffmpeg 7.1"](IO), "reading"],
    [WRITING("No space left on device"), "writing"],
    ["av_interleaved_write_frame(): Cannot allocate memory", "writing"],
    // Not seen, but there may be other words around the reason.
    ["[ogg @ 0x55] No space left on device", "writing"],
    ["[matroska,webm @ 0x55] Read error: Stale file handle", "reading"],
  ])("rejects a clip that was cut short: %s", async (message, cutShort) => {
    fakeFfmpeg(stopped(1600, message));
    const cut = cutClip(input, { start: 0, end: 1 }, wav);
    await expect(cut).rejects.toMatchObject({ mediaFailure: false, cutShort });
  });

  it("isn't misled by a recording's title", async () => {
    fakeFfmpeg(stopped(1600, "    title           : No space left on device"));
    await expect(ffmpeg(["-i", input, wav], { loglevel: "info" })).resolves.toContain("title");
  });
});

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

// CI installs ffmpeg, so there a missing one fails this test.
describe.skipIf(!hasFfmpeg && !process.env.CI)("a damaged upload", () => {
  it.each(["flac", "mp3", "m4a", "ogg", "wav"])("still converts (%s)", async (extension) => {
    const file = path.join(dir, `damaged.${extension}`);
    const tone = ["-v", "error", "-f", "lavfi", "-i", "sine=duration=20"];
    execFileSync("ffmpeg", tone.concat(file));
    const bytes = readFileSync(file);
    for (let i = 0; i < 3000; i++) bytes[(bytes.length / 2 + i) | 0] = (i * 37 + 11) % 256;
    writeFileSync(file, bytes);
    // An M4A keeps its table of contents at the end.
    if (extension !== "m4a") truncateSync(file, Math.floor(bytes.length * 0.9));

    await toWav(file, wav);
    expect(statSync(wav).size).toBeGreaterThan(14 * 32_000);
    expect(console.warn).not.toHaveBeenCalled();
  });
});
