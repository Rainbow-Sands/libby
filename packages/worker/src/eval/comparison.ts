// Two runs' per-check pass rates side by side, as eval:compare prints them.
//
// A pass-rate change is marked **changed** only when Fisher's exact test
// puts it at p ≤ 0.10 (CHANGE_P); anything closer is within what the same
// prompts do from one run to the next. With some 35 checks compared, a few
// flags can still come by chance, so the output says how many to expect, and
// that an unflagged check is "not detectable at this many repeats", not
// "unchanged".

import type { Scorecard } from "./checks.ts";
import { loadFixture } from "./fixtures.ts";
import {
  modelDifferences,
  provenanceWarnings,
  readRunMeta,
  resumedAcrossCode,
  retryCounts,
  scoreRunOutputs,
  STAGE_PROMPTS,
  type RunMeta,
} from "./harness.ts";
import {
  CHANGE_P,
  checkStages,
  compareRates,
  formatRate,
  leftOutStages,
  passRates,
  smallestFlaggable,
  STAGES,
  type RateComparison,
} from "./repeats.ts";

function describe(label: string, meta: RunMeta): string {
  const model = meta.model;
  const leftOut = leftOutStages(meta);
  const copied = meta.from
    ? STAGES.filter((stage) => !meta.stages.includes(stage) && !leftOut.includes(stage))
    : [];
  const rest =
    meta.from && copied.length
      ? `rest from \`${meta.from.run}\` r${meta.from.repeat}${leftOut.length ? `, except ${leftOut.join(", ")}, left out` : ""}`
      : "rest left out";
  const stages =
    copied.length || leftOut.length ? `, called ${meta.stages.join(", ")} (${rest})` : "";
  return `${label}: \`${meta.name}\`, ${meta.repeat} run${meta.repeat === 1 ? "" : "s"} per fixture${stages}, ${model.kind} \`${model.model}\`, effort ${model.reasoningEffort ?? "default"}, temperature ${model.temperature ?? "default"}, code ${meta.git.commit?.slice(0, 7) ?? "?"}${meta.git.dirty ? " (uncommitted changes)" : ""}`;
}

// The system prompt hash each stage's output was actually written with
// (a copied stage's, not this code's), plus the prompts no stage owns.
function effectivePrompts(meta: RunMeta): Record<string, string | null> {
  const prompts: Record<string, string | null> = { ...meta.prompts };
  for (const stage of STAGES) prompts[STAGE_PROMPTS[stage]] = meta.stageSources[stage].prompt;
  return prompts;
}

function row(comparison: RateComparison, partly: boolean): string {
  const p = comparison.p === null ? "—" : comparison.p.toFixed(2);
  const notes = [
    comparison.changed ? "**changed**" : "",
    comparison.noisy ? "varies" : "",
    partly ? "partly copied" : "",
  ].filter(Boolean);
  return `| ${comparison.label.replaceAll("|", "\\|")} | ${formatRate(comparison.before)} | ${formatRate(comparison.after)} | ${p} | ${notes.join(", ")} |`;
}

