import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSilent } from "./disk.ts";
import { pickRecordingsDir } from "./folder-choice.ts";
import { keepBringingNotesHome } from "./note-places.ts";
import { forgetRemovedClips, noteRemovedClips, readRemovedClips } from "./removed-clips.ts";
import { markStopped, recordingHadEnded, removeStopNotes } from "./stop-mark.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, statfs: vi.fn(actual.statfs), open: vi.fn(actual.open) };
});
const { open, statfs } = await vi.importActual<typeof fsp>("node:fs/promises");

const STOPPED_AT = new Date("2026-12-18T23:02:30.123Z");
const LATER = new Date("2026-12-18T23:10:00.000Z");

let base: string;
let usual: string;
let fallback: string;
let sessions: string[];
let stopping: AbortController;
const home = (session: string) => path.join(usual, "guild-1", session);
const away = (session: string) => path.join(fallback, "guild-1", session);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  base = fs.mkdtempSync(path.join(tmpdir(), "note-places-"));
  usual = path.join(base, "usual");
  fallback = path.join(base, "fallback");
  vi.stubEnv("RECORDINGS_DIR", usual);
  vi.stubEnv("RECORDINGS_FALLBACK_DIR", fallback);
  sessions = ["s1", "s2", "s3"];
  for (const session of sessions) fs.mkdirSync(home(session), { recursive: true });
  stopping = new AbortController();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  keepBringingNotesHome(stopping.signal);
});
afterEach(() => {
  stopping.abort();
  vi.useRealTimers();
  vi.mocked(fsp.open).mockReset().mockImplementation(open);
  vi.mocked(fsp.statfs).mockReset().mockImplementation(statfs);
  for (const dir of [usual, fallback, ...sessions.map(home)]) {
    if (fs.existsSync(dir)) fs.chmodSync(dir, 0o700);
  }
  // This process remembers what it wrote elsewhere.
  for (const session of sessions) {
    removeStopNotes(home(session));
    forgetRemovedClips(home(session));
  }
  vi.unstubAllEnvs();
  fs.rmSync(base, { recursive: true, force: true });
});

const next = () => vi.advanceTimersByTime(10_000);
const pause = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));
const round = () => (next(), pause());

type Handle = Awaited<ReturnType<typeof open>>;
// What happens to the file that a copy is made in, in RECORDINGS_DIR.
const copying = (change: (file: Handle) => void) =>
  vi.mocked(fsp.open).mockImplementation(async (...args) => {
    const file = await open(...args);
    if (isCopy(args[0])) change(file);
    return file;
  });
const isCopy = (file: unknown) => String(file).startsWith(usual) && String(file).endsWith(".tmp");
const triedAtHome = () => vi.mocked(fsp.open).mock.calls.filter(([file]) => isCopy(file)).length;
// It takes the names of files, but nothing in them.
const fill = () =>
  copying((file) => {
    file.writeFile = async () => {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    };
  });
const works = () => vi.mocked(fsp.open).mockImplementation(open);

describe("bringing notes home", () => {
  const stopFile = (session: string) => path.join(home(session), "stopped.json");
  const areHome = () =>
    sessions.filter((session) => {
      if (!fs.existsSync(stopFile(session))) return false;
      return fs.readFileSync(stopFile(session), "utf8").includes(STOPPED_AT.toISOString());
    });
  const allFiles = () => sessions.flatMap((session) => fs.readdirSync(home(session)));

  // The stops of all three, noted while only the other folder took them.
  const stopAway = () => {
    for (const session of sessions) fs.chmodSync(home(session), 0o500);
    for (const session of sessions) markStopped(home(session), STOPPED_AT);
    for (const session of sessions) fs.chmodSync(home(session), 0o700);
  };

  it("touches a folder only once it is known that its disk answers", async () => {
    stopAway();
    const disk = Promise.withResolvers<never>();
    vi.mocked(fsp.statfs).mockImplementation(((dir: string) =>
      dir === usual ? disk.promise : statfs(dir)) as never);
    await round();
    expect(triedAtHome()).toBe(0);
    await vi.waitFor(() => expect(isSilent(usual)).toBe(true), 5_000);
    await round();
    expect([triedAtHome(), areHome()]).toEqual([0, []]);
    disk.reject(new Error("EIO"));
    await vi.waitFor(() => expect(isSilent(usual)).toBe(false));
    await round();
    expect(areHome()).toEqual(sessions);
  }, 15_000);

  it("looks again after the flush, which may have hung", async () => {
    stopAway();
    const flushed = Promise.withResolvers<void>();
    copying((file) => (file.sync = () => flushed.promise));
    await round();
    expect(triedAtHome()).toBe(1);
    const disk = Promise.withResolvers<never>();
    vi.mocked(fsp.statfs).mockReturnValue(disk.promise);
    flushed.resolve();
    await pause();
    expect(areHome()).toEqual([]);
    disk.reject(new Error("EIO"));
    vi.mocked(fsp.statfs).mockImplementation(statfs);
    await vi.waitFor(() => expect(areHome()).toEqual(sessions));
  });

  it("tries a full disk once in each round, and leaves nothing there", async () => {
    stopAway();
    fill();
    await round();
    expect(triedAtHome()).toBe(1);
    await round();
    expect(triedAtHome()).toBe(2);
    expect(allFiles()).toEqual([]);
    works();
    await round();
    expect(areHome()).toEqual(sessions);
    expect(allFiles()).toHaveLength(3);
  });

  it("has one round at a time, however long a flush takes", async () => {
    stopAway();
    const flushed = Promise.withResolvers<void>();
    copying((file) => (file.sync = () => flushed.promise));
    for (let n = 0; n < 3; n++) await round();
    expect(triedAtHome()).toBe(1);
    // Nobody else has looked at the two disks meanwhile.
    expect(vi.mocked(fsp.statfs).mock.calls.length).toBe(2);
    // Not before the disk has it.
    expect(areHome()).toEqual([]);
    flushed.resolve();
    await pause();
    expect(areHome()).toEqual(sessions);
  });

  it("doesn't let one that can't go home hold up the others", async () => {
    stopAway();
    fs.chmodSync(home("s1"), 0o500);
    await round();
    await round();
    expect(areHome()).toEqual(["s2", "s3"]);
  });

  it("doesn't bring back a note that was removed meanwhile", async () => {
    stopAway();
    const flushed = Promise.withResolvers<void>();
    copying((file) => (file.sync = () => flushed.promise));
    await round();
    for (const session of sessions) removeStopNotes(home(session));
    flushed.resolve();
    await pause();
    await round();
    expect(allFiles()).toEqual([]);
  });

  it("keeps what a list at home got meanwhile", async () => {
    fs.chmodSync(home("s1"), 0o500);
    noteRemovedClips(home("s1"), ["c1"], []);
    fs.chmodSync(home("s1"), 0o700);
    const flushed = Promise.withResolvers<void>();
    copying((file) => (file.sync = () => flushed.promise));
    await round();
    noteRemovedClips(home("s1"), ["c2"], []);
    flushed.resolve();
    await pause();
    expect(fs.readdirSync(home("s1")).filter((file) => file.endsWith(".tmp"))).toEqual([]);
    await round();
    fs.rmSync(away("s1"), { recursive: true });
    expect(readRemovedClips(home("s1"))).toEqual(["c2", "c1"]);
  });

  it("doesn't look at the disks for nothing", async () => {
    await round();
    expect(fsp.statfs).not.toHaveBeenCalled();
  });
});

