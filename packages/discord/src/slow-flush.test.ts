import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSilent } from "./disk.ts";
import { MIN_FREE_BYTES, pickRecordingsDir, WRITE_LIMIT_MS } from "./folder-choice.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open), statfs: vi.fn(actual.statfs) };
});
const { chmod, mkdir, mkdtemp, open, rm, statfs } =
  await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

const isIn = (file: unknown, dir: string) => String(file).startsWith(dir);

describe("the place for a new recording when files take long to flush", () => {
  let base: string;
  let usual: string;
  let fallback: string;
  let over: AbortController;

  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    base = await mkdtemp(path.join(tmpdir(), "slow-flush-"));
    usual = path.join(base, "usual");
    fallback = path.join(base, "fallback");
    vi.stubEnv("RECORDINGS_DIR", usual);
    vi.stubEnv("RECORDINGS_FALLBACK_DIR", fallback);
    over = new AbortController();
  });
  afterEach(async () => {
    over.abort();
    vi.unstubAllEnvs();
    vi.mocked(fs.open).mockReset().mockImplementation(open);
    vi.mocked(fs.statfs).mockReset().mockImplementation(statfs);
    await rm(base, { recursive: true, force: true, maxRetries: 10 });
  });

  const flushesTake = (seconds: number, ...dirs: string[]) =>
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const file = await open(...args);
      if (dirs.some((dir) => isIn(args[0], dir))) {
        file.sync = () =>
          sleep(seconds * 1_000, undefined, { signal: over.signal }).catch(() => undefined);
      }
      return file;
    });
  // How much is left in each, as the test of the folder asks it.
  const free = (inUsual: number, inFallback: number) =>
    vi
      .mocked(fs.statfs)
      .mockImplementation(
        async (dir) =>
          ({ bavail: (isIn(dir, usual) ? inUsual : inFallback) / 4096, bsize: 4096 }) as never,
      );
  const LIMIT_MS = 2 * WRITE_LIMIT_MS + 3_000;

  it("is RECORDINGS_DIR as on main, after 5 seconds for each folder, for one /start", async () => {
    flushesTake(60, usual, fallback);
    const began = performance.now();
    expect(await pickRecordingsDir("guild-1")).toBe(usual);
    expect(performance.now() - began).toBeLessThan(LIMIT_MS);
  }, 60_000);

  it("is RECORDINGS_DIR for five servers at once, but not where a server's own folder refuses", async () => {
    flushesTake(25, usual, fallback);
    await mkdir(path.join(usual, "guild-6"), { recursive: true });
    await chmod(path.join(usual, "guild-6"), 0o500);
    const began = performance.now();
    const guilds = [1, 2, 3, 4, 5, 6].map((n) => `guild-${n}`);
    const picked = await Promise.all(guilds.map((guild) => pickRecordingsDir(guild)));
    expect(picked).toEqual([usual, usual, usual, usual, usual, fallback]);
    expect(performance.now() - began).toBeLessThan(LIMIT_MS);
    // They shared one write in each folder.
    expect(fs.open).toHaveBeenCalledTimes(2);
  }, 60_000);

  it("goes to the first of two /starts in a server", async () => {
    flushesTake(30, usual, fallback);
    const order: string[] = [];
    const start = async (guild: string, which: string) => {
      expect(await pickRecordingsDir(guild)).toBe(usual);
      order.push(`${guild} ${which}`);
    };
    // Many servers, each at its own moment, as the second would win only now and then.
    const guilds = Array.from({ length: 60 }, (_, n) => `guild-${n}`);
    const starts = guilds.map(async (guild, n) => {
      await sleep(n * 17);
      const first = start(guild, "first");
      await sleep(5 + n * 7);
      await Promise.all([first, start(guild, "second")]);
    });
    await Promise.all(starts);
    const winners = guilds.map((guild) => order.find((who) => who.startsWith(`${guild} `)));
    expect(winners).toEqual(guilds.map((guild) => `${guild} first`));
  }, 60_000);

  it("is a quick fallback beside a slow RECORDINGS_DIR", async () => {
    flushesTake(60, usual);
    expect(await pickRecordingsDir("guild-1")).toBe(fallback);
  }, 60_000);

  it("is a quick fallback only once it is known that the disk of RECORDINGS_DIR hangs", async () => {
    flushesTake(60, usual);
    const disk = Promise.withResolvers<never>();
    vi.mocked(fs.statfs).mockImplementation(async (dir) =>
      dir === usual ? disk.promise : statfs(dir as string),
    );
    expect(await pickRecordingsDir("guild-1")).toBe(fallback);
    // So nothing stops the bot by a synchronous call there.
    expect(isSilent(usual)).toBe(true);
    disk.reject(new Error("EIO"));
    await vi.waitFor(() => expect(isSilent(usual)).toBe(false));
  }, 60_000);

  it("isn't RECORDINGS_DIR when its disk stops answering meanwhile", async () => {
    flushesTake(60, usual, fallback);
    const disk = Promise.withResolvers<never>();
    vi.mocked(fs.statfs).mockImplementation(async (dir) =>
      // Its look, not the test of a server's folder.
      dir === usual ? disk.promise : statfs(dir as string),
    );
    expect(await pickRecordingsDir("guild-1")).toBe(fallback);
    expect([isSilent(usual), isSilent(fallback)]).toEqual([true, false]);
    disk.reject(new Error("EIO"));
    await vi.waitFor(() => expect(isSilent(usual)).toBe(false));
  }, 60_000);

  it.each([
    ["the fallback when only that has room", "fallback", MIN_FREE_BYTES],
    ["RECORDINGS_DIR when neither has", "usual", 0],
  ])(
    "is %s",
    async (_what, which, inFallback) => {
      flushesTake(60, usual, fallback);
      free(MIN_FREE_BYTES - 4096, inFallback);
      expect(await pickRecordingsDir("guild-1")).toBe(which === "usual" ? usual : fallback);
    },
    60_000,
  );
});
