import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteStartedHere } from "./recording.ts";
import { noteRemovedClips } from "./removed-clips.ts";
import {
  forgetStopAskers,
  markEarlierSessionsStopped,
  markStopped,
  noteStopAsked,
  readStopAskers,
  recordingHadEnded,
  removeStopNotes,
} from "./stop-mark.ts";

const STOPPED_AT = new Date("2026-12-18T23:02:30.123Z");
let root: string;
const dir = (session: string) => path.join(root, "guild-1", session);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  root = mkdtempSync(path.join(tmpdir(), "libby-stop-mark-"));
  vi.stubEnv("RECORDINGS_DIR", root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("the mark of an ended recording", () => {
  it("stays until it is removed, also without a directory yet", () => {
    expect(recordingHadEnded(dir("s1"), "run-1")).toBeNull();
    markStopped(dir("s1"), STOPPED_AT);
    expect(recordingHadEnded(dir("s1"), "run-1")).toEqual({
      stoppedAt: STOPPED_AT,
      unexplained: false,
      startFailed: false,
    });
    removeStopNotes(dir("s1"));
    expect(recordingHadEnded(dir("s1"), "run-1")).toBeNull();
    removeStopNotes(dir("s1"));
  });

  it("keeps the first end", () => {
    markStopped(dir("s1"), STOPPED_AT);
    markStopped(dir("s1"), null, { unexplained: true });
    expect(recordingHadEnded(dir("s1"), "run-1")).toEqual({
      stoppedAt: STOPPED_AT,
      unexplained: false,
      startFailed: false,
    });
    expect(console.error).not.toHaveBeenCalled();
  });

  it("says when people should still be told why", () => {
    markStopped(dir("s1"), null, { unexplained: true });
    expect(recordingHadEnded(dir("s1"), "run-1")).toEqual({
      stoppedAt: null,
      unexplained: true,
      startFailed: false,
    });
  });

  it.each(["", "{", "null", '{"stoppedAt":null}', '{"stoppedAt":"soon"}'])(
    "counts without a time: %j",
    (text) => {
      mkdirSync(dir("s1"), { recursive: true });
      writeFileSync(path.join(dir("s1"), "stopped.json"), text);
      expect(recordingHadEnded(dir("s1"), "run-1")).toEqual({
        stoppedAt: null,
        unexplained: false,
        startFailed: false,
      });
    },
  );

  it("gives no answer when the disk fails to say", () => {
    mkdirSync(path.join(dir("s1"), "stopped.json"), { recursive: true });
    expect(() => recordingHadEnded(dir("s1"), "run-1")).toThrow("EISDIR");
  });

  it("doesn't get in the way of a stop when the disk fails", () => {
    mkdirSync(path.join(dir("s1"), "stopped.json"), { recursive: true });
    removeStopNotes(dir("s1"));
    writeFileSync(path.join(root, "file"), "");
    markStopped(path.join(root, "file"), STOPPED_AT);
    expect(console.error).toHaveBeenCalled();
  });

  it("isn't the only note that ends a recording: so does the one of strangers' clips", () => {
    noteRemovedClips(dir("s1"), ["clip"], ["alice"]);
    expect(recordingHadEnded(dir("s1"), "run-1")).toEqual({
      stoppedAt: null,
      unexplained: false,
      startFailed: false,
    });
  });

  describe("beside the note of a /start that failed", () => {
    const failedStart = (text: string) => {
      mkdirSync(dir("s1"), { recursive: true });
      writeFileSync(path.join(dir("s1"), "failed-start.json"), text);
    };
    const failed = { stoppedAt: null, unexplained: false, startFailed: true };

    it.each(['{"runId":"run-1"}', "{"])("says that the start failed: %s", (text) => {
      failedStart(text);
      expect(recordingHadEnded(dir("s1"), "run-1")).toEqual(failed);
    });

    it("has nobody told why it ended, whatever else ended it", () => {
      failedStart('{"runId":"run-1"}');
      markStopped(dir("s1"), null, { unexplained: true });
      expect(recordingHadEnded(dir("s1"), "run-1")).toEqual(failed);
    });

    it("goes by the other notes when it is about another run", () => {
      failedStart('{"runId":"run-other"}');
      expect(recordingHadEnded(dir("s1"), "run-1")).toBeNull();
      markStopped(dir("s1"), STOPPED_AT);
      expect(recordingHadEnded(dir("s1"), "run-1")).toEqual({
        stoppedAt: STOPPED_AT,
        unexplained: false,
        startFailed: false,
      });
    });

    it("gives no answer when the disk fails to say", () => {
      mkdirSync(path.join(dir("s1"), "failed-start.json"), { recursive: true });
      expect(() => recordingHadEnded(dir("s1"), "run-1")).toThrow("EISDIR");
    });
  });
});

describe("a stop before recovery got to the server's sessions", () => {
  beforeEach(() => {
    for (const session of ["s1", "s2", "here"]) mkdirSync(dir(session), { recursive: true });
    mkdirSync(path.join(root, "guild-2", "s3"), { recursive: true });
    noteStartedHere("here");
  });

  it("marks all of them when Libby is removed from voice, but none started since", () => {
    markEarlierSessionsStopped("guild-1");
    for (const session of ["s1", "s2"])
      expect(recordingHadEnded(dir(session), "run-1")).not.toBeNull();
    expect(recordingHadEnded(dir("here"), "run-1")).toBeNull();
    expect(recordingHadEnded(path.join(root, "guild-2", "s3"), "run-1")).toBeNull();
    markEarlierSessionsStopped("unknown");
  });

  it("remembers who asked, which doesn't end a recording by itself", () => {
    noteStopAsked("guild-1", "alice");
    noteStopAsked("guild-1", "bob", "s2");
    noteStopAsked("guild-1", "bob", "s2");
    expect(readStopAskers(dir("s1"))).toEqual(["alice"]);
    expect(readStopAskers(dir("s2"))).toEqual(["alice", "bob"]);
    expect(readStopAskers(dir("here"))).toEqual([]);
    expect(recordingHadEnded(dir("s1"), "run-1")).toBeNull();

    forgetStopAskers(dir("s1"));
    removeStopNotes(dir("s2"));
    for (const session of ["s1", "s2"]) expect(readStopAskers(dir(session))).toEqual([]);
  });

  it("counts nobody in a damaged note, and gives no answer when the disk fails", () => {
    writeFileSync(path.join(dir("s1"), "stop-asked.json"), "{");
    expect(readStopAskers(dir("s1"))).toEqual([]);
    mkdirSync(path.join(dir("s2"), "stop-asked.json"));
    noteStopAsked("guild-1", "alice");
    expect(readStopAskers(dir("s1"))).toEqual(["alice"]);
    expect(() => readStopAskers(dir("s2"))).toThrow("EISDIR");
    forgetStopAskers(dir("s2"));
  });

  it("keeps who asked before when the disk is full", () => {
    noteStopAsked("guild-1", "alice", "s1");
    mkdirSync(path.join(dir("s1"), "stop-asked.json.tmp"));
    noteStopAsked("guild-1", "bob", "s1");
    expect(readStopAskers(dir("s1"))).toEqual(["alice"]);
  });
});
