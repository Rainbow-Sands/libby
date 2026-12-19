import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { FIXTURES_DIR, fixtureWorld, loadFixture } from "./fixtures.ts";
import {
  modelDifferences,
  readFixtureRun,
  readRunMeta,
  repeatDirs,
  resumeProblems,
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

test("resumeProblems allows new code but not a new model, prompt or pinning", () => {
  const meta = readRunMeta(BASELINE);
  const later = { ...meta, git: { ...meta.git, commit: "0000000" }, createdAt: "later" };
  expect(resumeProblems(meta, later)).toEqual([]);
  expect(
    resumeProblems(meta, {
      ...later,
      model: { ...meta.model, temperature: 0.7 },
      prompts: { ...meta.prompts, TITLE_SYSTEM: "changed" },
      repeat: meta.repeat + 2,
      stages: ["title"],
      calls: { timeoutSeconds: 60, retries: 0 },
    }),
  ).toEqual([
    `temperature: ${meta.model.temperature} → 0.7`,
    "system prompts changed: TITLE_SYSTEM",
    `repeat: ${meta.repeat} → ${meta.repeat + 2}`,
    "stages: ledger,recap,title,world,links → title",
    `timeout or retries: ${JSON.stringify(meta.calls)} → {"timeoutSeconds":60,"retries":0}`,
  ]);
});
