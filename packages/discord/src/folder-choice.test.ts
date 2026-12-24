import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ask as askDisk, isSilent, lookAtDisks, rmSync, SilentDiskError } from "./disk.ts";
import {
  findRecordingsDir,
  FREE_AGAIN_BYTES,
  MIN_FREE_BYTES,
  NoRecordingsDirError,
  pickRecordingsDir,
  prepareRecordingsDirs,
  WRITE_LIMIT_MS,
} from "./folder-choice.ts";
import { recordingsDirs } from "./recordings-dir.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { open, statfs, lstat } = actual;
  const mocks = { stat: vi.fn(actual.stat) };
  return { ...actual, ...mocks, open: vi.fn(open), statfs: vi.fn(statfs), lstat: vi.fn(lstat) };
});
const { chmod, lstat, mkdir, mkdtemp, open, readdir, rm, stat, statfs, symlink } =
  await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

const lock = async (dir: string) => {
  await mkdir(dir, { recursive: true });
  await chmod(dir, 0o500);
};

// What statfs says next.
const free = (...bytes: number[]) => {
  for (const one of bytes) {
    vi.mocked(fs.statfs).mockResolvedValueOnce({ bavail: one / 4096, bsize: 4096 } as never);
  }
};

// Megabytes below what is enough, in RECORDINGS_DIR and then in the fallback.
const left = (...missing: number[]) => {
  for (const mb of missing) {
    vi.mocked(fs.statfs).mockResolvedValueOnce({
      bavail: MIN_FREE_BYTES / 4096 - mb * 256,
      bsize: 4096,
    } as never);
  }
};

