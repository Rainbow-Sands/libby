import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { FIXTURES_DIR, fixtureWorld, loadFixture } from "./fixtures.ts";
import {
  modelDifferences,
  readFixtureRun,
  readRunMeta,
  repeatDirs,
  copiedSource,
  provenanceWarnings,
  resumedAcrossCode,
  resumeProblems,
  scoreRunFolder,
  scoreRunOutputs,
  worldAfterSession,
} from "./harness.ts";

const BASELINE = path.join(FIXTURES_DIR, "..", "runs", "baseline");

test("the committed baseline is scored with the current checks", () => {
  // eval:compare re-scores both runs, but the committed scorecards and the
  // PR's numbers should match too: run eval:score on the baseline after
  // changing a check.
  const meta = readRunMeta(BASELINE);
  const before = statSync(path.join(BASELINE, "run.json")).mtimeMs;
  for (const { fixture, cards } of scoreRunOutputs(BASELINE, meta)) {
    const folders = repeatDirs(BASELINE, fixture);
    expect(cards).toHaveLength(meta.repeat);
    cards.forEach((card, index) => {
      const stored = JSON.parse(readFileSync(path.join(folders[index]!, "scorecard.json"), "utf8"));
      expect(card).toEqual(stored);
    });
  }
  // Scoring for a comparison writes nothing.
  expect(statSync(path.join(BASELINE, "run.json")).mtimeMs).toBe(before);
});

test("modelDifferences lists settings that make two runs incomparable", () => {
  const model = readRunMeta(BASELINE).model;
  expect(modelDifferences(model, model)).toEqual([]);
  expect(
    modelDifferences(model, {
      ...model,
      model: "other-model",
      reasoningEffort: "high",
      providerOptions: null,
    }),
  ).toEqual([
    "model: qwen4-35b-a3b → other-model",
    "reasoningEffort: null → high",
    `providerOptions: ${JSON.stringify(model.providerOptions)} → null`,
  ]);
});

test("a misheard name on an established page becomes an alias, not a rename", () => {
  // The baseline model named Magister Venn correctly. Replay its world update
  // as if it had used the misheard spelling, with the correction the right
  // way round (Fen was heard, Venn is meant).
  const fixture = loadFixture("hollowmere");
  const run = readFixtureRun(repeatDirs(BASELINE, "hollowmere")[0]!);
  const update = structuredClone(run.worldUpdate!);
  const venn = update.pages.find((page) => page.page === "magister-venn")!;
  venn.name = "Magister Fen";
  const after = worldAfterSession(fixtureWorld(fixture), update, run.recap!);
  expect(after.renames).toEqual([]);
  const page = after.pages.find((candidate) => candidate.slug === "magister-venn")!;
  expect(page.content.name).toBe("Magister Venn");
  expect(page.content.aliases).toContain("Magister Fen");
});

test("resumeProblems refuses new code, model, prompts or pinning unless forced", () => {
  const meta = readRunMeta(BASELINE);
  expect(resumeProblems(meta, { ...meta, createdAt: "later" })).toEqual([]);
  const later = { ...meta, git: { ...meta.git, commit: "0000000" }, createdAt: "later" };
  expect(resumeProblems(meta, later)).toEqual([
    `code: ${meta.git.commit!.slice(0, 12)} → 0000000 (--force-resume to carry on anyway)`,
  ]);
  expect(resumeProblems(meta, { ...meta, git: { ...meta.git, dirty: true } })).toEqual([
    "uncommitted changes in the repository (--force-resume to carry on anyway)",
  ]);
  expect(resumeProblems(meta, later, { force: true })).toEqual([]);
  expect(
    resumeProblems(
      meta,
      {
        ...later,
        model: { ...meta.model, temperature: 0.7 },
        prompts: { ...meta.prompts, TITLE_SYSTEM: "changed" },
        repeat: meta.repeat + 2,
        stages: ["title"],
        calls: { timeoutSeconds: 60, retries: 0 },
      },
      { force: true },
    ),
  ).toEqual([
    `temperature: ${meta.model.temperature} → 0.7`,
    "system prompts changed: TITLE_SYSTEM",
    `repeat: ${meta.repeat} → ${meta.repeat + 2}`,
    "stages: ledger,recap,title,world,links → title",
    `timeout or retries: ${JSON.stringify(meta.calls)} → {"timeoutSeconds":60,"retries":0}`,
  ]);
});

