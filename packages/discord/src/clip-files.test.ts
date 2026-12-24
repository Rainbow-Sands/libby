import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const DataError = vi.hoisted(() => class extends Error {});
const db = vi.hoisted(() => ({
  getAudioSegmentsForRecovery: vi.fn(),
  getSegmentAudioStatuses: vi.fn(),
  markSegmentAudioFailed: vi.fn(),
  isDataError: (error: unknown) => error instanceof DataError,
  LOST_CLIP_MESSAGE: "Libby lost this clip's audio before it was saved",
  EMPTY_CLIP_MESSAGE: "This clip's file held no audio Libby could use",
}));
const worker = vi.hoisted(() => ({
  completeAudioSegment: vi.fn(),
  discardAudioSegment: vi.fn(),
  registerLateAudioSegments: vi.fn(),
  removeAudioSegments: vi.fn(),
}));

// One file the disk refuses to read or delete.
const failing = vi.hoisted(() => ({ path: "", code: "" }));
const refuse = vi.hoisted(() => (file: unknown) => {
  if (failing.path && file === failing.path) {
    throw Object.assign(new Error(failing.code), { code: failing.code });
  }
});
// What the disk fails to look at (a file) or list (a folder).
const unreadable = vi.hoisted(() => new Set<string>());
const refuseUnreadable = vi.hoisted(() => (file: unknown) => {
  if (unreadable.has(file as string)) {
    throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
  }
});
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      refuse(args[0]);
      return fs.readFileSync(...args);
    },
    statSync: (file: string) => {
      refuseUnreadable(file);
      return fs.statSync(file);
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      if (failing.code !== "" && !failing.path.endsWith("registered.json")) refuse(args[0]);
      return fs.readFile(...args);
    },
    readdir: async (...args: Parameters<typeof fs.readdir>) => {
      refuse(args[0]);
      refuseUnreadable(args[0]);
      return fs.readdir(...args);
    },
    rename: async (...args: Parameters<typeof fs.rename>) => {
      refuse(args[1]);
      return fs.rename(...args);
    },
    rm: async (...args: Parameters<typeof fs.rm>) => {
      refuse(args[0]);
      return fs.rm(...args);
    },
  };
});
vi.mock("@rainbot/db", () => db);
vi.mock("@rainbot/worker", () => worker);

const {
  busyClips,
  finishRemovingClips,
  forgetUnwrittenSidecars,
  listSidecarSpeakers,
  removeSavedClips,
  removeSidecar,
  RetryPass,
  saveUnsavedClips,
  sidecarPath,
  writeSidecar,
} = await import("./clip-files.ts");
const { makeClipFolder } = await import("./clip-folder.ts");
const { ask, lookAtDisks } = await import("./disk.ts");
const { forgetRemovedClips, noteRemovedClips, readRemovedClips } =
  await import("./removed-clips.ts");
const { createSaveLimit } = await import("./save-limit.ts");
const { openRestartNote } = await import("./restart-note.ts");

const LOST = "Libby lost this clip's audio before it was saved";
const EMPTY = "This clip's file held no audio Libby could use";

let sessionDir: string;

async function writeClip(segmentId: string, bytes = 2048): Promise<string> {
  const file = path.join(sessionDir, "clips", `${segmentId}.ogg`);
  await writeFile(file, Buffer.alloc(bytes));
  return file;
}

// A clip recorded while the database was down: its sidecar says whose it is.
async function writeUnregisteredClip(segmentId: string, bytes = 2048, runId = "run-1") {
  const clip = await writeClip(segmentId, bytes);
  const ref = {
    segmentId,
    audioFile: `clips/${segmentId}.ogg`,
    timestamp: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:00:05.000Z",
    userId: "user-1",
    username: "alice",
  };
  writeSidecar(clip, runId, ref);
  return { clip, sidecar: sidecarPath(clip), ref };
}

function segment(segmentId: string, audioStatus: string, runId = "run-1") {
  return {
    segmentId,
    audioObjectKey: `audio/session-1/${segmentId}.ogg`,
    timestamp: "2026-01-01T00:00:00.000Z",
    userId: "user-1",
    audioStatus,
    runId,
  };
}

beforeEach(async () => {
  vi.resetAllMocks();
  busyClips.clear();
  failing.path = "";
  failing.code = "";
  unreadable.clear();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  sessionDir = await mkdtemp(path.join(tmpdir(), "clip-files-test-"));
  await mkdir(path.join(sessionDir, "clips"));
});

afterEach(async () => {
  await rm(sessionDir, { recursive: true, force: true });
});