const rights = async (dir: string) => (await stat(dir)).mode & 0o7777;
const warnedOfOthers = () =>
  vi
    .mocked(console.error)
    .mock.calls.map(([line]) => String(line))
    .filter((line) => /other users of this computer/.test(line));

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
    vi.mocked(fs.open).mockReset().mockImplementation(open);
    vi.mocked(fs.stat).mockReset().mockImplementation(stat);
    vi.mocked(fs.lstat).mockReset().mockImplementation(lstat);
    vi.mocked(fs.statfs).mockReset().mockImplementation(statfs);
    await chmod(path.join(usual, "guild-1"), 0o700).catch(() => {});
    await chmod(usual, 0o700).catch(() => {});
    await chmod(fallback, 0o700).catch(() => {});
    // A test of a folder that was given up on may still be under way.
    await rm(base, { recursive: true, force: true, maxRetries: 10 });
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

  it("goes to whoever asked first, however long each look at the folder takes", async () => {
    await mkdir(fallback);
    // The first look is the slowest.
    vi.mocked(fs.lstat).mockImplementationOnce(async (file) => {
      await sleep(300);
      return lstat(file as string) as never;
    });
    const order: string[] = [];
    const ask = async (who: string) => {
      await pickRecordingsDir("guild-1");
      order.push(who);
    };
    await Promise.all([ask("first"), ask("second")]);
    expect(order).toEqual(["first", "second"]);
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
    left(1);
    expect(await findRecordingsDir()).toBeNull();
    await lock(fallback);
    await expect(pickRecordingsDir("guild-1")).rejects.toThrow(NoRecordingsDirError);
  });

  it("is the one with room when RECORDINGS_DIR is nearly full, and that one when none has any", async () => {
    left(1, 0);
    expect(await findRecordingsDir()).toBe(fallback);
    left(1, 1);
    expect(await findRecordingsDir()).toBe(usual);
    left(1, 0);
    await lock(fallback);
    expect(await findRecordingsDir()).toBe(usual);
  });

  it("doesn't wait for a disk that hangs, nor writes there again meanwhile", async () => {
    const disk = Promise.withResolvers<never>();
    vi.mocked(fs.open).mockImplementationOnce(() => disk.promise);
    const began = performance.now();
    expect(await pickRecordingsDir("guild-1")).toBe(fallback);
    expect(performance.now() - began).toBeLessThan(WRITE_LIMIT_MS + 2_000);

    const calls = () =>
      vi.mocked(fs.open).mock.calls.filter(([file]) => String(file).startsWith(usual)).length;
    expect(calls()).toBe(1);
    expect(await pickRecordingsDir("guild-1")).toBe(fallback);
    expect(calls()).toBe(1);

    disk.reject(new Error("EIO"));
    await vi.waitFor(async () => expect(await pickRecordingsDir("guild-1")).toBe(usual));
  }, 15_000);

  it("is tested by one write in each folder, however many servers ask", async () => {
    const disk = Promise.withResolvers<never>();
    const inUsual = () =>
      vi.mocked(fs.open).mock.calls.filter(([file]) => String(file).startsWith(usual));
    vi.mocked(fs.open).mockImplementation((...args) =>
      String(args[0]).startsWith(usual) ? disk.promise : open(...args),
    );
    const asked = Array.from({ length: 6 }, (_, i) => pickRecordingsDir(`guild-${i}`));
    expect(new Set(await Promise.all(asked))).toEqual(new Set([fallback]));
    expect(inUsual()).toHaveLength(1);
    disk.reject(new Error("EIO"));
  }, 15_000);

  it("is found while every other place for a call is taken, with how much room is left", async () => {
    const reading = Promise.withResolvers<void>();
    // As by clips that are read for uploads.
    const reads = Array.from({ length: 8 }, () => askDisk(usual, () => reading.promise));
    const began = performance.now();
    expect(await pickRecordingsDir("guild-1")).toBe(usual);
    left(1, 0);
    expect(await pickRecordingsDir("guild-1")).toBe(fallback);
    expect(performance.now() - began).toBeLessThan(WRITE_LIMIT_MS);
    reading.resolve();
    await Promise.all(reads);
  });

  it.each([
    ["RECORDINGS_DIR", "usual"],
    ["the fallback folder", "fallback"],
  ])(
    "comes only once it is known that the disk of %s hangs, so that no call on it stops her",
    async (_what, which) => {
      const hangs = which === "usual" ? usual : fallback;
      await mkdir(hangs);
      if (which === "fallback") await lock(usual);
      const disk = Promise.withResolvers<never>();
      const isThere = (file: unknown) => String(file).startsWith(hangs);
      vi.mocked(fs.open).mockImplementation((...args) =>
        isThere(args[0]) ? disk.promise : open(...args),
      );
      vi.mocked(fs.statfs).mockImplementation(((dir: string) =>
        isThere(dir) ? disk.promise : statfs(dir)) as never);
      const picked = pickRecordingsDir("guild-1").catch((error: unknown) => error);
      const known = vi.waitFor(() => expect(isSilent(hangs)).toBe(true), 8_000);
      if (which === "usual") {
        expect(await picked).toBe(fallback);
        expect(isSilent(hangs)).toBe(true);
        expect(() => rmSync(path.join(hangs, "note.json.tmp"), { force: true })).toThrow(
          SilentDiskError,
        );
      }
      await known;
      disk.reject(new Error("EIO"));
      await vi.waitFor(() => expect(isSilent(hangs)).toBe(false));
      await picked;
    },
    60_000,
  );

  it("is one whose disk didn't answer, once it does", async () => {
    await lock(fallback);
    const disk = Promise.withResolvers<void>();
    await lookAtDisks((root) => (root === usual ? disk.promise : Promise.resolve()));
    const picked = pickRecordingsDir("guild-1");
    await sleep(1_000);
    expect(vi.mocked(fs.open).mock.calls.filter(([f]) => String(f).startsWith(usual))).toEqual([]);
    disk.resolve();
    expect(await picked).toBe(usual);
  }, 15_000);

  it("is RECORDINGS_DIR again only once that has twice as much room", async () => {
    free(MIN_FREE_BYTES);
    expect(await findRecordingsDir()).toBe(usual);
    free(MIN_FREE_BYTES - 4096, MIN_FREE_BYTES);
    expect(await findRecordingsDir()).toBe(fallback);
    free(FREE_AGAIN_BYTES - 4096, MIN_FREE_BYTES);
    expect(await findRecordingsDir()).toBe(fallback);
    free(FREE_AGAIN_BYTES);
    expect(await findRecordingsDir()).toBe(usual);
    free(MIN_FREE_BYTES);
    expect(await findRecordingsDir()).toBe(usual);
    // The failures page and docs/deployment.md say so.
    expect([MIN_FREE_BYTES, FREE_AGAIN_BYTES].map((bytes) => bytes / 2 ** 20)).toEqual([100, 200]);
  });

  it("keeps the fallback folder to herself", async () => {
    await lock(usual);
    await pickRecordingsDir("guild-1");
    expect((await stat(fallback)).mode & 0o777).toBe(0o700);
  });

  // Only root can give a folder to somebody else, so what the disk says is made up.
  const stranger = (file: string) =>
    vi.mocked(fs.lstat).mockImplementation(async (asked) => {
      const real = await lstat(asked as string);
      return Object.assign(real, String(asked) === file && { uid: 4242 }) as never;
    });

  it.each(["folder", "link"])("isn't a %s that someone else put there", async (what) => {
    await chmod(base, 0o777);
    const target = path.join(base, "target");
    await mkdir(target);
    await (what === "link" ? symlink(target, fallback) : mkdir(fallback));
    stranger(fallback);
    expect(await pickRecordingsDir("guild-1")).toBe(usual);
    await lock(path.join(usual, "guild-1"));
    await expect(pickRecordingsDir("guild-1")).rejects.toThrow(NoRecordingsDirError);
    expect(recordingsDirs()).toEqual([usual]);
    // It may be hers, copied back by somebody else.
    const said = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(said).toContain(`chown -R ${process.getuid!()} ${fallback}`);
    expect(said).toContain("don't delete it");
    expect(said).not.toContain("Remove it");
    // Nobody else could have made it, as with a volume.
    await chmod(base, 0o755);
    expect(await pickRecordingsDir("guild-1")).toBe(fallback);
  });

  describe("in the default fallback folder", () => {
    let folder: string;
    beforeEach(() => {
      vi.stubEnv("TMPDIR", base);
      vi.stubEnv("RECORDINGS_FALLBACK_DIR", "");
      folder = path.join(base, "rainbot-fallback");
    });

    it("is kept to herself when that was there with rights for others", async () => {
      await mkdir(folder);
      await chmod(folder, 0o777);
      await pickRecordingsDir("guild-1");
      expect(await rights(folder)).toBe(0o700);
      expect(warnedOfOthers()).toEqual([]);
    });

    it("changes nothing where a link of hers leads", async () => {
      const target = path.join(base, "target");
      await mkdir(target);
      await chmod(target, 0o775);
      await symlink(target, folder);
      await lock(usual);
      expect(await pickRecordingsDir("guild-1")).toBe(folder);
      expect(await rights(target)).toBe(0o775);
      expect(warnedOfOthers()).toHaveLength(1);
    });

    it("changes nothing in somebody else's", async () => {
      await mkdir(folder);
      await chmod(folder, 0o775);
      const me = process.getuid!();
      const getuid = vi.spyOn(process, "getuid").mockReturnValue(me + 1);
      await pickRecordingsDir("guild-1").finally(() => getuid.mockRestore());
      expect(await rights(folder)).toBe(0o775);
      expect(warnedOfOthers()).toHaveLength(1);
    });
  });

  it.each([0o2775, 0o1777])(
    "changes nothing in a fallback folder that was set, with %o",
    async (mode) => {
      await mkdir(fallback);
      await chmod(fallback, mode);
      await lock(usual);
      for (let n = 0; n < 2; n++) expect(await pickRecordingsDir("guild-1")).toBe(fallback);
      expect(await rights(fallback)).toBe(mode);
      expect(warnedOfOthers()).toEqual([expect.stringContaining(fallback)]);
    },
  );

  it("is used inside another user's folder, with a warning", async () => {
    await mkdir(fallback);
    await chmod(fallback, 0o755);
    vi.mocked(fs.stat).mockImplementation(async (asked) => {
      const real = await stat(asked as string);
      return Object.assign(real, String(asked) === base && { uid: 4242 }) as never;
    });
    await lock(usual);
    expect(await pickRecordingsDir("guild-1")).toBe(fallback);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`is inside ${base}`));
    // Neither warning keeps the other from being said.
    expect(warnedOfOthers()).toHaveLength(1);
  });

  it("warns also when the fallback was first used after the last start", async () => {
    await mkdir(usual);
    await prepareRecordingsDirs();
    await lock(path.join(usual, "guild-1"));
    await pickRecordingsDir("guild-1");
    vi.mocked(console.error).mockClear();
    vi.stubEnv("RECORDINGS_DIR", path.join(base, "another"));
    await prepareRecordingsDirs();
    expect(console.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(usual));
  });

  it("warns once at startup that a folder isn't one of the two any more", async () => {
    for (const dir of [usual, fallback]) await mkdir(dir, { mode: 0o700 });
    await prepareRecordingsDirs();
    await prepareRecordingsDirs();
    expect(console.error).not.toHaveBeenCalled();
    const another = path.join(base, "another");
    vi.stubEnv("RECORDINGS_DIR", another);
    await prepareRecordingsDirs();
    expect(console.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(usual));
    vi.mocked(console.error).mockClear();
    await prepareRecordingsDirs();
    expect(console.error).not.toHaveBeenCalled();
  });
});
