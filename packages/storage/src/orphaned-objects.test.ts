import { beforeEach, describe, expect, test, vi } from "vitest";

// An in-memory orphaned_objects table, oldest first. A deferred row is not due
// again within the test, as an hour's wait would be.
const table = vi.hoisted(() => ({
  rows: [] as {
    id: string;
    kind: "audio" | "artifact";
    bucket: string | null;
    objectKey: string;
    deferred: boolean;
  }[],
}));
const db = vi.hoisted(() => ({
  listOrphanedObjects: vi.fn(async (limit: number) =>
    table.rows
      .filter((row) => !row.deferred)
      .slice(0, limit)
      .map(({ deferred: _deferred, ...row }) => row),
  ),
  forgetOrphanedObjects: vi.fn(async (ids: readonly string[]) => {
    table.rows = table.rows.filter((row) => !ids.includes(row.id));
  }),
  // Sessions use the keys that start with "used/".
  forgetUsedObjects: vi.fn(async (objects: readonly { id: string; objectKey: string }[]) => {
    const used = objects.filter((object) => object.objectKey.startsWith("used/"));
    table.rows = table.rows.filter((row) => !used.some((object) => object.id === row.id));
    return objects.filter((object) => !used.includes(object));
  }),
  deferOrphanedObjects: vi.fn(async (ids: readonly string[]) => {
    for (const row of table.rows) if (ids.includes(row.id)) row.deferred = true;
  }),
}));
vi.mock("@rainbot/db", () => db);

const { removeOrphanedObjects, sweepOrphanedObjects } = await import("./orphaned-objects.ts");

function stores(refuse: (keys: readonly string[], bucket?: string) => Promise<string[]>) {
  const audio = { deleteObjects: vi.fn(refuse) };
  const artifacts = { deleteObjects: vi.fn(refuse) };
  return { audio, artifacts, stores: { audio: () => audio, artifacts: () => artifacts } };
}

const audio = (id: string) => ({ id, kind: "audio" as const, bucket: null, objectKey: `a/${id}` });
const artifact = (id: string, bucket = "libby-artifacts") => ({
  id,
  kind: "artifact" as const,
  bucket,
  objectKey: `t/${id}`,
});
const store = (...objects: ReturnType<typeof audio | typeof artifact>[]) => {
  table.rows.push(...objects.map((object) => ({ ...object, deferred: false })));
};
const ids = () => table.rows.map((row) => row.id);

beforeEach(() => {
  vi.clearAllMocks();
  table.rows = [];
});

describe("removeOrphanedObjects", () => {
  test("removes each bucket's objects, forgets those removed and puts off the rest", async () => {
    store(audio("1"), artifact("2"), artifact("3"));
    const s = stores(async (keys) => keys.filter((key) => key === "t/2"));
    const left = await removeOrphanedObjects([audio("1"), artifact("2"), artifact("3")], s.stores);
    expect(s.audio.deleteObjects).toHaveBeenCalledWith(["a/1"]);
    expect(s.artifacts.deleteObjects).toHaveBeenCalledWith(["t/2", "t/3"], "libby-artifacts");
    expect(left).toEqual(["t/2"]);
    expect(db.forgetOrphanedObjects).toHaveBeenCalledWith(["1", "3"]);
    expect(db.deferOrphanedObjects).toHaveBeenCalledWith(["2"]);
  });

  test("puts off every object of a bucket storage could not be reached for", async () => {
    store(audio("1"), artifact("2"));
    const s = stores(async (keys) => {
      if (keys.includes("a/1")) throw new Error("connection refused");
      return [];
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const left = await removeOrphanedObjects([audio("1"), artifact("2")], s.stores);
    expect(left).toEqual(["a/1"]);
    expect(db.forgetOrphanedObjects).toHaveBeenCalledWith(["2"]);
    expect(db.deferOrphanedObjects).toHaveBeenCalledWith(["1"]);
  });
});

describe("sweepOrphanedObjects", () => {
  test("works through full batches until nothing due is left", async () => {
    store(audio("1"), audio("2"), audio("3"), audio("4"), audio("5"));
    const s = stores(async (keys) => keys.filter((key) => key === "a/4"));
    expect(await sweepOrphanedObjects(s.stores, 2)).toEqual({ removed: 4, left: 1 });
    expect(ids()).toEqual(["4"]);
  });

  test("keeps a file that a session uses by now", async () => {
    store(audio("1"), { ...audio("2"), objectKey: "used/2" }, audio("3"));
    const s = stores(async () => []);
    expect(await sweepOrphanedObjects(s.stores, 2)).toEqual({ removed: 2, left: 0 });
    expect(s.audio.deleteObjects.mock.calls).toEqual([[["a/1"]], [["a/3"]]]);
    expect(ids()).toEqual([]);
  });

  // From PR #78's second review: a full batch of objects storage always
  // refuses (AccessDenied on an old bucket, say) must not starve newer ones.
  test("a full batch of objects storage always refuses doesn't starve newer ones", async () => {
    for (let i = 0; i < 1000; i++) store({ ...audio(`p${i}`), objectKey: `poison/${i}` });
    store({ ...audio("good"), objectKey: "good/clip.ogg" });
    const s = stores(async (keys) => keys.filter((key) => key.startsWith("poison/")));
    expect(await sweepOrphanedObjects(s.stores)).toEqual({ removed: 1, left: 1000 });
    expect(ids()).not.toContain("good");
    expect(ids()).toHaveLength(1000);
  });

  test("a bucket that refuses everything doesn't stop other buckets", async () => {
    store(artifact("1", "gone-bucket"), audio("2"));
    const s = stores(async () => []);
    s.artifacts.deleteObjects.mockRejectedValue(new Error("NoSuchBucket"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await sweepOrphanedObjects(s.stores)).toEqual({ removed: 1, left: 1 });
    expect(ids()).toEqual(["1"]);
  });
});