describe("saveUnsavedClips", () => {
  it("retries a clip whose upload failed while its file is still on disk", async () => {
    const file = await writeClip("failed-with-file");
    db.getAudioSegmentsForRecovery.mockResolvedValue([
      segment("failed-with-file", "failed"),
      segment("failed-without-file", "failed"),
      segment("ready", "ready"),
      segment("other-run", "failed", "run-0"),
    ]);

    await saveUnsavedClips("session-1", "run-1", sessionDir);

    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
    expect(worker.completeAudioSegment).toHaveBeenCalledWith(
      "session-1",
      "run-1",
      file,
      expect.objectContaining({
        segmentId: "failed-with-file",
        audioFile: "clips/failed-with-file.ogg",
      }),
      { alreadyFailed: true, onDisk: ask },
    );
    // A failed clip with no file stays a gap rather than being discarded, and is
    // known to be lost from now on.
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    expect(db.markSegmentAudioFailed).toHaveBeenCalledExactlyOnceWith(
      "session-1",
      "run-1",
      "failed-without-file",
      LOST,
    );
  });

  it.each(["run-1", null])(
    "says that a clip is lost when nothing of it is left after a failed upload (run %s)",
    async (runId) => {
      await writeClip("short", 10);
      const failed = [segment("gone", "failed"), segment("short", "failed")];
      db.getAudioSegmentsForRecovery.mockResolvedValue(failed);
      await saveUnsavedClips("session-1", runId, sessionDir);
      expect(db.markSegmentAudioFailed.mock.calls).toEqual([
        ["session-1", "run-1", "gone", LOST],
        ["session-1", "run-1", "short", EMPTY],
      ]);
      expect(worker.discardAudioSegment).not.toHaveBeenCalled();

      // Said once.
      db.getAudioSegmentsForRecovery.mockResolvedValue(
        failed.map((clip) => ({ ...clip, error: clip.segmentId === "gone" ? LOST : EMPTY })),
      );
      await saveUnsavedClips("session-1", runId, sessionDir);
      expect(db.markSegmentAudioFailed).toHaveBeenCalledTimes(2);
    },
  );

  it("doesn't call a failed clip lost while its disk is missing", async () => {
    db.getAudioSegmentsForRecovery.mockResolvedValue([
      { ...segment("gone", "failed"), recordingsDisk: "another-disk" },
    ]);
    await saveUnsavedClips("session-1", null, sessionDir);
    expect(db.markSegmentAudioFailed).not.toHaveBeenCalled();
  });

  it("leaves alone a clip that begins while it runs", async () => {
    await writeClip("old");
    const live = new Set<string>();
    db.getAudioSegmentsForRecovery.mockImplementation(async () => {
      // Someone starts to speak while the clips are listed. Its file is still
      // empty, as that of a clip a crash cut off.
      live.add("live");
      await writeClip("live", 0);
      return [segment("live", "recording"), segment("old", "recording")];
    });

    await saveUnsavedClips("session-1", "run-1", sessionDir, { skip: live });

    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
    expect(worker.completeAudioSegment.mock.calls[0]![3]).toMatchObject({ segmentId: "old" });
  });

  it("saves a clip left recording and discards one with no usable file", async () => {
    await writeClip("stuck-recording");
    await writeClip("empty", 10);
    db.getAudioSegmentsForRecovery.mockResolvedValue([
      segment("stuck-recording", "recording"),
      segment("empty", "recording"),
    ]);

    await saveUnsavedClips("session-1", "run-1", sessionDir);

    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
    expect(worker.discardAudioSegment).toHaveBeenCalledWith(
      "session-1",
      "run-1",
      "empty",
      expect.any(String),
    );
  });

  it("makes a clip a gap whose file is gone, so that it is saved if it turns up", async () => {
    db.getAudioSegmentsForRecovery.mockResolvedValue([segment("gone", "recording")]);
    await saveUnsavedClips("session-1", "run-1", sessionDir);
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    expect(db.markSegmentAudioFailed).toHaveBeenCalledExactlyOnceWith(
      "session-1",
      "run-1",
      "gone",
      expect.any(String),
    );
    const file = await writeClip("gone");
    db.getAudioSegmentsForRecovery.mockResolvedValue([segment("gone", "failed")]);
    await saveUnsavedClips("session-1", null, sessionDir);
    expect(worker.completeAudioSegment.mock.calls.map(([, , saved]) => saved)).toEqual([file]);
  });

  it("saves every run's clips of a closed session, discarding none", async () => {
    const lost = await writeClip("lost");
    await writeClip("retried");
    db.getAudioSegmentsForRecovery.mockResolvedValue([
      segment("lost", "failed", "run-1"),
      segment("retried", "failed", "run-0"),
      segment("no-file", "recording", "run-1"),
      segment("ready", "ready", "run-1"),
    ]);

    await saveUnsavedClips("session-1", null, sessionDir);

    expect(worker.completeAudioSegment.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      ["run-1", lost],
      ["run-0", path.join(sessionDir, "clips", "retried.ogg")],
    ]);
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    // With no usable audio here, the clip left recording becomes a gap.
    expect(db.markSegmentAudioFailed).toHaveBeenCalledExactlyOnceWith(
      "session-1",
      "run-1",
      "no-file",
      expect.any(String),
    );
  });

  it("deletes a closed session's files too short to hold audio, so its directory can go", async () => {
    const empty = await writeClip("empty", 10);
    db.getAudioSegmentsForRecovery.mockResolvedValue([segment("empty", "recording")]);
    db.getSegmentAudioStatuses.mockResolvedValue([{ segmentId: "empty", audioStatus: "failed" }]);

    await saveUnsavedClips("session-1", null, sessionDir);
    await removeSavedClips("session-1", sessionDir);

    expect(existsSync(empty)).toBe(false);
    expect(existsSync(sessionDir)).toBe(false);
    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    // Left recording by a failed run, it becomes a gap so a later run's
    // barrier doesn't wait on it forever.
    expect(db.markSegmentAudioFailed).toHaveBeenCalledExactlyOnceWith(
      "session-1",
      "run-1",
      "empty",
      EMPTY,
    );
  });

  it("leaves nothing behind for a clip refused for good", async () => {
    await writeClip("refused");
    db.getAudioSegmentsForRecovery.mockResolvedValue([segment("refused", "failed")]);
    db.getSegmentAudioStatuses.mockResolvedValue([{ segmentId: "refused", audioStatus: "failed" }]);
    // As the worker does: the refused clip's upload and file are deleted.
    worker.completeAudioSegment.mockImplementation(async (_s, _r, file: string) => {
      await rm(file, { force: true });
      return "refused";
    });

    await saveUnsavedClips("session-1", null, sessionDir);
    await removeSavedClips("session-1", sessionDir);
    // Clearing it again changes nothing.
    await removeSavedClips("session-1", sessionDir);

    expect(existsSync(sessionDir)).toBe(false);
  });

  it("leaves clips that are still being finalized alone", async () => {
    await writeClip("in-flight");
    busyClips.add("in-flight");
    db.getAudioSegmentsForRecovery.mockResolvedValue([segment("in-flight", "recording")]);

    await saveUnsavedClips("session-1", "run-1", sessionDir, { skip: busyClips });

    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
  });

  it("tries every clip only once when the caller comes back later", async () => {
    await writeClip("a");
    await writeClip("b");
    db.getAudioSegmentsForRecovery.mockResolvedValue([
      segment("a", "failed"),
      segment("b", "failed"),
    ]);

    await saveUnsavedClips("session-1", null, sessionDir, { pass: new RetryPass() });

    // Both are on record as failed already, so failing again writes nothing.
    const options = worker.completeAudioSegment.mock.calls.map((call) => call[4]);
    expect(options).toEqual([
      { retryDelaysMs: [], alreadyFailed: true, onDisk: ask },
      { retryDelaysMs: [], alreadyFailed: true, onDisk: ask },
    ]);
  });

  it("ends a pass after a few failures in a row, starting elsewhere each time", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `clip-${i}`);
    for (const id of ids) await writeClip(id);
    db.getAudioSegmentsForRecovery.mockResolvedValue([
      ...ids.map((id) => segment(id, "failed")),
      segment("holds-up", "recording"),
    ]);
    await writeClip("holds-up");
    worker.completeAudioSegment.mockRejectedValue(new Error("storage down"));

    const tried = new Set<string>();
    for (let passes = 0; passes < 5; passes++) {
      worker.completeAudioSegment.mockClear();
      const pass = new RetryPass();
      await saveUnsavedClips("session-1", null, sessionDir, { pass });
      expect(pass.over).toBe(true);
      const calls = worker.completeAudioSegment.mock.calls;
      expect(calls.length).toBeLessThanOrEqual(8);
      // The clip its transcript waits for comes first.
      expect(calls[0]![3].segmentId).toBe("holds-up");
      expect(calls[0]![4]).toEqual({ retryDelaysMs: [], onDisk: ask });
      for (const call of calls) tried.add(call[3].segmentId);
      // Those not tried are free for the next pass.
      expect(busyClips.size).toBe(0);
    }
    expect(tried.size).toBeGreaterThan(9);
  });

  it("carries a pass on past a few clips that can't be saved", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `clip-${i}`);
    for (const id of ids) await writeClip(id);
    db.getAudioSegmentsForRecovery.mockResolvedValue(ids.map((id) => segment(id, "failed")));
    worker.completeAudioSegment.mockImplementation(async (_s, _r, _p, ref) => {
      if (["clip-3", "clip-7"].includes(ref.segmentId)) throw new Error("unreadable");
    });

    await saveUnsavedClips("session-1", null, sessionDir, { pass: new RetryPass() });

    expect(worker.completeAudioSegment).toHaveBeenCalledTimes(12);
  });

  it("ends a pass when storage hangs or the bot shuts down", async () => {
    for (const id of ["a", "b", "c", "d", "e"]) await writeClip(id);
    db.getAudioSegmentsForRecovery.mockResolvedValue(
      ["a", "b", "c", "d", "e"].map((id) => segment(id, "failed")),
    );
    const stopping = new AbortController();
    stopping.abort();
    const stopped = new RetryPass(stopping.signal);
    await saveUnsavedClips("session-1", null, sessionDir, { pass: stopped });
    expect(worker.completeAudioSegment).not.toHaveBeenCalled();

    let answer!: () => void;
    const hanging = new Promise<void>((resolve) => (answer = resolve));
    worker.completeAudioSegment.mockReturnValue(hanging);
    const pass = new RetryPass();
    const limit = createSaveLimit({ idleMs: 20, maxMs: 1000 });
    await saveUnsavedClips("session-1", null, sessionDir, { pass, limit });
    expect(pass.over).toBe(true);

    answer();
    await vi.waitFor(() => expect(busyClips.size).toBe(0));
    expect(worker.completeAudioSegment).toHaveBeenCalledTimes(4);
  });

  it("keeps going after a clip still fails, trying the ones after it once each", async () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    for (const id of ids) await writeClip(id);
    db.getAudioSegmentsForRecovery.mockResolvedValue(ids.map((id) => segment(id, "failed")));
    worker.completeAudioSegment.mockRejectedValueOnce(new Error("storage down"));

    await expect(saveUnsavedClips("session-1", "run-1", sessionDir)).resolves.toBe(6);

    // The first four start together, before any has failed.
    const options = worker.completeAudioSegment.mock.calls.map((call) => call[4]);
    const first = { alreadyFailed: true, onDisk: ask };
    const later = { ...first, retryDelaysMs: [] };
    expect(options).toEqual([first, first, first, first, later, later]);
  });
});

