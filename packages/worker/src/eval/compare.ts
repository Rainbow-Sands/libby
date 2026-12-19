// Prints two runs' per-check pass rates side by side as markdown, for a PR
// description. Both runs are re-scored with the current checks first, so a
// PR that changes a check compares like with like. Nothing is written.
//
// A pass-rate change is marked **changed** only when Fisher's exact test
// puts it at p ≤ 0.10 (see CHANGE_P in repeats.ts); anything closer is
// within what the same prompts do from one run to the next.
//
//   pnpm --filter @rainbot/worker eval:compare <before-run> <after-run>

import path from "node:path";
import { loadFixture } from "./fixtures.ts";
import { modelDifferences, readRunMeta, scoreRunOutputs, type RunMeta } from "./harness.ts";
import {
  CHANGE_P,
  checkStages,
  compareRates,
  formatRate,
  passedSpread,
  passRates,
  STAGES,
  type RateComparison,
} from "./repeats.ts";

const args = process.argv.slice(2).filter((arg) => arg !== "--");
if (args.length !== 2) {
  console.error("Usage: pnpm --filter @rainbot/worker eval:compare <before-run> <after-run>");
  process.exit(1);
}
const [before, after] = args.map((dir) => path.resolve(process.env.INIT_CWD ?? process.cwd(), dir));

function describe(label: string, meta: RunMeta): string {
  const model = meta.model;
  const pinned = STAGES.filter((stage) => !meta.stages.includes(stage));
  const stages = pinned.length
    ? `, called ${meta.stages.join(", ")} (rest from \`${meta.from?.run ?? "?"}\` r${meta.from?.repeat ?? 1})`
    : "";
  return `${label}: \`${meta.name}\`, ${meta.repeat} run${meta.repeat === 1 ? "" : "s"} per fixture${stages}, ${model.kind} \`${model.model}\`, effort ${model.reasoningEffort ?? "default"}, temperature ${model.temperature ?? "default"}, code ${meta.git.commit?.slice(0, 7) ?? "?"}${meta.git.dirty ? " (uncommitted changes)" : ""}`;
}

const metaA = readRunMeta(before);
const metaB = readRunMeta(after);
const a = new Map(scoreRunOutputs(before, metaA).map((s) => [s.fixture, s.cards]));
const b = new Map(scoreRunOutputs(after, metaB).map((s) => [s.fixture, s.cards]));

const changedPrompts = [...new Set([...Object.keys(metaA.prompts), ...Object.keys(metaB.prompts)])]
  .filter((name) => metaA.prompts[name] !== metaB.prompts[name])
  .toSorted();
const differences = modelDifferences(metaA.model, metaB.model);

// Only checks that read a stage both runs called say anything about the
// change; the rest score outputs one side copied from another run.
const called = metaA.stages.filter((stage) => metaB.stages.includes(stage));
const sameStages =
  metaA.stages.join() === metaB.stages.join() &&
  JSON.stringify(metaA.from) === JSON.stringify(metaB.from);

const warnings = [
  ...(differences.length
    ? [
        `the runs used different model settings, so differences may come from the model rather than the change: ${differences.join("; ")}`,
      ]
    : []),
  ...(metaA.repeat < 2 || metaB.repeat < 2
    ? [
        "one run has a single repeat per fixture, so no pass-rate change can be told apart from run-to-run noise. Run with --repeat 3 or more",
      ]
    : []),
  ...(!sameStages
    ? [
        "the runs called different stages or copied them from different runs, so the stages one side called still differ in their inputs. Pin both runs the same way",
      ]
    : []),
];

function row(comparison: RateComparison, partly: boolean): string {
  const p = comparison.p === null ? "—" : comparison.p.toFixed(2);
  const notes = [
    comparison.changed ? "**changed**" : "",
    comparison.noisy ? "varies" : "",
    partly ? "partly copied" : "",
  ].filter(Boolean);
  return `| ${comparison.label.replaceAll("|", "\\|")} | ${formatRate(comparison.before)} | ${formatRate(comparison.after)} | ${p} | ${notes.join(", ")} |`;
}

const spread = (cards: Parameters<typeof passedSpread>[0]) => {
  const { mean, min, max } = passedSpread(cards);
  return cards.length ? `${Number(mean.toFixed(1))} (${min}–${max})` : "?";
};

const lines = [
  describe("Before", metaA),
  describe("After", metaB),
  "",
  `Changed system prompts: ${changedPrompts.length ? changedPrompts.join(", ") : "none"}`,
  `Both runs re-scored with the current checks. Each cell is runs passed out of runs scored. **changed** marks a pass-rate change with Fisher's exact p ≤ ${CHANGE_P.toFixed(2)} (with 3 runs a side, only all-pass against all-fail); "varies" marks a check that passed in some runs and failed in others on either side, so its single-run results are noise.`,
  ...(called.length < STAGES.length
    ? [`Only checks that read a stage both runs called (${called.join(", ")}) are listed.`]
    : []),
  "",
  ...warnings.flatMap((warning) => [`> **Warning:** ${warning}`, ""]),
];

let flagged = 0;
for (const fixture of new Set([...a.keys(), ...b.keys()])) {
  const left = a.get(fixture) ?? [];
  const right = b.get(fixture) ?? [];
  const traps = loadFixture(fixture).expectations.traps;
  const comparisons = compareRates(passRates(left), passRates(right));
  const listed = comparisons.flatMap((comparison) => {
    const stages = checkStages(comparison.id, traps);
    const read = stages.filter((stage) => called.includes(stage));
    return read.length ? [{ comparison, partly: read.length < stages.length }] : [];
  });
  flagged += listed.filter(({ comparison }) => comparison.changed).length;
  lines.push(
    `### ${fixture}: ${spread(left)} → ${spread(right)} checks passed per run`,
    "",
    "| Check | Before | After | p | |",
    "|---|---|---|---|---|",
    ...listed.map(({ comparison, partly }) =>
      row(comparison, partly && called.length < STAGES.length),
    ),
    "",
  );
}
lines.push(
  flagged
    ? `${flagged} check${flagged === 1 ? "" : "s"} changed by more than run-to-run noise.`
    : "No check changed by more than run-to-run noise.",
);
console.log(lines.join("\n"));
