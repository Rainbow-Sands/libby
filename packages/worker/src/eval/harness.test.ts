import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { FIXTURES_DIR } from "./fixtures.ts";
import { modelDifferences, readRunMeta, scoreRunOutputs } from "./harness.ts";

const BASELINE = path.join(FIXTURES_DIR, "..", "runs", "baseline");

test("the committed baseline is scored with the current checks", () => {
  // eval:compare re-scores both runs, but the committed scorecards and the
  // PR's numbers should match too: run eval:score on the baseline after
  // changing a check.
  const meta = readRunMeta(BASELINE);
  const before = statSync(path.join(BASELINE, "run.json")).mtimeMs;
  for (const card of scoreRunOutputs(BASELINE, meta)) {
    const stored = JSON.parse(
      readFileSync(path.join(BASELINE, card.fixture, "scorecard.json"), "utf8"),
    );
    expect(card).toEqual(stored);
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
