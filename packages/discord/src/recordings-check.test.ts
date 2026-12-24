import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as fs from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The waits between tries are the real ones, and take nearly five seconds in one test.
vi.setConfig({ testTimeout: 30_000 });

const { saveRecorderProblem, saved, unknown } = vi.hoisted(() => ({
  saveRecorderProblem: vi.fn(),
  saved: { state: null as string | null },
  unknown: new Set<string>(),
}));
vi.mock("@rainbot/db", () => ({
  saveRecorderProblem,
  getRecorderProblem: async () => saved.state && { state: saved.state },
  getKnownSessionIds: async (ids: string[]) => ids.filter((id) => !unknown.has(id)),
}));
const live = vi.hoisted(() => ({ sessions: [] as { sessionId: string }[] }));
vi.mock("./recording.ts", () => ({ getActiveSessions: () => live.sessions }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open), statfs: vi.fn(actual.statfs) };
});

const { checkRecordingsFolder } = await import("./recordings-check.ts");
const { noteRemovedClips } = await import("./removed-clips.ts");

let base: string;
let usual: string;
let fallback: string;
let session: string;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  saveRecorderProblem.mockReset().mockImplementation(async (_kind, found) => {
    saved.state = found;
  });
  saved.state = null;
  unknown.clear();
  live.sessions = [];
  base = await mkdtemp(path.join(tmpdir(), "recordings-check-"));
  usual = path.join(base, "usual");
  fallback = path.join(base, "fallback");
  session = path.join(fallback, "guild-1", "s1");
  await mkdir(usual);
  vi.stubEnv("RECORDINGS_DIR", usual);
  vi.stubEnv("RECORDINGS_FALLBACK_DIR", fallback);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of [usual, fallback, path.join(session, "clips")]) {
    await chmod(dir, 0o700).catch(() => {});
  }
  await rm(base, { recursive: true, force: true });
});

async function state(): Promise<unknown> {
  saveRecorderProblem.mockClear();
  await checkRecordingsFolder();
  expect(saveRecorderProblem).toHaveBeenCalledOnce();
  expect(saveRecorderProblem.mock.calls[0]![0]).toBe("recordings-folder");
  return saveRecorderProblem.mock.calls[0]![1];
}

it("has nothing to say while RECORDINGS_DIR works, and says when it doesn't", async () => {
  expect(await state()).toBeNull();
  await chmod(usual, 0o500);
  expect(await state()).toBe("fallback");
  await chmod(fallback, 0o500);
  expect(await state()).toBe("none");
  await chmod(usual, 0o700);
  expect(await state()).toBeNull();
});

it("has nothing to say when both folders are only slow, as she records in RECORDINGS_DIR", async () => {
  const over = new AbortController();
  const { open } = await vi.importActual<typeof fs>("node:fs/promises");
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const file = await open(...args);
    file.sync = () => sleep(60_000, undefined, { signal: over.signal }).catch(() => undefined);
    return file;
  });
  expect(await state()).toBeNull();
  over.abort();
  vi.mocked(fs.open).mockImplementation(open);
});

it("waits for the audio in the fallback folder, also of a recording that goes on there", async () => {
  await mkdir(path.join(session, "clips"), { recursive: true });
  live.sessions = [{ sessionId: "s1" }];
  expect(await state()).toBe("waiting");
  live.sessions = [];
  expect(await state()).toBeNull();
  await writeFile(path.join(session, "clips", "c1.ogg"), "audio");
  expect(await state()).toBe("waiting");
  await rm(path.join(session, "clips", "c1.ogg"));
  expect(await state()).toBeNull();
});

it("doesn't wait for clips that are never uploaded, or for notes", async () => {
  await mkdir(path.join(session, "clips"), { recursive: true });
  await mkdir(path.join(session, "unusable"));
  await writeFile(path.join(session, "unusable", "c0.ogg"), "audio");
  await writeFile(path.join(session, "clips", "c1.ogg"), "audio");
  noteRemovedClips(session, ["c1"], []);
  expect(await state()).toBeNull();
  await rm(path.join(session, "clips"), { recursive: true });
  live.sessions = [{ sessionId: "s1" }];
  expect(await state()).toBeNull();
});

const unsaved = async () => {
  await mkdir(path.join(session, "clips"), { recursive: true });
  await writeFile(path.join(session, "clips", "c1.ogg"), "audio");
};

it("still warns of the audio in the fallback folder when neither takes any more", async () => {
  await unsaved();
  await chmod(usual, 0o500);
  // Nearly full, so that nothing new begins there.
  vi.mocked(fs.statfs).mockResolvedValueOnce({ bavail: 1, bsize: 4096 } as never);
  expect(await state()).toBe("none-waiting");
  vi.mocked(fs.statfs).mockResolvedValueOnce({ bavail: 1, bsize: 4096 } as never);
  await rm(path.join(session, "clips", "c1.ogg"));
  expect(await state()).toBe("none");
  vi.mocked(fs.statfs).mockResolvedValueOnce({ bavail: 1, bsize: 4096 } as never);
  live.sessions = [{ sessionId: "s1" }];
  expect(await state()).toBe("none-waiting");
});

it("says that the fallback folder can't be read, when it was in use before", async () => {
  await unsaved();
  await chmod(path.join(session, "clips"), 0o000);
  expect(await state()).toBeNull();
  await chmod(usual, 0o500);
  await chmod(fallback, 0o500);
  expect(await state()).toBe("none");
  expect(await state()).toBe("none");
  for (const before of ["fallback", "unread"]) {
    saved.state = before;
    expect(await state()).toBe("none-waiting");
  }
  await chmod(usual, 0o700);
  for (const before of ["fallback", "unread"]) {
    saved.state = before;
    expect(await state()).toBe("unread");
  }
  saved.state = "none";
  expect(await state()).toBeNull();
  saved.state = "unread";
  await chmod(path.join(session, "clips"), 0o700);
  expect(await state()).toBe("waiting");
});

it("goes by the audio it finds when another part can't be read", async () => {
  await unsaved();
  const locked = path.join(fallback, "guild-0");
  await mkdir(locked);
  await chmod(locked, 0o000);
  expect(await state()).toBe("waiting");
  await chmod(locked, 0o700);
});

it("doesn't wait for a session that the database doesn't know, and says so once", async () => {
  await unsaved();
  unknown.add("s1");
  expect(await state()).toBeNull();
  expect(await state()).toBeNull();
  const lines = vi.mocked(console.error).mock.calls.filter(([line]) => line.includes(session));
  expect(lines).toHaveLength(1);
  live.sessions = [{ sessionId: "s1" }];
  expect(await state()).toBe("waiting");
});

it("stays while only one server's folder can't be written to", async () => {
  const server = path.join(usual, "123");
  await mkdir(server);
  expect(await state()).toBeNull();
  await chmod(server, 0o500);
  expect(await state()).toBe("fallback");
  await chmod(server, 0o700);
  expect(await state()).toBeNull();
});

it("goes on after the database was away, and checks once more when asked meanwhile", async () => {
  saveRecorderProblem.mockRejectedValueOnce(new Error("away"));
  await checkRecordingsFolder();
  await Promise.all([checkRecordingsFolder(), checkRecordingsFolder(), checkRecordingsFolder()]);
  expect(saveRecorderProblem).toHaveBeenCalledTimes(3);
});