describe("a sidecar that the disk refuses", () => {
  const file = (name: string) => path.join(sessionDir, "clips", name);
  let answer: () => void;

  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("RECORDINGS_DIR", path.dirname(sessionDir));
    const disk = Promise.withResolvers<void>();
    answer = disk.resolve;
    await lookAtDisks(() => disk.promise);
  });
  afterEach(() => {
    answer();
    vi.unstubAllEnvs();
  });

  it("is written as soon as the disk answers, with the newest it has to say", async () => {
    const { ref } = await writeUnregisteredClip("a");
    writeSidecar(file("a.ogg"), "run-1", { ...ref, endedAt: "2026-01-01T00:00:09.000Z" });
    expect(await readdir(path.join(sessionDir, "clips"))).toEqual(["a.ogg"]);
    answer();
    await vi.waitFor(() => expect(existsSync(file("a.json"))).toBe(true));
    expect(JSON.parse(readFileSync(file("a.json"), "utf8"))).toEqual({
      ...ref,
      endedAt: "2026-01-01T00:00:09.000Z",
      runId: "run-1",
    });
  });

  it.each([
    ["registered or removed", () => removeSidecar(file("a.ogg"))],
    ["of a deleted session", async () => forgetUnwrittenSidecars(sessionDir)],
  ])("is never written for a clip that was %s meanwhile", async (_what, settle) => {
    await writeUnregisteredClip("a");
    await writeUnregisteredClip("b");
    await settle();
    if (_what.startsWith("registered")) {
      answer();
      await vi.waitFor(() => expect(existsSync(file("b.json"))).toBe(true));
    } else {
      answer();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(existsSync(file("b.json"))).toBe(false);
    }
    expect(existsSync(file("a.json"))).toBe(false);
  });
});

describe("a clip whose sidecar can't be written on a disk that can be read", () => {
  // Something else is in its place.
  const refuseSidecar = (name: string) =>
    mkdir(path.join(sessionDir, "clips", `${name}.json.tmp`), { recursive: true });

  beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));

  it("is registered and saved all the same", async () => {
    await refuseSidecar("a");
    const { ref } = await writeUnregisteredClip("a");
    expect(await listSidecarSpeakers(sessionDir)).toMatchObject({
      userIds: new Set(["user-1"]),
      complete: true,
    });
    worker.registerLateAudioSegments.mockResolvedValue({ refused: [], unusable: [] });
    db.getAudioSegmentsForRecovery.mockResolvedValue([segment("a", "recording")]);
    await saveUnsavedClips("session-1", "run-1", sessionDir);
    expect(worker.registerLateAudioSegments.mock.calls[0]![2]).toMatchObject([ref]);
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
  });

  it("isn't set aside as one that nothing says whose it is", async () => {
    await refuseSidecar("a");
    const { clip } = await writeUnregisteredClip("a");
    db.getSegmentAudioStatuses.mockResolvedValue([]);
    await removeSavedClips("session-1", sessionDir);
    expect(existsSync(clip)).toBe(true);
    expect(existsSync(path.join(sessionDir, "unusable"))).toBe(false);
    forgetUnwrittenSidecars(sessionDir);
  });
});