const put = (dir: string, name: string, text: string) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
};
const mark = (at: Date) => JSON.stringify({ stoppedAt: at.toISOString() });

// Each goes home once it was read, as after a restart.
describe("a note that is in both folders", () => {
  const atHome = (name: string) => fs.readFileSync(path.join(home("s1"), name), "utf8");

  it.each([
    ["stays at home when it is a good mark of a stop", mark(STOPPED_AT), mark(STOPPED_AT)],
    ["is replaced at home when it is a damaged one", "", mark(LATER)],
  ])("%s", async (_what, before, after) => {
    put(home("s1"), "stopped.json", before);
    put(away("s1"), "stopped.json", mark(LATER));
    expect(recordingHadEnded(home("s1"), "run-1")).not.toBeNull();
    await round();
    expect(atHome("stopped.json")).toBe(after);
  });

  it.each([
    ["is one list when both are whole", '["c1","c2"]', '["c2","c3"]', '["c1","c2","c3"]'],
    ["stays a damaged list", '["c1"', '["c2"]', '["c1"'],
    ["stays a whole list when the other is damaged", '["c1"]', '["c2"', '["c1"]'],
    ["is a damaged list when there was none at home", null, '["c2"', '["c2"'],
  ])("%s", async (_what, before, other, after) => {
    if (before !== null) put(home("s1"), "removed-clips.json", before);
    put(away("s1"), "removed-clips.json", other);
    const whole = before?.endsWith("]") && other.endsWith("]");
    const says = whole ? ["c1", "c2", "c3"] : "damaged";
    expect(readRemovedClips(home("s1"))).toEqual(says);
    await round();
    expect(atHome("removed-clips.json")).toBe(after);
    expect(readRemovedClips(home("s1"))).toEqual(says);
  });

  it("stays as it is at home while that one can't be read", async () => {
    const file = path.join(home("s1"), "stopped.json");
    put(home("s1"), "stopped.json", mark(STOPPED_AT));
    put(away("s1"), "stopped.json", mark(LATER));
    fs.chmodSync(file, 0o000);
    recordingHadEnded(home("s1"), "run-1");
    await round();
    fs.chmodSync(file, 0o600);
    expect(atHome("stopped.json")).toBe(mark(STOPPED_AT));
  });
});

describe("the file that says which folders are in use", () => {
  const file = () => path.join(usual, "recordings-dirs.json");

  it("is made with the first note there, and never replaced then", () => {
    const there = path.join(fallback, "recordings-dirs.json");
    fs.chmodSync(home("s1"), 0o500);
    markStopped(home("s1"), STOPPED_AT);
    expect(JSON.parse(fs.readFileSync(there, "utf8"))).toEqual([usual, fallback]);
    fs.writeFileSync(there, '["/before"]');
    fs.chmodSync(home("s2"), 0o500);
    markStopped(home("s2"), STOPPED_AT);
    expect(fs.readFileSync(there, "utf8")).toBe('["/before"]');
  });

  it("is made when a recording begins there, and never replaced then", async () => {
    await pickRecordingsDir("guild-1");
    expect(JSON.parse(fs.readFileSync(file(), "utf8"))).toEqual([usual, fallback]);
    fs.writeFileSync(file(), '["/before"]');
    await pickRecordingsDir("guild-1");
    expect(fs.readFileSync(file(), "utf8")).toBe('["/before"]');
  });

  it("keeps nobody from recording when it can't be made", async () => {
    fs.chmodSync(usual, 0o500);
    expect(await pickRecordingsDir("guild-1")).toBe(usual);
    expect(fs.existsSync(file())).toBe(false);
    expect(vi.mocked(console.error).mock.calls.flat().join()).toContain(
      "could not note the recordings folders",
    );
  });
});
