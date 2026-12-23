import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetFolderMadeAgain,
  isClipFolderMissing,
  findRecordingsDisk,
  makeClipFile,
  makeClipFolder,
  nameRecordingsDisk,
  warnAboutMissingFolders,
} from "./clip-folder.ts";

const said = () => vi.mocked(console.error).mock.calls.length;

let root: string;
let sessionDir: string;
const BEFORE = new Date("2026-01-01T00:00:00Z");
const later = () => new Date(Date.now() + 1_000);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  root = mkdtempSync(path.join(tmpdir(), "libby-clip-folder-"));
  sessionDir = path.join(root, "guild-1", "session-1");
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe("isClipFolderMissing", () => {
  it("is true without the folder, also when something else made the session's directory", () => {
    expect(isClipFolderMissing(sessionDir, BEFORE)).toBe(true);
    mkdirSync(sessionDir, { recursive: true });
    expect(isClipFolderMissing(sessionDir, BEFORE)).toBe(true);
    makeClipFolder(sessionDir, false);
    expect(isClipFolderMissing(sessionDir, BEFORE)).toBe(false);
  });

  it("stays true for earlier clips once a session that goes on made it again", () => {
    makeClipFolder(sessionDir, true);
    expect(isClipFolderMissing(sessionDir, BEFORE)).toBe(true);
    expect(isClipFolderMissing(sessionDir)).toBe(true);
    expect(isClipFolderMissing(sessionDir, later())).toBe(false);
    // Another restart finds it there.
    makeClipFolder(sessionDir, true);
    expect(isClipFolderMissing(sessionDir, BEFORE)).toBe(true);

    forgetFolderMadeAgain(sessionDir);
    expect(isClipFolderMissing(sessionDir, BEFORE)).toBe(false);
  });

  it("is false for a session that goes on in the folder it had", () => {
    makeClipFolder(sessionDir, false);
    makeClipFolder(sessionDir, true);
    expect(isClipFolderMissing(sessionDir, BEFORE)).toBe(false);
  });

  it("counts for every clip when the note of it is damaged", () => {
    makeClipFolder(sessionDir, true);
    writeFileSync(path.join(sessionDir, "folder-made-again.json"), "{");
    expect(isClipFolderMissing(sessionDir, later())).toBe(true);
  });

  it("is noted before the folder is made, so that a crash in between loses nothing", () => {
    mkdirSync(sessionDir, { recursive: true });
    // Something that keeps the folder from being made.
    writeFileSync(path.join(sessionDir, "clips"), "");
    expect(() => makeClipFolder(sessionDir, true)).toThrow();
    rmSync(path.join(sessionDir, "clips"));
    mkdirSync(path.join(sessionDir, "clips"));
    expect(isClipFolderMissing(sessionDir, BEFORE)).toBe(true);
  });

  it("says once in the log that the folder is missing, and again the next time it goes", () => {
    isClipFolderMissing(sessionDir, BEFORE);
    isClipFolderMissing(sessionDir, BEFORE);
    expect(said()).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(sessionDir));

    makeClipFolder(sessionDir, false);
    isClipFolderMissing(sessionDir, BEFORE);
    rmSync(sessionDir, { recursive: true });
    isClipFolderMissing(sessionDir, BEFORE);
    expect(said()).toBe(2);
  });
});

describe("the disk with the recordings", () => {
  it("is another one, or missing, whatever folders Libby makes there", () => {
    const disk = nameRecordingsDisk(root);
    expect(disk).toEqual(expect.any(String));
    expect(nameRecordingsDisk(root)).toBe(disk);
    makeClipFolder(sessionDir, false);
    expect(findRecordingsDisk(sessionDir, disk)).toBe("there");

    // An empty mount point, where the session goes on and another one starts.
    rmSync(root, { recursive: true });
    expect(findRecordingsDisk(sessionDir, disk)).toBe("missing");
    makeClipFolder(sessionDir, true);
    expect(findRecordingsDisk(sessionDir, disk)).toBe("missing");
    expect(nameRecordingsDisk(root)).not.toBe(disk);
    expect(findRecordingsDisk(sessionDir, disk)).toBe("missing");
  });

  it("isn't known to be there for a session that doesn't say which it was", () => {
    expect(findRecordingsDisk(sessionDir, null)).toBe("missing");
    mkdirSync(path.dirname(sessionDir));
    expect(findRecordingsDisk(sessionDir, null)).toBe("unknown");
  });

  it("gets a new name when its own is damaged, and none when it refuses", () => {
    // The database takes no longer id, and /start must not fail for it.
    const long = "a".repeat(40);
    for (const damaged of ["", "{", "null", "[]", '"x"', '{"id":7}', `{"id":"${long}"}`]) {
      writeFileSync(path.join(root, "recordings-disk.json"), damaged);
      expect(findRecordingsDisk(sessionDir, long)).toBe("missing");
      const disk = nameRecordingsDisk(root);
      expect(disk).toMatch(/^[0-9a-f-]{36}$/);
      expect(nameRecordingsDisk(root)).toBe(disk);
    }
    // Not a folder at all.
    expect(nameRecordingsDisk(path.join(root, "recordings-disk.json"))).toBeNull();
  });
});

it("makes a clip's file, and leaves one the encoder made first", () => {
  const file = path.join(root, "clip.ogg");
  makeClipFile(file);
  expect(readFileSync(file, "utf8")).toBe("");
  writeFileSync(file, "audio");
  makeClipFile(file);
  expect(readFileSync(file, "utf8")).toBe("audio");
  expect(said()).toBe(0);
  makeClipFile(path.join(root, "missing", "clip.ogg"));
  expect(said()).toBe(1);
});

it("names the open sessions whose folders are missing at startup", () => {
  makeClipFolder(sessionDir, false);
  warnAboutMissingFolders([]);
  warnAboutMissingFolders([sessionDir]);
  expect(said()).toBe(0);

  const gone = path.join(root, "guild-1", "gone");
  warnAboutMissingFolders([sessionDir, gone]);
  expect(console.error).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/2 open session\(s\) here, but the folders of 1 are missing: .*gone\. /),
  );
});
