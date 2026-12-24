import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fsPromises from "node:fs/promises";
import { noteFailedStart } from "./failed-start.ts";
import { closedSessions, noteStartedHere } from "./recording.ts";
import { keepBringingNotesHome } from "./note-places.ts";
import {
  forgetRemovedClips,
  noteRemovedClips,
  readRemovedClips,
  readSessionPeople,
} from "./removed-clips.ts";
import {
  forgetStopAskers,
  keepStopAskers,
  markEarlierSessionsStopped,
  markStopped,
  noteAsker,
  noteStopAsked,
  readStopAskers,
  readStopTime,
  recordingHadEnded,
  removeStopNotes,
} from "./stop-mark.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

// Until everything the last flush left to do is done.
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

const STOPPED_AT = new Date("2026-12-18T23:02:30.123Z");
let root: string;
const dir = (session: string) => path.join(root, "guild-1", session);
const other = () => path.join(process.env.RECORDINGS_FALLBACK_DIR!, "guild-1", "s1");
// A file is where the folder should be, so nothing can be written there.
function breakFallback(): void {
  const file = path.join(root, "not-a-folder");
  writeFileSync(file, "");
  vi.stubEnv("RECORDINGS_FALLBACK_DIR", file);
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  root = mkdtempSync(path.join(tmpdir(), "libby-stop-mark-"));
  vi.stubEnv("RECORDINGS_DIR", root);
});
afterEach(() => {
  closedSessions.clear();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("a note that the session's own disk refuses", () => {
  beforeEach(() => {
    // Both can't be written, as on a disk that is full or read-only.
    for (const name of ["stopped.json", "stop-asked.json.tmp"]) {
      mkdirSync(path.join(dir("s1"), name), { recursive: true });
    }
  });

  it("ends the recording from the other recordings folder, until it is closed", () => {
    markStopped(dir("s1"), STOPPED_AT);
    expect(readdirSync(other())).toEqual(["stopped.json"]);
    expect(recordingHadEnded(dir("s1"), "run-1")).toMatchObject({ stoppedAt: STOPPED_AT });
    rmSync(path.join(dir("s1"), "stopped.json"), { recursive: true });
    expect(recordingHadEnded(dir("s1"), "run-1")).toMatchObject({ stoppedAt: STOPPED_AT });
    removeStopNotes(dir("s1"));
    expect(existsSync(other())).toBe(false);
    expect(recordingHadEnded(dir("s1"), "run-1")).toBeNull();
  });

  it("also counts for a session that is recorded in the fallback folder", () => {
    const inFallback = other();
    mkdirSync(path.join(inFallback, "stopped.json"), { recursive: true });
    rmSync(dir("s1"), { recursive: true });
    markStopped(inFallback, STOPPED_AT);
    expect(readdirSync(dir("s1"))).toEqual(["stopped.json"]);
    expect(recordingHadEnded(inFallback, "run-1")).toMatchObject({ stoppedAt: STOPPED_AT });
  });

  it("names who asked in the other folder, and forgets them in both", () => {
    expect(noteAsker(dir("s1"), "alice")).toBe(true);
    expect(noteAsker(dir("s1"), "bob")).toBe(true);
    expect(readdirSync(other())).toEqual(["stop-asked.json"]);
    expect(readStopAskers(dir("s1"))).toEqual(["alice", "bob"]);
    // Once its own disk works again, only that one counts.
    rmSync(path.join(dir("s1"), "stop-asked.json.tmp"), { recursive: true });
    keepStopAskers(dir("s1"), ["bob"]);
    expect(readStopAskers(dir("s1"))).toEqual(["bob"]);
    expect(readdirSync(other())).toEqual([]);
    forgetStopAskers(dir("s1"));
    expect(readStopAskers(dir("s1"))).toEqual([]);
    writeFileSync(path.join(other(), "stop-asked.json"), '{"userIds":["alice"]}');
    forgetStopAskers(dir("s1"));
    expect(readStopAskers(dir("s1"))).toEqual([]);
  });

  it("reaches sessions that are only in the fallback folder", () => {
    rmSync(dir("s1"), { recursive: true });
    mkdirSync(other(), { recursive: true });
    expect(noteStopAsked("guild-1", "alice")).toBe(true);
    expect(readStopAskers(other())).toEqual(["alice"]);
    markEarlierSessionsStopped("guild-1");
    expect(recordingHadEnded(other(), "run-1")).not.toBeNull();
  });
});

describe("a note in the other folder, once the session's own takes it again", () => {
  const files = ["stopped.json", "removed-clips.json", "session-people.json"];
  const read = (name: string) => JSON.parse(readFileSync(path.join(dir("s1"), name), "utf8"));
  beforeEach(() => {
    mkdirSync(dir("s1"), { recursive: true });
    noteRemovedClips(dir("s1"), ["c1"], ["al"]);
    chmodSync(dir("s1"), 0o500);
    markStopped(dir("s1"), STOPPED_AT);
    noteRemovedClips(dir("s1"), ["c1", "c2"], ["al", "bo"]);
    expect(readdirSync(other()).toSorted()).toEqual(files.toSorted());
    expect(existsSync(path.join(dir("s1"), "stopped.json"))).toBe(false);
  });
  afterEach(() => {
    vi.useRealTimers();
    chmodSync(dir("s1"), 0o700);
    if (existsSync(other())) chmodSync(other(), 0o700);
  });
  const isHome = () => {
    expect(read("stopped.json")).toEqual({ stoppedAt: STOPPED_AT.toISOString() });
    expect(read("removed-clips.json")).toEqual(["c1", "c2"]);
    expect(read("session-people.json")).toEqual(["al", "bo"]);
    // Nothing depends on the other folder any more.
    chmodSync(other(), 0o000);
    expect(recordingHadEnded(dir("s1"), "run-1")).toMatchObject({ stoppedAt: STOPPED_AT });
    expect(readRemovedClips(dir("s1"))).toEqual(["c1", "c2"]);
  };

  it("is copied there within seconds", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const stopping = new AbortController();
    keepBringingNotesHome(stopping.signal);
    vi.advanceTimersByTime(10_000);
    chmodSync(dir("s1"), 0o700);
    expect(readdirSync(dir("s1"))).not.toContain("stopped.json");
    vi.advanceTimersByTime(10_000);
    stopping.abort();
    isHome();
  });

  it("is copied there when it is read, as after a restart", () => {
    recordingHadEnded(dir("s1"), "run-1");
    chmodSync(dir("s1"), 0o700);
    recordingHadEnded(dir("s1"), "run-1");
    readRemovedClips(dir("s1"));
    readSessionPeople(dir("s1"));
    isHome();
  });

  it("goes from both once the session is closed", () => {
    chmodSync(dir("s1"), 0o700);
    recordingHadEnded(dir("s1"), "run-1");
    removeStopNotes(dir("s1"));
    forgetRemovedClips(dir("s1"));
    expect(readdirSync(dir("s1"))).toEqual([]);
    expect(recordingHadEnded(dir("s1"), "run-1")).toBeNull();
  });

  it("never replaces a whole list with a damaged one", () => {
    chmodSync(dir("s1"), 0o700);
    writeFileSync(path.join(other(), "removed-clips.json"), "[");
    expect(readRemovedClips(dir("s1"))).toBe("damaged");
    expect(read("removed-clips.json")).toEqual(["c1"]);
  });
});

describe("a note whose place is gone, or damaged", () => {
  // As a link to a disk that isn't mounted: nothing can be made there.
  beforeEach(() => symlinkSync(path.join(root, "nowhere", "deep"), path.join(root, "guild-1")));

  it("is the mark of a stop, which goes to the other folder", () => {
    markStopped(dir("s1"), STOPPED_AT);
    expect(readdirSync(other())).toEqual(["stopped.json"]);
    expect(recordingHadEnded(dir("s1"), "run-1")).toMatchObject({ stoppedAt: STOPPED_AT });
  });

  it("is who asked, which goes nowhere", () => {
    expect(noteAsker(dir("s1"), "alice")).toBe(false);
    expect(existsSync(other())).toBe(false);
  });
});

it("waits for the other folder when the session's own takes no notes, and only then", () => {
  for (const place of [dir("s1"), other()]) mkdirSync(place, { recursive: true });
  chmodSync(other(), 0o000);
  try {
    expect(recordingHadEnded(dir("s1"), "run-1")).toBeNull();
    chmodSync(dir("s1"), 0o500);
    expect(() => recordingHadEnded(dir("s1"), "run-1")).toThrow("EACCES");
    chmodSync(dir("s1"), 0o700);
    expect(readdirSync(dir("s1"))).toEqual([]);
  } finally {
    chmodSync(other(), 0o700);
  }
});

it("goes by the good one of two marks", () => {
  for (const place of [dir("s1"), other()]) mkdirSync(place, { recursive: true });
  writeFileSync(path.join(dir("s1"), "stopped.json"), "{");
  writeFileSync(path.join(other(), "stopped.json"), JSON.stringify({ stoppedAt: STOPPED_AT }));
  expect(recordingHadEnded(dir("s1"), "run-1")).toMatchObject({ stoppedAt: STOPPED_AT });
});

// Otherwise a stranger's clip that only the unread list names would be kept.
it("waits for a list of clips to remove that went to the other folder", () => {
  const inTheWay = path.join(dir("s1"), "removed-clips.json.tmp");
  mkdirSync(inTheWay, { recursive: true });
  noteRemovedClips(dir("s1"), ["c1"], ["al"]);
  rmSync(inTheWay, { recursive: true });
  expect(readdirSync(dir("s1"))).toEqual([]);
  chmodSync(other(), 0o000);
  try {
    expect(() => readRemovedClips(dir("s1"))).toThrow("EACCES");
  } finally {
    chmodSync(other(), 0o700);
  }
  expect(readRemovedClips(dir("s1"))).toEqual(["c1"]);
});

it("waits for the session's own list, though the other folder has one", () => {
  mkdirSync(path.join(dir("s1"), "removed-clips.json"), { recursive: true });
  mkdirSync(other(), { recursive: true });
  writeFileSync(path.join(other(), "removed-clips.json"), '["c1"]');
  expect(() => readRemovedClips(dir("s1"))).toThrow("EISDIR");
});

it("counts a list of clips to remove as damaged when one of two is", () => {
  noteRemovedClips(dir("s1"), ["c1"], ["al"]);
  for (const [bad, good] of [
    [dir("s1"), other()],
    [other(), dir("s1")],
  ] as const) {
    for (const place of [bad, good]) mkdirSync(place, { recursive: true });
    writeFileSync(path.join(good, "removed-clips.json"), '["c1"]');
    writeFileSync(path.join(bad, "removed-clips.json"), "[");
    expect(readRemovedClips(dir("s1"))).toBe("damaged");
  }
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

  it("tells how long it lasted when that isn't the end in the database", () => {
    const recordedUntil = new Date(STOPPED_AT.getTime() - 60_000);
    markStopped(dir("s1"), STOPPED_AT, { recordedUntil });
    expect(recordingHadEnded(dir("s1"), "run-1")).toEqual({
      stoppedAt: STOPPED_AT,
      recordedUntil,
      unexplained: false,
      startFailed: false,
    });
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

  it("replaces what a full disk left of an earlier try", () => {
    mkdirSync(dir("s1"), { recursive: true });
    writeFileSync(path.join(dir("s1"), "stopped.json"), "");
    markStopped(dir("s1"), STOPPED_AT);
    expect(recordingHadEnded(dir("s1"), "run-1")).toMatchObject({ stoppedAt: STOPPED_AT });
  });

  it("is flushed to the disk with its directory entry, which nothing waits for", async () => {
    const synced: string[] = [];
    let answer!: () => void;
    const disk = new Promise<void>((resolve) => (answer = resolve));
    vi.mocked(fsPromises.open).mockImplementation(async (file) => {
      await disk;
      const sync = async () => {
        // Those of earlier tests may still be going.
        if (String(file).startsWith(root)) synced.push(String(file));
      };
      return { sync, close: async () => {} } as never;
    });
    markStopped(dir("s1"), STOPPED_AT);
    expect(recordingHadEnded(dir("s1"), "run-1")).toMatchObject({ stoppedAt: STOPPED_AT });
    expect(synced).toEqual([]);
    answer();
    await vi.waitFor(() =>
      expect(synced).toEqual([path.join(dir("s1"), "stopped.json"), dir("s1")]),
    );
  });

  it("is flushed again on a later try, also when the disk refused the first flush", async () => {
    const rejected = vi.fn();
    process.on("unhandledRejection", rejected);
    const opened: string[] = [];
    let fails = true;
    vi.mocked(fsPromises.open).mockImplementation(async (file) => {
      const ours = String(file).startsWith(root);
      if (ours) opened.push(path.basename(String(file)));
      const sync = async () => {
        if (ours && fails) throw new Error("EIO");
      };
      return { sync, close: async () => {} } as never;
    });
    try {
      markStopped(dir("s1"), STOPPED_AT);
      await settled();
      expect(opened).toEqual(["stopped.json"]);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("could not flush"),
        expect.any(Error),
      );
      fails = false;
      for (const times of [1, 2]) {
        markStopped(dir("s1"), STOPPED_AT);
        await settled();
        expect(opened.slice(1)).toHaveLength(2 * times);
      }
      expect(opened.slice(-2)).toEqual(["stopped.json", "s1"]);
      expect(rejected).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", rejected);
    }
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
    const failure = () => ({
      guildId: "guild-1",
      sessionId: "s1",
      runId: "run-1",
      sessionDir: dir("s1"),
    });

    it.each(['{"runId":"run-1"}', "{"])("says that the start failed: %s", (text) => {
      failedStart(text);
      expect(recordingHadEnded(dir("s1"), "run-1")).toEqual(failed);
    });

    it("has people told when the restart itself cut the start short", () => {
      noteFailedStart(failure(), "underway");
      expect(recordingHadEnded(dir("s1"), "run-1")).toEqual({
        stoppedAt: null,
        unexplained: true,
        startFailed: true,
      });
      noteFailedStart(failure());
      expect(recordingHadEnded(dir("s1"), "run-1")).toMatchObject({ unexplained: false });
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

    it("leaves the time of the stop to be read by itself", () => {
      markStopped(dir("s1"), STOPPED_AT);
      failedStart('{"runId":"run-1"}');
      expect(recordingHadEnded(dir("s1"), "run-1")).toEqual(failed);
      expect(readStopTime(dir("s1"))).toEqual(STOPPED_AT);
    });

    it("knows no time when nobody stopped it, or the disk fails to say", () => {
      expect(readStopTime(dir("s1"))).toBeNull();
      mkdirSync(path.join(dir("s1"), "stopped.json"), { recursive: true });
      expect(readStopTime(dir("s1"))).toBeNull();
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
    for (const text of ["{", "null", "[]", '{"userIds":5}', '{"userIds":[5]}']) {
      writeFileSync(path.join(dir("s1"), "stop-asked.json"), text);
      expect(readStopAskers(dir("s1"))).toEqual([]);
    }
    mkdirSync(path.join(dir("s2"), "stop-asked.json"));
    noteStopAsked("guild-1", "alice");
    expect(readStopAskers(dir("s1"))).toEqual(["alice"]);
    expect(() => readStopAskers(dir("s2"))).toThrow("EISDIR");
    forgetStopAskers(dir("s2"));
  });

  it("leaves out sessions known to be closed, whose directories are still there", () => {
    removeStopNotes(dir("s1"));
    noteStopAsked("guild-1", "alice");
    markEarlierSessionsStopped("guild-1");
    expect(readStopAskers(dir("s1"))).toEqual([]);
    expect(recordingHadEnded(dir("s1"), "run-1")).toBeNull();
    expect(readStopAskers(dir("s2"))).toEqual(["alice"]);
  });

  it("says whether a request is on the disk", () => {
    expect(noteStopAsked("guild-9", "alice")).toBe(false);
    expect(noteStopAsked("guild-1", "alice")).toBe(true);
    expect(noteStopAsked("guild-1", "alice", "another")).toBe(false);
    expect(noteAsker(dir("s1"), "alice")).toBe(true);
    mkdirSync(path.join(dir("s1"), "stop-asked.json.tmp"));
    breakFallback();
    expect(noteAsker(dir("s1"), "alice")).toBe(true);
    expect(noteAsker(dir("s1"), "bob")).toBe(false);
  });

  it("forgets those who may not, and keeps whoever still waits for an answer", () => {
    for (const userId of ["alice", "bob"]) noteAsker(dir("s1"), userId);
    keepStopAskers(dir("s1"), ["bob"]);
    expect(readStopAskers(dir("s1"))).toEqual(["bob"]);
    keepStopAskers(dir("s1"), []);
    expect(readdirSync(dir("s1"))).toEqual([]);
  });

  it("flushes a request once at a time, without bringing back or undoing anything", async () => {
    const waiting: { file: string; answer: () => void }[] = [];
    vi.mocked(fsPromises.open).mockImplementation(async (file) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      const ours = String(file).startsWith(root);
      if (ours) waiting.push({ file: path.basename(String(file)), answer: resolve });
      return { sync: () => (ours ? promise : null), close: async () => {} } as never;
    });
    const answerNext = async () => {
      await vi.waitFor(() => expect(waiting).not.toEqual([]));
      const { file, answer } = waiting.shift()!;
      answer();
      return file;
    };
    for (const userId of ["alice", "bob", "carol"]) noteAsker(dir("s1"), userId);
    keepStopAskers(dir("s1"), ["bob"]);
    expect(readStopAskers(dir("s1"))).toEqual(["bob"]);
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    expect(await answerNext()).toBe("stop-asked.json");
    expect(await answerNext()).toBe("s1");
    expect(readStopAskers(dir("s1"))).toEqual(["bob"]);
    // Once more for all that came meanwhile.
    expect(await answerNext()).toBe("stop-asked.json");
    keepStopAskers(dir("s1"), []);
    expect(await answerNext()).toBe("s1");
    await new Promise((resolve) => setImmediate(resolve));
    expect(waiting).toEqual([]);
    expect(readdirSync(dir("s1"))).toEqual([]);
  });

  it("keeps who asked before when the disk is full", () => {
    noteStopAsked("guild-1", "alice", "s1");
    mkdirSync(path.join(dir("s1"), "stop-asked.json.tmp"));
    breakFallback();
    noteStopAsked("guild-1", "bob", "s1");
    expect(readStopAskers(dir("s1"))).toEqual(["alice"]);
  });
});