// Mean and range of how many of `ids` passed per repeat.
function spread(cards: Scorecard[], ids: Set<string>): string {
  if (!cards.length) return "?";
  const counts = cards.map(
    (card) => card.checks.filter((check) => ids.has(check.id) && check.status === "pass").length,
  );
  const mean = counts.reduce((sum, count) => sum + count, 0) / counts.length;
  return `${Number(mean.toFixed(1))} (${Math.min(...counts)}–${Math.max(...counts)})`;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export function renderComparison(before: string, after: string): string {
  const metaA = readRunMeta(before);
  const metaB = readRunMeta(after);
  const a = new Map(scoreRunOutputs(before, metaA).map((s) => [s.fixture, s.cards]));
  const b = new Map(scoreRunOutputs(after, metaB).map((s) => [s.fixture, s.cards]));

  const promptsA = effectivePrompts(metaA);
  const promptsB = effectivePrompts(metaB);
  const changedPrompts = [...new Set([...Object.keys(promptsA), ...Object.keys(promptsB)])]
    .filter((name) => promptsA[name] !== promptsB[name])
    .toSorted();
  const differences = modelDifferences(metaA.model, metaB.model);

  // Only checks that read a stage both runs called say anything about the
  // change; the rest score outputs one side copied from another run.
  const called = metaA.stages.filter((stage) => metaB.stages.includes(stage));
  const sameStages =
    metaA.stages.join() === metaB.stages.join() &&
    JSON.stringify(metaA.from) === JSON.stringify(metaB.from);

  const warnings = [
    ...[metaA, metaB].flatMap((meta) =>
      meta.stale ? [`\`${meta.name}\` is marked stale: ${meta.stale}`] : [],
    ),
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
    ...[metaA, metaB].flatMap((meta) =>
      provenanceWarnings(meta).map((warning) => `\`${meta.name}\`: ${warning}`),
    ),
    ...[metaA, metaB].flatMap((meta) =>
      resumedAcrossCode(meta)
        ? [
            `\`${meta.name}\` was resumed under different code, so its repeats may come from different prompt assembly or clean-up`,
          ]
        : [],
    ),
  ];

  const sections: string[] = [];
  let flagged = 0;
  let compared = 0;
  const splits = new Set<string>();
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
    compared += listed.filter(({ comparison }) => comparison.p !== null).length;
    if (left.length && right.length) {
      const split = smallestFlaggable(left.length, right.length);
      splits.add(
        split
          ? `${left.length} vs ${right.length} runs: ${split.a}/${left.length} against ${split.b}/${right.length}`
          : `${left.length} vs ${right.length} runs: none`,
      );
    }
    const ids = new Set(listed.map(({ comparison }) => comparison.id));
    sections.push(
      `### ${fixture}: ${spread(left, ids)} → ${spread(right, ids)} of ${ids.size} listed checks passed per run`,
      "",
      "| Check | Before | After | p | |",
      "|---|---|---|---|---|",
      ...listed.map(({ comparison, partly }) => row(comparison, partly)),
      "",
      ...retryLines(before, after, fixture, left.length, right.length, called, warnings),
    );
  }

  const expected = Math.round(compared * CHANGE_P * 10) / 10;
  const smallest = [...splits].join("; ");
  return [
    describe("Before", metaA),
    describe("After", metaB),
    "",
    `Changed system prompts (as each stage was written): ${changedPrompts.length ? changedPrompts.join(", ") : "none"}`,
    `Both runs re-scored with the current checks. Each cell is runs passed out of runs scored. **changed** marks a pass-rate change with Fisher's exact p ≤ ${CHANGE_P.toFixed(2)}; "varies" marks a check that passed in some runs and failed in others on either side, so its single-run results are noise.`,
    `Smallest change that can be flagged (${smallest || "no runs on one side"}). Closer splits, such as 0/3 against 2/3, can't be told apart from noise at these repeat counts.`,
    `${plural(compared, "check")} compared, each at p ≤ ${CHANGE_P.toFixed(2)}: with no real change, up to about ${expected} could be flagged by chance (fewer in practice, since Fisher's test is conservative and checks that never vary can't be flagged). Treat a lone flag as a lead and confirm it with more repeats.`,
    ...(called.length < STAGES.length
      ? [`Only checks that read a stage both runs called (${called.join(", ")}) are listed.`]
      : []),
    "",
    ...warnings.flatMap((warning) => [`> **Warning:** ${warning}`, ""]),
    ...sections,
    flagged
      ? `${plural(flagged, "check")} moved by more than run-to-run noise (up to about ${expected} could be chance; see above).`
      : `No check moved further than these repeat counts can tell apart from noise. That does not mean the change had no effect: smaller shifts can't be detected with this many repeats.`,
  ].join("\n");
}

const rate = (count: number, runs: number) => (runs ? count / runs : 0);

// Retries and failed calls per called stage, before and after, with a
// warning when the after run needed more per run: a prompt that makes the
// model return invalid JSON more often can still pass after its retries.
function retryLines(
  before: string,
  after: string,
  fixture: string,
  runsBefore: number,
  runsAfter: number,
  called: readonly string[],
  warnings: string[],
): string[] {
  const countsA = retryCounts(before, fixture);
  const countsB = retryCounts(after, fixture);
  const cells: string[] = [];
  for (const stage of called) {
    const l = countsA[stage] ?? { retries: 0, failed: 0 };
    const r = countsB[stage] ?? { retries: 0, failed: 0 };
    if (!l.retries && !r.retries && !l.failed && !r.failed) continue;
    const failed = l.failed || r.failed ? `, failed ${l.failed} → ${r.failed}` : "";
    cells.push(`${stage} ${l.retries} → ${r.retries}${failed}`);
    if (
      rate(r.retries, runsAfter) > rate(l.retries, runsBefore) ||
      rate(r.failed, runsAfter) > rate(l.failed, runsBefore)
    ) {
      warnings.push(
        `${fixture} ${stage} needed more retries or failed more after the change (retries ${l.retries} in ${runsBefore} runs → ${r.retries} in ${runsAfter}, failed ${l.failed} → ${r.failed}); its pass rates can hide output the model got wrong at first`,
      );
    }
  }
  return [
    `Retries per stage (calls sent again, before → after): ${cells.length ? cells.join("; ") : "none"}`,
    "",
  ];
}
