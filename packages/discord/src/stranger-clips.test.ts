import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readStrangerClips, trackStrangerClips } from "./stranger-clips.ts";

let dir: string;
const known = new Set<string>();
const track = () => trackStrangerClips(dir, (id) => known.has(id));

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "strangers-"));
  known.clear();
  known.add("alice");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it("notes only the clips of people nobody knows, until they are part of the session", async () => {
  const clips = track();
  clips.add("a", "alice");
  expect(await readdir(dir)).toEqual([]);
  clips.add("m", "mallory");
  // Of the next process, which goes on with them.
  const next = track();
  next.add("b", "bob");
  expect([...readStrangerClips(dir)]).toEqual([
    ["m", "mallory"],
    ["b", "bob"],
  ]);
  known.add("mallory");
  next.update();
  expect([...readStrangerClips(dir)]).toEqual([["b", "bob"]]);
  known.add("bob");
  next.update();
  expect(await readdir(dir)).toEqual([]);
});

it("tries again when the disk refused the note", async () => {
  const clips = track();
  await rm(dir, { recursive: true });
  clips.add("m", "mallory");
  expect(console.error).toHaveBeenCalledOnce();
  await mkdir(dir);
  clips.update();
  expect(readStrangerClips(dir).get("m")).toBe("mallory");
});

it("leaves a note that can't be read as it is, and goes on with it later", async () => {
  const file = path.join(dir, "stranger-clips.json");
  await mkdir(file);
  const clips = track();
  clips.add("b", "bob");
  expect(console.error).toHaveBeenCalled();
  expect(await readdir(dir)).toEqual(["stranger-clips.json"]);
  await rm(file, { recursive: true });
  await writeFile(file, JSON.stringify({ m: "mallory" }));
  clips.update();
  expect([...readStrangerClips(dir)]).toEqual([
    ["m", "mallory"],
    ["b", "bob"],
  ]);
});

it.each(["", "{", "null", "[1]", '{"m":1}'])("takes a damaged note for none: %s", async (text) => {
  await writeFile(path.join(dir, "stranger-clips.json"), text);
  expect(readStrangerClips(dir).size).toBe(0);
  expect(console.error).toHaveBeenCalledOnce();
});
