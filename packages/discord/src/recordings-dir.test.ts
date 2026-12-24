import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fallbackDir,
  findRecordingsDir,
  MIN_FALLBACK_BYTES,
  NoRecordingsDirError,
  otherSessionDir,
  pickRecordingsDir,
  PROBE_LIMIT_MS,
  recordingsDir,
  recordingsDirs,
} from "./recordings-dir.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open), statfs: vi.fn(actual.statfs) };
});

const lock = async (dir: string) => {
  await mkdir(dir, { recursive: true });
  await chmod(dir, 0o500);
};
const session = (root: string) => path.join(root, "guild-1", "s1");

describe("recordingsDir", () => {
  it("uses RECORDINGS_DIR when it is set", () => {
    expect(recordingsDir({ RECORDINGS_DIR: "/var/lib/rainbot/recordings" })).toBe(
      "/var/lib/rainbot/recordings",
    );
  });

  it("defaults to the system temp directory", () => {
    expect(recordingsDir({})).toBe(path.join(tmpdir(), "rainbot"));
    expect(fallbackDir({})).toBe(path.join(tmpdir(), "rainbot-fallback"));
  });

  it("is one place when both are the same", () => {
    expect(recordingsDirs({ RECORDINGS_DIR: "/a/b", RECORDINGS_FALLBACK_DIR: "/a/b/" })).toEqual([
      "/a/b",
    ]);
  });
});

describe("the place for a new recording", () => {
  let base: string;
  let usual: string;
  let fallback: string;

  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    base = await mkdtemp(path.join(tmpdir(), "recordings-dir-"));
    usual = path.join(base, "usual");
    fallback = path.join(base, "fallback");
    vi.stubEnv("RECORDINGS_DIR", usual);
    vi.stubEnv("RECORDINGS_FALLBACK_DIR", fallback);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.mocked(fs.open).mockClear();
    await chmod(usual, 0o700).catch(() => {});
    await chmod(fallback, 0o700).catch(() => {});
    await rm(base, { recursive: true, force: true });
  });

  it("is RECORDINGS_DIR, where nothing is left of the check", async () => {
    expect(await pickRecordingsDir("guild-1")).toBe(usual);
    expect(await readdir(path.join(usual, "guild-1"))).toEqual([]);
    expect(await readdir(base)).toEqual(["usual"]);
  });

  it("is the same for two who ask at once, in the order they asked", async () => {
    const order: string[] = [];
    const ask = async (who: string) => {
      const dir = await pickRecordingsDir("guild-1");
      order.push(who);
      return dir;
    };
    expect(await Promise.all([ask("first"), ask("second")])).toEqual([usual, usual]);
    expect(order).toEqual(["first", "second"]);
    expect(fs.open).toHaveBeenCalledOnce();

    vi.mocked(fs.open).mockRejectedValueOnce(new Error("EIO"));
    expect(await Promise.all([ask("third"), ask("fourth")])).toEqual([usual, usual]);
    expect(order.slice(2)).toEqual(["third", "fourth"]);
  });

  it("isn't another one after a single failed write", async () => {
    vi.mocked(fs.open).mockRejectedValueOnce(new Error("EIO"));
    expect(await pickRecordingsDir("guild-1")).toBe(usual);
    expect(fs.open).toHaveBeenCalledTimes(2);
  });

  it("is the fallback while RECORDINGS_DIR can't take a file, and no longer", async () => {
    await lock(usual);
    expect(await pickRecordingsDir("guild-1")).toBe(fallback);
    await chmod(usual, 0o700);
    expect(await pickRecordingsDir("guild-1")).toBe(usual);
  });

  it("is the fallback when only the server's own folder can't take one", async () => {
    await lock(path.join(usual, "guild-1"));
    expect(await pickRecordingsDir("guild-1")).toBe(fallback);
    expect(await pickRecordingsDir("guild-2")).toBe(usual);
    await chmod(path.join(usual, "guild-1"), 0o700);
  });

  it("is none when neither can, or the fallback is nearly full", async () => {
    await lock(usual);
    vi.mocked(fs.statfs).mockResolvedValueOnce({
      bavail: MIN_FALLBACK_BYTES / 4096 - 1,
      bsize: 4096,
    } as never);
    expect(await findRecordingsDir()).toBeNull();
    await lock(fallback);
    await expect(pickRecordingsDir("guild-1")).rejects.toThrow(NoRecordingsDirError);
  });

  it("doesn't wait for a disk that hangs, nor writes there again meanwhile", async () => {
    const disk = Promise.withResolvers<never>();
    vi.mocked(fs.open).mockImplementationOnce(() => disk.promise);
    const began = performance.now();
    expect(await pickRecordingsDir("guild-1")).toBe(fallback);
    expect(performance.now() - began).toBeLessThan(PROBE_LIMIT_MS + 2_000);

    const calls = () =>
      vi.mocked(fs.open).mock.calls.filter(([file]) => String(file).startsWith(usual)).length;
    expect(calls()).toBe(1);
    expect(await pickRecordingsDir("guild-1")).toBe(fallback);
    expect(calls()).toBe(1);

    disk.reject(new Error("EIO"));
    await vi.waitFor(async () => expect(await pickRecordingsDir("guild-1")).toBe(usual));
  }, 15_000);

  it("knows the same session's directory in the other place, and no other's", () => {
    expect(otherSessionDir(session(usual))).toBe(session(fallback));
    expect(otherSessionDir(session(fallback))).toBe(session(usual));
    expect(otherSessionDir(session(path.join(base, "else")))).toBeNull();
    vi.stubEnv("RECORDINGS_FALLBACK_DIR", usual);
    expect(otherSessionDir(session(usual))).toBeNull();
  });
});