describe("saveUnsavedClips when storage hangs", () => {
  it("stops waiting at the limit, and still saves every clip once storage answers", async () => {
    // More clips than are uploaded at once, all still `recording`.
    const ids = ["a", "b", "c", "d", "e", "f"];
    for (const id of ids) await writeClip(id);
    db.getAudioSegmentsForRecovery.mockResolvedValue([
      ...ids.map((id) => segment(id, "recording")),
      segment("too-short", "recording"),
    ]);
    await writeClip("too-short", 10);
    const answers: (() => void)[] = [];
    worker.completeAudioSegment.mockImplementation(
      () => new Promise<void>((resolve) => answers.push(resolve)),
    );
    const limit = createSaveLimit({ idleMs: 20, maxMs: 1000 });

    await saveUnsavedClips("session-1", "run-1", sessionDir, { limit });

    expect(limit.signal.aborted).toBe(true);
    expect(worker.completeAudioSegment).toHaveBeenCalledTimes(4);
    // A clip without audio is settled before any upload can hold things up.
    expect(worker.discardAudioSegment).toHaveBeenCalledOnce();
    for (const id of ids) {
      expect(existsSync(path.join(sessionDir, "clips", `${id}.ogg`))).toBe(true);
    }

    // Another call leaves the clips being uploaded, or about to be, alone.
    await saveUnsavedClips("session-1", "run-1", sessionDir);
    expect(worker.completeAudioSegment).toHaveBeenCalledTimes(4);

    // Storage comes back: the clips not tried yet get their turn too, though
    // nobody waits for them any more.
    await vi.waitFor(() => {
      for (const answer of answers) answer();
      expect(worker.completeAudioSegment).toHaveBeenCalledTimes(6);
    });
    const tried = worker.completeAudioSegment.mock.calls.map((call) => call[3].segmentId);
    expect(tried.toSorted()).toEqual(ids);
  });

  it("waits for slow but healthy storage well past the idle limit", async () => {
    const ids = Array.from({ length: 24 }, (_, i) => `clip-${i}`);
    for (const id of ids) await writeClip(id);
    db.getAudioSegmentsForRecovery.mockResolvedValue(ids.map((id) => segment(id, "failed")));
    let saved = 0;
    worker.completeAudioSegment.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      saved++;
    });
    const limit = createSaveLimit({ idleMs: 200, maxMs: 10_000 });

    // Six rounds of four: 360ms or more in all.
    await saveUnsavedClips("session-1", "run-1", sessionDir, { limit });
    limit.stop();

    expect(limit.signal.aborted).toBe(false);
    expect(saved).toBe(24);
  });

  it("never discards a clip whose upload finishes while the database is read", async () => {
    // Its row was still `recording` when read; its file went with the upload.
    const skip = new Set(["finishing"]);
    db.getAudioSegmentsForRecovery.mockImplementation(async () => {
      skip.delete("finishing");
      return [segment("finishing", "recording")];
    });

    await saveUnsavedClips("session-1", "run-1", sessionDir, { skip });

    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
  });
});

