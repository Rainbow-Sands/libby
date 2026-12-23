import { describe, expect, it } from "vitest";
import { isMediaFailure } from "./clip-audio.ts";

// What execFile rejects with when ffmpeg fails, and whether that means the
// file itself can't be read (a gap) or only this attempt failed (a retry).

function exited(code: number | string, stderr: string, extra: object = {}) {
  return Object.assign(new Error("Command failed: ffmpeg"), {
    code,
    signal: null,
    killed: false,
    stderr,
    ...extra,
  });
}

describe("isMediaFailure", () => {
  it("is a media failure when ffmpeg ran to the end and refused the file", () => {
    expect(
      isMediaFailure(exited(1, "original.flac: Invalid data found when processing input")),
    ).toBe(true);
    expect(isMediaFailure(exited(183, "Unknown format"))).toBe(true);
  });

  it("is not when ffmpeg was killed by a signal", () => {
    expect(isMediaFailure(exited(1, "", { code: null, signal: "SIGKILL", killed: true }))).toBe(
      false,
    );
    expect(
      isMediaFailure(exited(255, "Exiting normally, received signal 15.", { signal: "SIGTERM" })),
    ).toBe(false);
  });

  it.each([
    "Exiting normally, received signal 15.",
    "Exiting normally, received signal 2.",
    "Received > 3 system signals, hard exiting.",
  ])("is not when ffmpeg caught a signal and exited 255 by itself: %s", (stderr) => {
    // A deploy stopping the worker: no `signal` on the error, only this line.
    expect(isMediaFailure(exited(255, `original.flac: some output\n${stderr}`))).toBe(false);
  });

  it.each(["", "original.flac: invalid sync code"])(
    "is not when ffmpeg was stopped and says nothing of it: %j",
    (stderr) => {
      // "Exiting normally" is logged only at the level "info".
      expect(isMediaFailure(exited(255, stderr))).toBe(false);
    },
  );

  it.each([126, 127])("is not when ffmpeg could not be started: exit %i", (code) => {
    const stderr = "ffmpeg: error while loading shared libraries: libavdevice.so.59";
    expect(isMediaFailure(exited(code, stderr))).toBe(false);
  });

  it.each([
    "audio.wav: No space left on device",
    "Error writing trailer of audio.wav: Disk quota exceeded",
    "original.flac: Input/output error",
    "Cannot allocate memory",
    "original.flac: Stale file handle",
    "original.flac: Structure needs cleaning",
    "audio.wav: Read-only file system",
  ])("is not for a system error: %s", (stderr) => {
    expect(isMediaFailure(exited(1, stderr))).toBe(false);
  });

  it("is not when ffmpeg never started or its output overflowed", () => {
    expect(isMediaFailure(exited("ENOENT", ""))).toBe(false);
    expect(isMediaFailure(exited("ERR_CHILD_PROCESS_STDIO_MAXBUFFER", "", { killed: true }))).toBe(
      false,
    );
    expect(isMediaFailure(new Error("spawn failed"))).toBe(false);
    expect(isMediaFailure(null)).toBe(false);
  });
});
