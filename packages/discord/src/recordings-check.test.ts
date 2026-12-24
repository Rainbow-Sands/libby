import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const saveRecorderProblem = vi.hoisted(() => vi.fn());
vi.mock("@rainbot/db", () => ({ saveRecorderProblem }));
const live = vi.hoisted(() => ({ sessions: [] as { sessionId: string }[] }));
vi.mock("./recording.ts", () => ({ getActiveSessions: () => live.sessions }));

const { checkRecordingsFolder } = await import("./recordings-check.ts");
const { noteRemovedClips } = await import("./removed-clips.ts");

let base: string;
let usual: string;
let fallback: string;
let session: string;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  saveRecorderProblem.mockReset();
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

it("changes nothing when it can't tell what is in the fallback folder", async () => {
  await mkdir(path.join(session, "clips"), { recursive: true });
  await chmod(path.join(session, "clips"), 0o000);
  await checkRecordingsFolder();
  expect(saveRecorderProblem).not.toHaveBeenCalled();
});

it("goes on after the database was away, and checks once more when asked meanwhile", async () => {
  saveRecorderProblem.mockRejectedValueOnce(new Error("away"));
  await checkRecordingsFolder();
  await Promise.all([checkRecordingsFolder(), checkRecordingsFolder(), checkRecordingsFolder()]);
  expect(saveRecorderProblem).toHaveBeenCalledTimes(3);
});
