// Prints two runs' scorecards side by side as markdown, for a PR description.
// Both runs are re-scored with the current checks first, so a PR that
// changes a check compares like with like. Nothing is written.
//
//   pnpm --filter @rainbot/worker eval:compare <before-run> <after-run>

import path from "node:path";
import type { CheckResult, Scorecard } from "./checks.ts";
import { modelDifferences, readRunMeta, scoreRunOutputs, type RunMeta } from "./harness.ts";

const args = process.argv.slice(2).filter((arg) => arg !== "--");
if (args.length !== 2) {
  console.error("Usage: pnpm --filter @rainbot/worker eval:compare <before-run> <after-run>");
  process.exit(1);
}
const [before, after] = args.map((dir) => path.resolve(process.env.INIT_CWD ?? process.cwd(), dir));

function cards(dir: string, meta: RunMeta): Map<string, Scorecard> {
  return new Map(scoreRunOutputs(dir, meta).map((card) => [card.fixture, card]));
}

const MARK = { pass: "✅", fail: "❌", skip: "➖" } as const;
const show = (check: CheckResult | undefined) =>
  check ? `${MARK[check.status]} ${check.value.replaceAll("|", "\\|")}` : "—";

function describe(label: string, meta: RunMeta): string {
  const model = meta.model;
  return `${label}: \`${meta.name}\`, ${model.kind} \`${model.model}\`, effort ${model.reasoningEffort ?? "default"}, temperature ${model.temperature ?? "default"}, code ${meta.git.commit?.slice(0, 7) ?? "?"}${meta.git.dirty ? " (uncommitted changes)" : ""}`;
}

const metaA = readRunMeta(before);
const metaB = readRunMeta(after);
const a = cards(before, metaA);
const b = cards(after, metaB);

const changedPrompts = [...new Set([...Object.keys(metaA.prompts), ...Object.keys(metaB.prompts)])]
  .filter((name) => metaA.prompts[name] !== metaB.prompts[name])
  .toSorted();
const differences = modelDifferences(metaA.model, metaB.model);

const lines = [
  describe("Before", metaA),
  describe("After", metaB),
  "",
  `Changed system prompts: ${changedPrompts.length ? changedPrompts.join(", ") : "none"}`,
  "Both runs re-scored with the current checks.",
  "",
  ...(differences.length
    ? [
        `> **Warning:** the runs used different model settings, so differences may come from the model rather than the change: ${differences.join("; ")}`,
        "",
      ]
    : []),
];
for (const fixture of new Set([...a.keys(), ...b.keys()])) {
  const left = a.get(fixture);
  const right = b.get(fixture);
  lines.push(
    `### ${fixture}: ${left?.passed ?? "?"} → ${right?.passed ?? "?"} passed`,
    "",
    "| Check | Before | After |",
    "|---|---|---|",
  );
  const ids = new Set([
    ...(left?.checks ?? []).map((check) => check.id),
    ...(right?.checks ?? []).map((check) => check.id),
  ]);
  for (const id of ids) {
    const l = left?.checks.find((check) => check.id === id);
    const r = right?.checks.find((check) => check.id === id);
    const changed = l?.status !== r?.status ? " **changed**" : "";
    lines.push(`| ${(l ?? r)!.label}${changed} | ${show(l)} | ${show(r)} |`);
  }
  lines.push("");
}
console.log(lines.join("\n"));