describe("clips the database never heard of", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    worker.registerLateAudioSegments.mockResolvedValue({ refused: [], unusable: [] });
    db.getAudioSegmentsForRecovery.mockResolvedValue([]);
  });

  it.each([
    ["at shutdown or recovery", "run-1"],
    ["for a session that closed meanwhile", null],
  ])("are registered from their sidecars and then saved, %s", async (_when, runId) => {
    const one = await writeUnregisteredClip("one");
    const two = await writeUnregisteredClip("two");
    // Their rows exist only once they are registered.
    worker.registerLateAudioSegments.mockImplementation(async () => {
      db.getAudioSegmentsForRecovery.mockResolvedValue([
        segment("one", "recording"),
        segment("two", "recording"),
      ]);
      return { refused: [], unusable: [] };
    });

    await saveUnsavedClips("session-1", runId, sessionDir);

    expect(worker.registerLateAudioSegments).toHaveBeenCalledOnce();
    const [sessionId, run, refs] = worker.registerLateAudioSegments.mock.calls[0]!;
    expect([sessionId, run]).toEqual(["session-1", "run-1"]);
    expect(refs).toHaveLength(2);
    expect(refs).toContainEqual(expect.objectContaining(one.ref));
    expect(worker.completeAudioSegment).toHaveBeenCalledTimes(2);
    expect(existsSync(one.sidecar)).toBe(false);
    expect(existsSync(two.sidecar)).toBe(false);
  });

  it("are safe to register from two callers at once", async () => {
    const one = await writeUnregisteredClip("one");
    worker.registerLateAudioSegments.mockImplementation(async () => {
      db.getAudioSegmentsForRecovery.mockResolvedValue([segment("one", "recording")]);
      return { refused: [], unusable: [] };
    });

    await Promise.all([
      saveUnsavedClips("session-1", "run-1", sessionDir),
      saveUnsavedClips("session-1", null, sessionDir),
    ]);

    expect(existsSync(one.clip)).toBe(true);
    expect(existsSync(one.sidecar)).toBe(false);
    expect(worker.completeAudioSegment).toHaveBeenCalled();
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
  });

  it("are deleted only when the database refuses them", async () => {
    const kept = await writeUnregisteredClip("kept");
    const refused = await writeUnregisteredClip("refused");
    worker.registerLateAudioSegments.mockResolvedValue({ refused: ["refused"], unusable: [] });

    await saveUnsavedClips("session-1", "run-1", sessionDir);

    expect(existsSync(refused.clip)).toBe(false);
    expect(existsSync(refused.sidecar)).toBe(false);
    expect(existsSync(kept.clip)).toBe(true);
  });

  it("stay on disk with their sidecars while the database is down, and say so", async () => {
    const { clip, sidecar } = await writeUnregisteredClip("one");
    worker.registerLateAudioSegments.mockRejectedValue(new Error("connection refused"));

    // The session must not close without them.
    await expect(saveUnsavedClips("session-1", "run-1", sessionDir)).rejects.toThrow(
      "connection refused",
    );
    db.getSegmentAudioStatuses.mockResolvedValue([]);
    await removeSavedClips("session-1", sessionDir);

    expect(existsSync(clip)).toBe(true);
    expect(JSON.parse(readFileSync(sidecar, "utf8"))).toMatchObject({ userId: "user-1" });
  });

  it("are left alone while this process still writes them, also those begun since", async () => {
    const early = await writeUnregisteredClip("early", 10);
    const later = await writeUnregisteredClip("later", 10);
    busyClips.add("early");
    // Begins once the pass is under way.
    const pass = saveUnsavedClips("session-1", "run-1", sessionDir);
    busyClips.add("later");
    await pass;

    for (const { clip, sidecar } of [early, later]) {
      expect(existsSync(clip)).toBe(true);
      expect(existsSync(sidecar)).toBe(true);
    }
    expect(worker.registerLateAudioSegments).not.toHaveBeenCalled();
  });

  it("are registered one by one when Postgres rejects one of them, which is set aside", async () => {
    const good = await writeUnregisteredClip("good");
    const bad = await writeUnregisteredClip("bad");
    worker.registerLateAudioSegments.mockImplementation(
      async (_s, _r, refs: { segmentId: string }[]) => {
        if (refs.some((ref) => ref.segmentId === "bad")) throw new DataError("invalid byte");
        return { refused: [], unusable: [] };
      },
    );

    await saveUnsavedClips("session-1", "run-1", sessionDir);

    expect(existsSync(good.sidecar)).toBe(false);
    expect(existsSync(good.clip)).toBe(true);
    expect(existsSync(bad.clip)).toBe(false);
    expect((await readdir(path.join(sessionDir, "unusable"))).toSorted()).toEqual([
      "bad.json",
      "bad.ogg",
    ]);
  });

  it.each(["EACCES", "EIO"])(
    "are kept, and the others saved, when a sidecar can't be read (%s)",
    async (code) => {
      const good = await writeUnregisteredClip("good");
      const bad = await writeUnregisteredClip("bad");
      failing.path = bad.sidecar;
      failing.code = code;

      await saveUnsavedClips("session-1", "run-1", sessionDir);
      expect(worker.registerLateAudioSegments).toHaveBeenCalledOnce();
      expect(existsSync(good.sidecar)).toBe(false);
      db.getSegmentAudioStatuses.mockResolvedValue([{ segmentId: "good", audioStatus: "failed" }]);
      await removeSavedClips("session-1", sessionDir);

      // One the bot may never read stops holding up the session's clips. A
      // disk error may pass, so that one is tried again.
      const kept = code === "EACCES" ? path.join(sessionDir, "unusable") : path.dirname(bad.clip);
      expect(existsSync(path.join(kept, "bad.ogg"))).toBe(true);
      expect(existsSync(path.join(kept, "bad.json"))).toBe(true);
    },
  );

  it("don't hold up the session when their files can't be deleted or moved", async () => {
    const registered = await writeUnregisteredClip("registered");
    const rejected = await writeUnregisteredClip("rejected");
    worker.registerLateAudioSegments.mockImplementation(
      async (_s, _r, refs: { segmentId: string }[]) => {
        if (refs.some((ref) => ref.segmentId === "rejected")) throw new DataError("invalid byte");
        return { refused: [], unusable: [] };
      },
    );
    // Where rejected clips would go.
    await writeFile(path.join(sessionDir, "unusable"), "a file, not a directory");
    failing.path = registered.sidecar;
    failing.code = "EACCES";

    await expect(saveUnsavedClips("session-1", "run-1", sessionDir)).resolves.toBe(0);
    db.getSegmentAudioStatuses.mockResolvedValue([
      { segmentId: "registered", audioStatus: "failed" },
    ]);
    await expect(removeSavedClips("session-1", sessionDir)).resolves.toBeUndefined();

    expect(existsSync(registered.clip)).toBe(true);
    expect(existsSync(rejected.clip)).toBe(true);
  });

  it("take a half-written first sidecar along when they are set aside", async () => {
    const clip = await writeClip("cut-off");
    await writeFile(`${sidecarPath(clip)}.tmp`, '{"userId":"user-1"');
    db.getSegmentAudioStatuses.mockResolvedValue([]);
    await removeSavedClips("session-1", sessionDir);
    expect((await readdir(path.join(sessionDir, "unusable"))).toSorted()).toEqual([
      "cut-off.json.tmp",
      "cut-off.ogg",
    ]);
  });

  it("are set aside when their session never had their run", async () => {
    await writeUnregisteredClip("stray");
    worker.registerLateAudioSegments.mockResolvedValue({ refused: [], unusable: ["stray"] });
    await saveUnsavedClips("session-1", null, sessionDir);
    expect(await readdir(path.join(sessionDir, "clips"))).toEqual([]);
    expect(await readdir(path.join(sessionDir, "unusable"))).toHaveLength(2);
  });

  it("keep their old sidecar when a crash cuts off the new one", async () => {
    const { sidecar } = await writeUnregisteredClip("one");
    await writeFile(`${sidecar}.tmp`, "{");
    await saveUnsavedClips("session-1", "run-1", sessionDir);
    expect(worker.registerLateAudioSegments).toHaveBeenCalledOnce();
    db.getSegmentAudioStatuses.mockResolvedValue([{ segmentId: "one", audioStatus: "failed" }]);
    await removeSavedClips("session-1", sessionDir);
    expect(await readdir(path.join(sessionDir, "clips"))).toEqual(["one.ogg"]);
  });

  it("are cleared without registering when they hold no usable audio", async () => {
    const { clip, sidecar } = await writeUnregisteredClip("empty", 10);
    await saveUnsavedClips("session-1", "run-1", sessionDir);
    expect(worker.registerLateAudioSegments).not.toHaveBeenCalled();
    expect(existsSync(clip)).toBe(false);
    expect(existsSync(sidecar)).toBe(false);
  });

  it("leaves alone those still being recorded or of another run, and sets aside a damaged sidecar's", async () => {
    const live = await writeUnregisteredClip("live");
    const other = await writeUnregisteredClip("other", 2048, "run-0");
    const damaged = await writeClip("damaged");
    await writeFile(sidecarPath(damaged), "{");

    await saveUnsavedClips("session-1", "run-1", sessionDir, { skip: new Set(["live"]) });
    db.getSegmentAudioStatuses.mockResolvedValue([]);
    await removeSavedClips("session-1", sessionDir);

    expect(worker.registerLateAudioSegments).not.toHaveBeenCalled();
    for (const file of [live.clip, live.sidecar, other.clip, other.sidecar]) {
      expect(existsSync(file)).toBe(true);
    }
    // Nothing says whose it is. Its audio is kept, but holds nothing up.
    expect(existsSync(damaged)).toBe(false);
    expect((await readdir(path.join(sessionDir, "unusable"))).toSorted()).toEqual([
      "damaged.json",
      "damaged.ogg",
    ]);
  });

  it("lose a leftover sidecar once their segment is known", async () => {
    const { clip, sidecar } = await writeUnregisteredClip("ready");
    db.getSegmentAudioStatuses.mockResolvedValue([{ segmentId: "ready", audioStatus: "ready" }]);
    await removeSavedClips("session-1", sessionDir);
    expect(existsSync(clip)).toBe(false);
    expect(existsSync(sidecar)).toBe(false);
    expect(existsSync(sessionDir)).toBe(false);
  });
});

