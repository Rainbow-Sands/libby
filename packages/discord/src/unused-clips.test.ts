import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ getClosedSessionDirs: vi.fn(), saveUnusedClips: vi.fn() }));
vi.mock("@rainbot/db", () => db);
const recording = vi.hoisted(() => ({ getActiveSessions: vi.fn() }));
vi.mock("./recording.ts", () => recording);

const { nameRecordingsDisk } = await import("./clip-folder.ts");
const { noteRemovedClips } = await import("./removed-clips.ts");
const { noteAllUnusedClips } = await import("./unused-clips.ts");

let root: string;
const dir = (id: string) => path.join(root, "guild-1", id);
const folder = (id: string) => path.join(dir(id), "unusable");
// What the last pass told the database, by session.
const saved = () =>
  Object.fromEntries(
    (
      (db.saveUnusedClips.mock.lastCall?.[0] ?? []) as { sessionId: string; segmentIds: string[] }[]
    ).map(({ sessionId, segmentIds }) => [sessionId, segmentIds.toSorted()]),
  );

async function setAside(id: string, ...files: string[]) {
  await mkdir(folder(id), { recursive: true });
  for (const file of files)
    await writeFile(
      path.join(folder(id), file),
      Buffer.alloc(file.startsWith("short") ? 1023 : 1024),
    );
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  root = await mkdtemp(path.join(tmpdir(), "unused-clips-"));
  recording.getActiveSessions.mockReturnValue([]);
  db.getClosedSessionDirs.mockImplementation(async (_guild: string, ids: string[]) =>
    ids.filter((id) => id !== "open").map((id) => ({ id, sessionDir: dir(id) })),
  );
});

afterEach(() => rm(root, { recursive: true, force: true }));

describe("noteAllUnusedClips", () => {
  it("lists the clips of closed sessions, not what lies beside them", async () => {
    await setAside("s1", "a.ogg", "a.json", "b.ogg", "b-1234.ogg", "short.ogg");
    await setAside("s2", "c.ogg");
    await setAside("open", "d.ogg");
    await setAside("live", "e.ogg");
    recording.getActiveSessions.mockReturnValue([{ sessionId: "live" }]);
    await noteAllUnusedClips(root);
    expect(saved()).toEqual({ s1: ["a", "b", "b-1234"], s2: ["c"] });
  });

  it("leaves out a stranger's that is still to be deleted, and nobody else's", async () => {
    const files = ["stranger.ogg", "stranger-7.ogg", "stranger2.ogg", "player.ogg", "player-7.ogg"];
    await setAside("s1", ...files);
    noteRemovedClips(dir("s1"), ["stranger", "deleted"], ["alice"]);
    // Nobody knows whose these are, and they are kept.
    await setAside("damaged", "a.ogg");
    await writeFile(path.join(dir("damaged"), "removed-clips.json"), '["a');
    // It may name some, once it can be read.
    await setAside("unreadable", "a.ogg");
    await mkdir(path.join(dir("unreadable"), "removed-clips.json"));
    await noteAllUnusedClips(root);
    expect(saved()).toEqual({ s1: ["player", "player-7", "stranger2"], damaged: ["a"] });
  });

  it("says that none are left once the folder is empty or gone", async () => {
    await setAside("emptied");
    await mkdir(dir("without"), { recursive: true });
    await noteAllUnusedClips(root);
    expect(saved()).toEqual({ emptied: [], without: [] });
  });

  it("says nothing of a folder the disk can't read, nor of a directory that isn't there", async () => {
    await setAside("s1", "a.ogg");
    // Not a folder: reading it fails with something else than "not found".
    await mkdir(dir("broken"), { recursive: true });
    await writeFile(folder("broken"), "");
    await setAside("moved", "b.ogg");
    db.getClosedSessionDirs.mockImplementation(async (_guild: string, ids: string[]) =>
      ids.map((id) => ({ id, sessionDir: id === "moved" ? "/elsewhere/moved" : dir(id) })),
    );
    await noteAllUnusedClips(root);
    expect(saved()).toEqual({ s1: ["a"] });
    // The whole volume is missing.
    db.saveUnusedClips.mockClear();
    await rename(root, `${root}-away`);
    await noteAllUnusedClips(root);
    await rename(`${root}-away`, root);
    expect(db.saveUnusedClips).not.toHaveBeenCalled();
  });

  it("keeps the count while another disk is there than the session's, or none", async () => {
    const disk = nameRecordingsDisk(root);
    db.getClosedSessionDirs.mockImplementation(async (_guild: string, ids: string[]) =>
      ids.map((id) => ({ id, sessionDir: dir(id), recordingsDisk: disk })),
    );
    await setAside("s1", "a.ogg");
    await noteAllUnusedClips(root);
    expect(saved()).toEqual({ s1: ["a"] });

    // On the bare mount point, where Libby made the directory again.
    await rename(root, `${root}-away`);
    await setAside("s1");
    db.saveUnusedClips.mockClear();
    await noteAllUnusedClips(root);
    nameRecordingsDisk(root);
    await noteAllUnusedClips(root);
    expect(db.saveUnusedClips).not.toHaveBeenCalled();
    // New ones there are told all the same.
    await setAside("s1", "b.ogg");
    await noteAllUnusedClips(root);
    expect(db.saveUnusedClips.mock.lastCall).toEqual([
      [{ sessionId: "s1", segmentIds: ["b"], onAnotherDisk: true }],
    ]);

    // The disk is back, and an admin empties the folder.
    await rm(root, { recursive: true });
    await rename(`${root}-away`, root);
    await rm(path.join(folder("s1"), "a.ogg"));
    await noteAllUnusedClips(root);
    expect(db.saveUnusedClips.mock.lastCall).toEqual([[{ sessionId: "s1", segmentIds: [] }]]);
  });

  it("never rejects, and goes on with the next server", async () => {
    await setAside("s1", "a.ogg");
    await mkdir(path.join(root, "guild-0", "s0"), { recursive: true });
    db.saveUnusedClips.mockRejectedValueOnce(new Error("database down"));
    await noteAllUnusedClips(root);
    db.getClosedSessionDirs.mockRejectedValueOnce(new Error("database down"));
    await noteAllUnusedClips(root);
    expect(saved()).toEqual({ s1: ["a"] });
  });
});
