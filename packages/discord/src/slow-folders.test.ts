import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSilent } from "./disk.ts";
import {
  findRecordingsDir,
  MIN_FREE_BYTES,
  pickRecordingsDir,
  WRITE_LIMIT_MS,
} from "./folder-choice.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { open, statfs, lstat } = actual;
  return { ...actual, open: vi.fn(open), statfs: vi.fn(statfs), lstat: vi.fn(lstat) };
});
const { chmod, lstat, mkdir, mkdtemp, open, rm, statfs } =
  await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

const lock = async (dir: string) => {
  await mkdir(dir, { recursive: true });
  await chmod(dir, 0o500);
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

describe("the place for a new recording on slow disks", () => {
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
    vi.mocked(fs.lstat).mockReset().mockImplementation(lstat);
    vi.mocked(fs.statfs).mockReset().mockImplementation(statfs);
    await chmod(path.join(usual, "guild-1"), 0o700).catch(() => {});
    await chmod(usual, 0o700).catch(() => {});
    await chmod(fallback, 0o700).catch(() => {});
    // A test of a folder that was given up on may still be under way.
    await rm(base, { recursive: true, force: true, maxRetries: 10 });
  });
  // Takes this long to make a file in each of these folders.
  const slow = (ms: number, ...dirs: string[]) =>
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      if (dirs.some((dir) => String(args[0]).startsWith(dir))) await sleep(ms);
      return open(...args);
    });

  it("is a slow RECORDINGS_DIR after all when the fallback failed too", async () => {
    await lock(fallback);
    slow(WRITE_LIMIT_MS + 1_000, usual);
    expect(await pickRecordingsDir("guild-1")).toBe(usual);
    // A slow disk is no reason to leave it alone.
    expect(isSilent(usual)).toBe(false);
  }, 15_000);

  it("goes by the first write on a slow disk, however long it took", async () => {
    slow(12_000, usual, fallback);
    expect([usual, fallback]).toContain(await pickRecordingsDir("guild-1"));
    const files = vi.mocked(fs.open).mock.calls.map(([file]) => path.dirname(String(file)));
    expect(files).toEqual([usual, fallback].map((dir) => path.join(dir, "guild-1")));
  }, 30_000);

  it.each(["usual", "fallback"])(
    "is the %s one when only that answers after all",
    async (which) => {
      const answers = which === "usual" ? usual : fallback;
      vi.mocked(fs.open).mockImplementation(async (...args) => {
        if (!String(args[0]).startsWith(answers)) return new Promise<never>(() => {});
        await sleep(WRITE_LIMIT_MS * 2 + 1_000);
        return open(...args);
      });
      expect(await pickRecordingsDir("guild-1")).toBe(answers);
    },
    30_000,
  );

  it("is a slow fallback only with enough room", async () => {
    await lock(usual);
    slow(WRITE_LIMIT_MS + 500, fallback);
    left(1);
    expect(await findRecordingsDir()).toBeNull();
    left(0);
    expect(await findRecordingsDir()).toBe(fallback);
  }, 30_000);
});