describe("a clip the disk can't read for now", () => {
  it.each([
    ["failed", null],
    ["recording", null],
    ["recording", "run-1"],
    ["failed", "run-1"],
  ])("is left alone, and saved the next time (%s, run %s)", async (status, runId) => {
    const clip = await writeClip("one", 50_000);
    db.getAudioSegmentsForRecovery.mockResolvedValue([segment("one", status)]);
    db.getSegmentAudioStatuses.mockResolvedValue([{ segmentId: "one", audioStatus: status }]);
    unreadable.add(clip);

    await saveUnsavedClips("session-1", runId, sessionDir);
    await removeSavedClips("session-1", sessionDir);

    expect(existsSync(clip)).toBe(true);
    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    expect(db.markSegmentAudioFailed).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(clip),
      expect.objectContaining({ code: "EIO" }),
    );

    unreadable.clear();
    await saveUnsavedClips("session-1", runId, sessionDir);
    expect(worker.completeAudioSegment).toHaveBeenCalledOnce();
  });

  it("keeps its sidecar, and is registered the next time", async () => {
    const { clip, sidecar } = await writeUnregisteredClip("one");
    worker.registerLateAudioSegments.mockResolvedValue({ refused: [], unusable: [] });
    db.getAudioSegmentsForRecovery.mockResolvedValue([]);
    db.getSegmentAudioStatuses.mockResolvedValue([]);
    unreadable.add(clip);

    await saveUnsavedClips("session-1", "run-1", sessionDir);
    await removeSavedClips("session-1", sessionDir);
    expect([existsSync(clip), existsSync(sidecar)]).toEqual([true, true]);
    expect(worker.registerLateAudioSegments).not.toHaveBeenCalled();

    unreadable.clear();
    await saveUnsavedClips("session-1", "run-1", sessionDir);
    expect(worker.registerLateAudioSegments).toHaveBeenCalledOnce();
  });

  it("is not lost when their folder can't be listed", async () => {
    const { clip, sidecar } = await writeUnregisteredClip("one");
    db.getAudioSegmentsForRecovery.mockResolvedValue([]);
    db.getSegmentAudioStatuses.mockResolvedValue([]);
    unreadable.add(path.join(sessionDir, "clips"));

    // Rejects, so that the session isn't closed without them.
    await expect(saveUnsavedClips("session-1", null, sessionDir)).rejects.toThrow("EIO");
    await removeSavedClips("session-1", sessionDir);

    expect([existsSync(clip), existsSync(sidecar)]).toEqual([true, true]);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("could not check clips"),
      expect.objectContaining({ code: "EIO" }),
    );
  });
});

describe("clips whose folder is missing", () => {
  // As it is while the disk with the recordings isn't mounted.
  const unmount = () => rename(sessionDir, `${sessionDir}-elsewhere`);
  const mount = async () => {
    await rm(sessionDir, { recursive: true, force: true });
    await rename(`${sessionDir}-elsewhere`, sessionDir);
  };
  afterEach(() => rm(`${sessionDir}-elsewhere`, { recursive: true, force: true }));

  it.each([
    ["when the session closes", "run-1"],
    ["after it closed", null],
  ])("are neither discarded nor given up, and saved once it is back, %s", async (_when, runId) => {
    const file = await writeClip("clip");
    db.getAudioSegmentsForRecovery.mockResolvedValue([segment("clip", "recording")]);
    db.getSegmentAudioStatuses.mockResolvedValue([{ segmentId: "clip", audioStatus: "recording" }]);
    await unmount();
    await saveUnsavedClips("session-1", runId, sessionDir);
    await removeSavedClips("session-1", sessionDir);
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    expect(db.markSegmentAudioFailed).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("is missing"));

    await mount();
    await saveUnsavedClips("session-1", runId, sessionDir);
    expect(worker.completeAudioSegment.mock.calls.map(([, , saved]) => saved)).toEqual([file]);
  });

  it("keep their place when the session went on in a new folder", async () => {
    await unmount();
    makeClipFolder(sessionDir, true);
    const now = new Date(Date.now() + 1_000).toISOString();
    db.getAudioSegmentsForRecovery.mockResolvedValue([
      segment("earlier", "recording"),
      { ...segment("since", "recording"), timestamp: now },
    ]);
    await saveUnsavedClips("session-1", "run-1", sessionDir);
    expect(worker.discardAudioSegment).not.toHaveBeenCalled();
    expect(db.markSegmentAudioFailed.mock.calls.map(([, , id]) => id)).toEqual(["since"]);
  });

  it("may be someone's nobody knows of", async () => {
    db.getAudioSegmentsForRecovery.mockResolvedValue([]);
    await unmount();
    const speakers = () => listSidecarSpeakers(sessionDir);
    expect((await speakers()).complete).toBe(false);
    makeClipFolder(sessionDir, true);
    expect((await speakers()).complete).toBe(false);
  });

  it("keep the folder while one that has no file isn't settled yet", async () => {
    db.getSegmentAudioStatuses.mockResolvedValue([{ segmentId: "clip", audioStatus: "recording" }]);
    await removeSavedClips("session-1", sessionDir);
    expect(existsSync(path.join(sessionDir, "clips"))).toBe(true);
  });

  it("leave nothing of the folder made again once all are settled", async () => {
    await rm(sessionDir, { recursive: true });
    makeClipFolder(sessionDir, true);
    db.getSegmentAudioStatuses.mockResolvedValue([{ segmentId: "clip", audioStatus: "failed" }]);
    await removeSavedClips("session-1", sessionDir);
    expect(existsSync(sessionDir)).toBe(false);
  });
});

describe("removeSavedClips", () => {
  it("keeps the clips that are the only copy of their audio", async () => {
    const failed = await writeClip("failed");
    const recording = await writeClip("recording");
    const ready = await writeClip("ready");
    const discarded = await writeClip("discarded");
    const unknown = await writeClip("unknown");
    db.getSegmentAudioStatuses.mockResolvedValue([
      { segmentId: "failed", audioStatus: "failed" },
      { segmentId: "recording", audioStatus: "recording" },
      { segmentId: "ready", audioStatus: "ready" },
      { segmentId: "discarded", audioStatus: "discarded" },
    ]);

    await removeSavedClips("session-1", sessionDir);

    expect(existsSync(failed)).toBe(true);
    expect(existsSync(recording)).toBe(true);
    expect(existsSync(ready)).toBe(false);
    expect(existsSync(discarded)).toBe(false);
    // The database has never confirmed this one, so nobody may delete it.
    expect(existsSync(unknown)).toBe(false);
    expect(existsSync(path.join(sessionDir, "unusable", "unknown.ogg"))).toBe(true);
  });

  it("removes the session directory once every clip is saved", async () => {
    await writeClip("ready");
    openRestartNote(sessionDir).write();
    db.getSegmentAudioStatuses.mockResolvedValue([{ segmentId: "ready", audioStatus: "ready" }]);

    await removeSavedClips("session-1", sessionDir);

    expect(existsSync(sessionDir)).toBe(false);
  });

  it("deletes nothing when the database can't say which clips are saved", async () => {
    const ready = await writeClip("ready");
    db.getSegmentAudioStatuses.mockRejectedValue(new Error("db down"));

    await removeSavedClips("session-1", sessionDir);

    expect(existsSync(ready)).toBe(true);
  });
});

