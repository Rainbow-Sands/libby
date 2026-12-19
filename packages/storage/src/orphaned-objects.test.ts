import { beforeEach, describe, expect, test, vi } from "vitest";

const db = vi.hoisted(() => ({
  forgetOrphanedObjects: vi.fn(),
  listOrphanedObjects: vi.fn(),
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

beforeEach(() => {
  vi.clearAllMocks();
});

describe("removeOrphanedObjects", () => {
  test("removes each bucket's objects and forgets only those storage removed", async () => {
    const s = stores(async (keys) => keys.filter((key) => key === "t/2"));
    const left = await removeOrphanedObjects([audio("1"), artifact("2"), artifact("3")], s.stores);
    expect(s.audio.deleteObjects).toHaveBeenCalledWith(["a/1"]);
    expect(s.artifacts.deleteObjects).toHaveBeenCalledWith(["t/2", "t/3"], "libby-artifacts");
    expect(left).toEqual(["t/2"]);
    expect(db.forgetOrphanedObjects).toHaveBeenCalledWith(["1", "3"]);
  });

  test("keeps every object of a bucket storage could not be reached for", async () => {
    const s = stores(async (keys) => {
      if (keys.includes("a/1")) throw new Error("connection refused");
      return [];
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const left = await removeOrphanedObjects([audio("1"), artifact("2")], s.stores);
    expect(left).toEqual(["a/1"]);
    expect(db.forgetOrphanedObjects).toHaveBeenCalledWith(["2"]);
  });
});

describe("sweepOrphanedObjects", () => {
  test("works through full batches and stops at the first failure", async () => {
    db.listOrphanedObjects
      .mockResolvedValueOnce([audio("1"), audio("2")])
      .mockResolvedValueOnce([audio("3"), audio("4")])
      .mockResolvedValueOnce([audio("5")]);
    const s = stores(async (keys) => keys.filter((key) => key === "a/4"));
    expect(await sweepOrphanedObjects(s.stores, 2)).toEqual({ removed: 3, left: 1 });
    expect(db.listOrphanedObjects).toHaveBeenCalledTimes(2);
  });

  test("stops once nothing is left", async () => {
    db.listOrphanedObjects.mockResolvedValueOnce([audio("1")]);
    const s = stores(async () => []);
    expect(await sweepOrphanedObjects(s.stores, 2)).toEqual({ removed: 1, left: 0 });
  });
});
