import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The waits between tries are the real ones, and take nearly five seconds in one test.
vi.setConfig({ testTimeout: 30_000 });

// Every call in the recordings folder that doesn't come from disk.ts, with where it does.
const past = vi.hoisted(() => ({ folder: "", calls: [] as string[], all: 0 }));
const watched = vi.hoisted(() => <T extends object>(actual: T): T => {
  const entries = Object.entries(actual).map(([name, call]) => [
    name,
    typeof call !== "function" || /^[A-Z]/.test(name)
      ? call
      : (...args: unknown[]) => {
          if (past.folder && String(args[0]).startsWith(past.folder)) {
            past.all++;
            const { stack = "" } = new Error("asked here");
            if (!stack.includes("/disk.ts")) past.calls.push(`${name} ${stack}`);
          }
          return call(...args);
        },
  ]);
  return Object.fromEntries(entries) as T;
});
vi.mock("node:fs", async (original) => watched(await original<typeof import("node:fs")>()));
vi.mock("node:fs/promises", async (original) =>
  watched(await original<typeof import("node:fs/promises")>()),
);

const db = vi.hoisted(() => ({
  getRecordingStoppedAt: vi.fn(async (): Promise<Date | null> => null),
  markSegmentReady: vi.fn(async () => "queued"),
  markSegmentAudioFailed: vi.fn(async () => {}),
}));
const uploadBytes = vi.hoisted(() => vi.fn(async (..._: unknown[]) => {}));
vi.mock("@rainbot/db", async (original) => ({
  ...(await original<typeof import("@rainbot/db")>()),
  ...db,
}));
vi.mock("@rainbot/storage", async (original) => ({
  ...(await original<typeof import("@rainbot/storage")>()),
  getAudioStorage: () => ({ uploadBytes, deleteObjects: async () => [] }),
}));

const { saveClip } = await import("./clip-files.ts");
const { lookAtDisks, SilentDiskError, untilAnswering } = await import("./disk.ts");

const source = path.dirname(new URL(import.meta.url).pathname);

// Where the bot may use files without disk.ts, and why.
const ALLOWED: Record<string, RegExp> = {
  "disk.ts": /./,
  // Not in a recordings folder.
  "time-passed.ts": /^import \{ readFileSync \} from "node:fs";$/,
  // Within `ask` of disk.ts.
  "folder-choice.ts": /^import \* as fsp from "node:fs\/promises";$/,
  // On a file that disk.ts opened.
  "removed-clips.ts": /^import \{ closeSync, fsyncSync \} from "node:fs";$/,
};

it("uses files only through disk.ts", async () => {
  const files = (await readdir(source, { recursive: true })).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.startsWith("testing/"),
  );
  expect(files.length).toBeGreaterThan(50);
  const others: string[] = [];
  for (const file of files) {
    const text = await readFile(path.join(source, file), "utf8");
    for (const [statement] of text.matchAll(/^import [^;]*? from "(node:)?fs(\/promises)?";$/gm)) {
      if (!ALLOWED[file]?.test(statement)) others.push(`${file}: ${statement}`);
    }
    // These touch files as well.
    if (file !== "clip-files.ts" && /\b(completeAudioSegment|uploadFile)\b/.test(text)) {
      others.push(`${file}: saves a clip without saveClip`);
    }
  }
  expect(others).toEqual([]);
});

let base: string;
let clip: string;
const limit = Error.stackTraceLimit;
const ref = {
  segmentId: "seg-1",
  audioFile: "clips/seg-1.ogg",
  timestamp: "2026-01-01T00:00:00.000Z",
  endedAt: "2026-01-01T00:00:12.000Z",
  userId: "user-1",
};

beforeEach(async () => {
  Error.stackTraceLimit = 100;
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  base = await mkdtemp(path.join(tmpdir(), "disk-use-"));
  vi.stubEnv("RECORDINGS_DIR", base);
  clip = path.join(base, "guild-1", "s1", "clips", "seg-1.ogg");
  await mkdir(path.dirname(clip), { recursive: true });
  await writeFile(clip, Buffer.alloc(4096, "audio"));
  Object.assign(past, { folder: base, calls: [], all: 0 });
});
afterEach(async () => {
  past.folder = "";
  Error.stackTraceLimit = limit;
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
});

it.each([
  ["saved at the second try", null],
  ["cut", new Date("2026-01-01T00:00:05.000Z")],
])("touches a clip that is %s only through disk.ts", async (_what, stoppedAt) => {
  db.getRecordingStoppedAt.mockResolvedValue(stoppedAt);
  uploadBytes.mockRejectedValueOnce(new Error("storage blip"));
  await saveClip("s1", "run-1", clip, ref, { retryDelaysMs: [1_500] });
  expect(past.all).toBeGreaterThan(1);
  expect(past.calls).toEqual([]);
  expect(await readdir(path.dirname(clip))).toEqual([]);
});

it("leaves a clip alone on a disk that doesn't answer", async () => {
  db.getRecordingStoppedAt.mockResolvedValue(null);
  const disk = Promise.withResolvers<void>();
  await lookAtDisks(() => disk.promise);
  past.all = 0;
  const saving = saveClip("s1", "run-1", clip, ref, { retryDelaysMs: [1_500] });
  await expect(saving).rejects.toThrow(SilentDiskError);
  expect(past.all).toBe(0);
  disk.resolve();
  await untilAnswering(clip);
  await saveClip("s1", "run-1", clip, ref);
  expect(uploadBytes.mock.lastCall![1]).toEqual(Buffer.alloc(4096, "audio"));
});