describe("saving earlier clips while the session records again", () => {
  it("leaves alone a clip that began meanwhile, though it has no audio yet", async () => {
    await writeUnregisteredClip("earlier");
    db.getAudioSegmentsForRecovery.mockResolvedValue([]);
    worker.registerLateAudioSegments.mockResolvedValue({ refused: [], unusable: [] });
    const startedHere = new Set<string>();
    const saving = saveUnsavedClips("session-1", "run-1", sessionDir, { skip: startedHere });
    // The clips have not been listed yet.
    startedHere.add("new");
    const { clip, sidecar } = await writeUnregisteredClip("new", 0);
    await saving;
    expect([existsSync(clip), existsSync(sidecar)]).toEqual([true, true]);
  });
});

describe("listSidecarSpeakers", () => {
  it("names everyone with a clip Postgres doesn't have, and when the last one ended", async () => {
    await writeUnregisteredClip("unregistered");
    await writeClip("registered");
    expect(await listSidecarSpeakers(sessionDir)).toEqual({
      userIds: new Set(["user-1"]),
      lastClipAt: new Date("2026-01-01T00:00:05.000Z"),
      complete: true,
    });
  });

  it("goes by the start of a clip whose end is earlier", async () => {
    const { sidecar } = await writeUnregisteredClip("one");
    const ref = JSON.parse(readFileSync(sidecar, "utf8"));
    await writeFile(sidecar, JSON.stringify({ ...ref, endedAt: "2025-12-31T23:59:59.000Z" }));
    expect(await listSidecarSpeakers(sessionDir)).toMatchObject({
      lastClipAt: new Date("2026-01-01T00:00:00.000Z"),
    });
  });

  it("says when a sidecar can't be read", async () => {
    const { sidecar } = await writeUnregisteredClip("damaged");
    await writeFile(sidecar, "{");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await listSidecarSpeakers(sessionDir)).toMatchObject({ complete: false });
  });

  it("says when the disk can't list the clips", async () => {
    await writeUnregisteredClip("one");
    unreadable.add(path.join(sessionDir, "clips"));
    expect(await listSidecarSpeakers(sessionDir)).toMatchObject({ complete: false });
  });

  it("leaves out the clips this process began, whatever the clock said", async () => {
    await writeUnregisteredClip("own");
    expect(await listSidecarSpeakers(sessionDir, new Set(["own"]))).toEqual({
      userIds: new Set(),
      lastClipAt: null,
      complete: true,
    });
  });

  it("counts a stranger's clip only for when the last one was", async () => {
    await writeUnregisteredClip("theirs");
    expect(await listSidecarSpeakers(sessionDir, new Set(), new Set(["theirs"]))).toEqual({
      userIds: new Set(),
      lastClipAt: new Date("2026-01-01T00:00:05.000Z"),
      complete: true,
    });
  });
});

