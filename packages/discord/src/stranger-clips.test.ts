import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clipsToRemove, readStrangerNote, trackStrangerClips } from "./stranger-clips.ts";

let dir: string;
const known = new Set<string>();
let guests: string[] | null = [];
let removable: string[] = [];
const track = () =>
  trackStrangerClips(dir, {
    knows: (id) => known.has(id),
    guests: () => guests,
    removable: () => removable,
  });

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "strangers-"));
  known.clear();
  guests = removable = [];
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
  expect([...readStrangerNote(dir).strangers]).toEqual([
    ["m", "mallory"],
    ["b", "bob"],
  ]);
  known.add("mallory");
  next.update();
  expect([...readStrangerNote(dir).strangers]).toEqual([["b", "bob"]]);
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
  expect(readStrangerNote(dir).strangers.get("m")).toBe("mallory");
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
  expect([...readStrangerNote(dir).strangers]).toEqual([
    ["m", "mallory"],
    ["b", "bob"],
  ]);
});

it.each(["", "{", "null", "[1]", '{"m":1}'])("takes a damaged note for none: %s", async (text) => {
  await writeFile(path.join(dir, "stranger-clips.json"), text);
  expect(readStrangerNote(dir).strangers.size).toBe(0);
  expect(console.error).toHaveBeenCalledOnce();
});

it("reads the note as it was written before it said more", async () => {
  await writeFile(path.join(dir, "stranger-clips.json"), '{"m":"mallory"}');
  expect(readStrangerNote(dir)).toEqual({
    strangers: new Map([["m", "mallory"]]),
    guests: [],
    removable: [],
    seenAt: null,
  });
});

it("says which clips go, unless the process was gone for long or their speaker belongs", () => {
  const clips = track();
  removable = ["m"];
  clips.add("m", "mallory");
  clips.add("b", "bob");
  const note = readStrangerNote(dir);
  const now = note.seenAt!;
  expect(clipsToRemove(note, known)).toEqual(["m"]);
  expect(clipsToRemove(note, new Set(["mallory"]))).toEqual([]);
  const seen = (ms: Partial<typeof now>) =>
    clipsToRemove({ ...note, seenAt: { ...now, ...ms } }, known);
  // Either counter may stand still or begin anew.
  expect(seen({ awake: now.awake - 121_000 })).toEqual([]);
  expect(seen({ up: now.up - 121_000 })).toEqual([]);
  expect(seen({ up: now.up + 60_000 })).toEqual([]);
  expect(seen({ boot: "another" })).toEqual([]);
  // The clock can only make it longer.
  expect(seen({ clock: now.clock - 121_000 })).toEqual([]);
  expect(seen({ clock: now.clock + 3_600_000 })).toEqual(["m"]);
  expect(seen({ clock: now.clock + 3_600_000, awake: now.awake - 121_000 })).toEqual([]);
  expect(clipsToRemove({ ...note, seenAt: null }, known)).toEqual([]);
  expect(seen({ awake: now.awake - 100_000 })).toEqual(["m"]);
});

it.each(["boot", "awake", "up", "clock"])("removes nothing by a note without %s", async (part) => {
  removable = ["m"];
  track().add("m", "mallory");
  const file = path.join(dir, "stranger-clips.json");
  const note = JSON.parse(await readFile(file, "utf8"));
  expect(clipsToRemove(readStrangerNote(dir), known)).toEqual(["m"]);
  delete note.seenAt[part];
  await writeFile(file, JSON.stringify(note));
  expect(clipsToRemove(readStrangerNote(dir), known)).toEqual([]);
});

it("says when the process was last there, for as long as clips may go", () => {
  const clips = track();
  const passed = vi.spyOn(process.hrtime, "bigint");
  passed.mockReturnValue(1_000_000_000n);
  removable = ["m"];
  clips.add("m", "mallory");
  passed.mockReturnValue(61_000_000_000n);
  clips.update();
  expect(readStrangerNote(dir).seenAt!.awake).toBe(1_000);
  clips.stillHere();
  expect(readStrangerNote(dir).seenAt!.awake).toBe(61_000);
  // The next process has looked who is there, or will.
  removable = [];
  track().update();
  expect(readStrangerNote(dir)).toMatchObject({
    removable: [],
    strangers: new Map([["m", "mallory"]]),
  });
});

it("doesn't leave an old note that would take away a clip that stays by now", async () => {
  const file = path.join(dir, "stranger-clips.json");
  const clips = track();
  removable = ["m"];
  guests = ["carol"];
  clips.add("m", "mallory");
  // A disk that takes no new file, but lets others go.
  await mkdir(`${file}.tmp`);
  clips.stillHere();
  expect(clipsToRemove(readStrangerNote(dir), known)).toEqual(["m"]);
  removable = [];
  clips.add("a", "alice");
  expect(await readdir(dir)).toEqual(["stranger-clips.json.tmp"]);
  await rm(`${file}.tmp`, { recursive: true });
  clips.update();
  expect(readStrangerNote(dir)).toMatchObject({ removable: [], guests: ["carol"] });
});

it("keeps the guests, and lets no clip go, while nobody can tell guests from members", () => {
  guests = ["carol"];
  track().update();
  guests = null;
  removable = ["m"];
  const next = track();
  next.add("m", "mallory");
  expect(readStrangerNote(dir)).toMatchObject({
    guests: ["carol"],
    removable: [],
    strangers: new Map([["m", "mallory"]]),
  });
  guests = ["bob", "carol"];
  next.update();
  expect(readStrangerNote(dir)).toMatchObject({ guests: ["bob", "carol"], removable: ["m"] });
});