test("resumedAcrossCode notices a forced or cross-commit resume", () => {
  const meta = readRunMeta(BASELINE);
  expect(resumedAcrossCode(meta)).toBe(false);
  expect(resumedAcrossCode({ ...meta, resumed: [{ at: "later", git: meta.git }] })).toBe(false);
  expect(
    resumedAcrossCode({
      ...meta,
      resumed: [{ at: "later", git: { ...meta.git, commit: "0000000" }, forced: true }],
    }),
  ).toBe(true);
});

test("a copied stage keeps the prompt, model and code that wrote it", () => {
  const from = readRunMeta(BASELINE);
  const source = copiedSource(from, "eval/runs/baseline", 2, "world");
  expect(source).toEqual({
    run: "eval/runs/baseline",
    repeat: 2,
    prompt: from.prompts.WORLD_UPDATE_SYSTEM,
    model: from.model.model,
    commit: from.git.commit,
    dirty: false,
  });
  // A stage the from-run copied itself keeps its original source.
  const pinned = {
    ...from,
    stageSources: { ...from.stageSources, world: source },
  };
  expect(copiedSource(pinned, "eval/runs/title-run", 1, "world")).toEqual(source);
});

test("provenanceWarnings flags copied stages from other prompts, models or code", () => {
  const meta = readRunMeta(BASELINE);
  expect(provenanceWarnings(meta)).toEqual([]);
  const pinned = {
    ...meta,
    git: { ...meta.git, commit: "1111111111" },
    prompts: { ...meta.prompts, WORLD_UPDATE_SYSTEM: "newhash" },
    stages: ["title" as const],
    stageSources: {
      ...meta.stageSources,
      world: { ...copiedSource(meta, "eval/runs/baseline", 1, "world"), model: "other-model" },
    },
  };
  expect(provenanceWarnings(pinned)).toEqual([
    `world (copied from eval/runs/baseline r1) was written with WORLD_UPDATE_SYSTEM ${meta.prompts.WORLD_UPDATE_SYSTEM}, but this code's is newhash`,
    `world (copied from eval/runs/baseline r1) was written by other-model, not ${meta.model.model}`,
    `copied stages were written by other code (world at ${meta.git.commit!.slice(0, 7)}); changes to prompt assembly or clean-up since then are not in them`,
  ]);
});

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("a repeat a run was stopped in is neither scored nor counted", () => {
  // A run stopped during hollowmere r2: r1 finished, r2 has a ledger but no
  // calls.json, and r3 never started.
  const dir = mkdtempSync(path.join(tmpdir(), "eval-run-"));
  temporary.push(dir);
  const meta = readRunMeta(BASELINE);
  const [r1] = repeatDirs(BASELINE, "hollowmere");
  cpSync(r1!, path.join(dir, "hollowmere", "r1"), { recursive: true });
  mkdirSync(path.join(dir, "hollowmere", "r2"), { recursive: true });
  cpSync(path.join(r1!, "ledger.json"), path.join(dir, "hollowmere", "r2", "ledger.json"));
  const hollowmere = meta.fixtures.find((entry) => entry.id === "hollowmere")!;
  const stopped = {
    ...meta,
    fixtures: [{ ...hollowmere, repeats: hollowmere.repeats.slice(0, 1) }],
  };

  expect(repeatDirs(dir, "hollowmere")).toEqual([path.join(dir, "hollowmere", "r1")]);
  const [scored] = scoreRunFolder(dir, stopped);
  expect(scored!.cards).toHaveLength(1);
  expect(readRunMeta(dir).fixtures[0]!.repeats).toHaveLength(1);
  expect(existsSync(path.join(dir, "hollowmere", "r2", "scorecard.json"))).toBe(false);
});