describe("clips noted as being removed", () => {
  beforeEach(() => {
    noteRemovedClips(sessionDir, ["stranger"], ["alice"]);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("are neither registered nor saved", async () => {
    await writeUnregisteredClip("stranger");
    db.getAudioSegmentsForRecovery.mockResolvedValue([segment("stranger", "failed")]);
    await saveUnsavedClips("session-1", null, sessionDir);
    expect(worker.registerLateAudioSegments).not.toHaveBeenCalled();
    expect(worker.completeAudioSegment).not.toHaveBeenCalled();
  });

  it("go from disk and Postgres, and then the note", async () => {
    const { clip, sidecar } = await writeUnregisteredClip("stranger");
    worker.removeAudioSegments.mockRejectedValueOnce(new Error("database down"));
    await expect(finishRemovingClips("session-1", sessionDir)).rejects.toThrow("database down");
    expect(readRemovedClips(sessionDir)).toEqual(["stranger"]);

    await finishRemovingClips("session-1", sessionDir);
    expect([existsSync(clip), existsSync(sidecar)]).toEqual([false, false]);
    expect(worker.removeAudioSegments).toHaveBeenLastCalledWith(
      "session-1",
      ["stranger"],
      expect.any(String),
    );
    expect(readRemovedClips(sessionDir)).toBeNull();
  });

  describe("on a list that is damaged", () => {
    const listFile = () => path.join(sessionDir, "removed-clips.json");
    const kept = (id: string) => existsSync(path.join(sessionDir, "unusable", `${id}.ogg`));

    beforeEach(async () => {
      noteRemovedClips(sessionDir, ["stranger"], ["user-1"]);
      worker.registerLateAudioSegments.mockResolvedValue({ refused: [], unusable: [] });
      const { clip, ref } = await writeUnregisteredClip("stranger");
      writeSidecar(clip, "run-1", { ...ref, userId: "mallory" });
      await writeUnregisteredClip("late");
      await writeClip("failed");
      await writeClip("stranger-failed");
      await writeClip("nobody-knows");
      db.getAudioSegmentsForRecovery.mockResolvedValue([
        segment("failed", "failed"),
        segment("stored", "ready"),
        { ...segment("stranger-failed", "failed"), userId: "mallory" },
        { ...segment("stranger-stored", "ready"), userId: "mallory" },
      ]);
    });

    it.each(["", '["str', "{}", "[]", "[1]", "null"])(
      "save only the clips of the session's people (%j)",
      async (damaged) => {
        await writeFile(listFile(), damaged);
        await saveUnsavedClips("session-1", null, sessionDir);
        const [[, , registered]] = worker.registerLateAudioSegments.mock.calls as [
          [string, string, { segmentId: string }[]],
        ];
        expect(registered.map((ref) => ref.segmentId)).toEqual(["late"]);
        expect(worker.completeAudioSegment.mock.calls.map(([, , file]) => file)).toEqual([
          path.join(sessionDir, "clips", "failed.ogg"),
        ]);
      },
    );

    it("keep the others on disk, out of the session, and then the list goes", async () => {
      await writeFile(listFile(), "");
      worker.removeAudioSegments.mockRejectedValueOnce(new Error("database down"));
      await expect(finishRemovingClips("session-1", sessionDir)).rejects.toThrow("database down");
      expect(readRemovedClips(sessionDir)).toBe("damaged");

      await finishRemovingClips("session-1", sessionDir);
      expect(["stranger", "stranger-failed", "nobody-knows"].map(kept)).toEqual([true, true, true]);
      expect(["failed", "late"].map(kept)).toEqual([false, false]);
      const removed = worker.removeAudioSegments.mock.calls[0]![1] as string[];
      expect(removed.toSorted()).toEqual([
        "nobody-knows",
        "stranger",
        "stranger-failed",
        "stranger-stored",
      ]);
      expect(readRemovedClips(sessionDir)).toBeNull();
      expect(await readdir(sessionDir)).toEqual(
        expect.not.arrayContaining(["session-people.json"]),
      );
    });

    const clipsLeft = async () => (await readdir(path.join(sessionDir, "clips"))).toSorted();
    it.each([
      ["the list, which is whole", "removed-clips.json", null],
      ["the people", "session-people.json", ""],
      ["the folder of clips", "clips", ""],
      ["a clip's sidecar", "clips/late.json", ""],
    ])("change nothing while the disk can't read %s", async (_what, file, content) => {
      if (content !== null) await writeFile(listFile(), content);
      const before = await clipsLeft();
      Object.assign(failing, { path: path.join(sessionDir, file), code: "EMFILE" });
      await expect(finishRemovingClips("session-1", sessionDir)).rejects.toThrow();
      await expect(saveUnsavedClips("session-1", null, sessionDir)).rejects.toThrow();
      failing.path = "";
      // Nothing discarded, deleted or moved, and it is tried again.
      expect(await clipsLeft()).toEqual(before);
      expect(existsSync(path.join(sessionDir, "unusable"))).toBe(false);
      expect(worker.removeAudioSegments).not.toHaveBeenCalled();
      expect(worker.registerLateAudioSegments).not.toHaveBeenCalled();
      expect(readRemovedClips(sessionDir)).not.toBeNull();
      await saveUnsavedClips("session-1", null, sessionDir);
      expect(worker.registerLateAudioSegments).toHaveBeenCalledOnce();
    });

    it("name the list the disk can't read, which somebody may have to repair", () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      Object.assign(failing, { path: listFile(), code: "EMFILE" });
      expect(() => readRemovedClips(sessionDir)).toThrow("EMFILE");
      expect(logged).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(listFile()),
        expect.any(Error),
      );
    });

    it("neither discard nor delete one that can't be moved, and move it later", async () => {
      await writeFile(listFile(), "");
      const target = path.join(sessionDir, "unusable", "stranger-failed.ogg");
      Object.assign(failing, { path: target, code: "ENOSPC" });
      expect(await finishRemovingClips("session-1", sessionDir)).toBe(true);
      const discarded = () => worker.removeAudioSegments.mock.calls.at(-1)![1] as string[];
      expect(discarded().toSorted()).toEqual(["nobody-knows", "stranger", "stranger-stored"]);
      expect(readRemovedClips(sessionDir)).toBe("damaged");
      db.getSegmentAudioStatuses.mockResolvedValue([segment("stranger-failed", "failed")]);
      await removeSavedClips("session-1", sessionDir);
      expect(await clipsLeft()).toContain("stranger-failed.ogg");

      failing.path = "";
      await finishRemovingClips("session-1", sessionDir);
      expect(kept("stranger-failed")).toBe(true);
      expect(discarded()).toContain("stranger-failed");
      expect(readRemovedClips(sessionDir)).toBeNull();
    });

    it("keep the session open while a stored one can't be moved", async () => {
      await writeFile(listFile(), "");
      await writeClip("stranger-stored");
      const target = path.join(sessionDir, "unusable", "stranger-stored.ogg");
      Object.assign(failing, { path: target, code: "ENOSPC" });
      await expect(finishRemovingClips("session-1", sessionDir)).rejects.toThrow("stored clips");
      expect(worker.removeAudioSegments.mock.calls[0]![1]).not.toContain("stranger-stored");
      expect(await clipsLeft()).toContain("stranger-stored.ogg");
    });

    it("leave what is stored alone when nobody can say who was in the session", async () => {
      await writeFile(listFile(), "");
      await writeFile(path.join(sessionDir, "session-people.json"), "");
      await saveUnsavedClips("session-1", null, sessionDir);
      expect(worker.registerLateAudioSegments).not.toHaveBeenCalled();
      expect(worker.completeAudioSegment).not.toHaveBeenCalled();
      await finishRemovingClips("session-1", sessionDir);
      const removed = worker.removeAudioSegments.mock.calls[0]![1] as string[];
      expect(removed.toSorted()).toEqual([
        "failed",
        "late",
        "nobody-knows",
        "stranger",
        "stranger-failed",
      ]);
      expect(removed.every(kept)).toBe(true);
    });
  });

  it("leave nothing of a note that a crash cut short", async () => {
    forgetRemovedClips(sessionDir);
    await writeFile(path.join(sessionDir, "removed-clips.json.tmp"), '["str');
    await writeClip("stored");
    db.getSegmentAudioStatuses.mockResolvedValue([segment("stored", "ready")]);
    await removeSavedClips("session-1", sessionDir);
    expect(existsSync(sessionDir)).toBe(false);
  });

  it("take what was set aside of them along, and nothing of others", async () => {
    const unusable = path.join(sessionDir, "unusable");
    await mkdir(unusable, { recursive: true });
    for (const file of ["stranger-7.ogg", "stranger.ogg", "stranger.json", "player-7.ogg"]) {
      await writeFile(path.join(unusable, file), "audio");
    }
    Object.assign(failing, { path: path.join(unusable, "stranger-7.ogg"), code: "EBUSY" });
    await finishRemovingClips("session-1", sessionDir);
    expect(readRemovedClips(sessionDir)).toEqual(["stranger"]);

    Object.assign(failing, { path: "", code: "" });
    await finishRemovingClips("session-1", sessionDir);
    expect(await readdir(unusable)).toEqual(["player-7.ogg"]);
    expect(readRemovedClips(sessionDir)).toBeNull();

    // An empty folder goes, or it would keep the session's directory.
    noteRemovedClips(sessionDir, ["player"], ["alice"]);
    await finishRemovingClips("session-1", sessionDir);
    expect(existsSync(unusable)).toBe(false);
  });

  it("stay noted while the disk won't delete one", async () => {
    const { clip } = await writeUnregisteredClip("stranger");
    Object.assign(failing, { path: clip, code: "EBUSY" });
    await finishRemovingClips("session-1", sessionDir);
    expect(worker.removeAudioSegments).toHaveBeenCalled();
    expect(readRemovedClips(sessionDir)).toEqual(["stranger"]);
  });
});
