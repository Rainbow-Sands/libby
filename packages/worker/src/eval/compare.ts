// Prints two runs' scorecards side by side as markdown, for a PR description.
//
//   pnpm --filter @rainbot/worker eval:compare <before-run> <after-run>

import { readFileSync } from "node:fs";
import path from "node:path";
import type { CheckResult, Scorecard } from "./checks.ts";
import { readRunMeta } from "./harness.ts";

const args = process.argv.slice(2);
if (args.length !== 2) {
  console.error("Usage: pnpm --filter @rainbot/worker eval:compare <before-run> <after-run>");
  process.exit(1);
}
const [before, after] = args.map((dir) => path.resolve(process.env.INIT_CWD ?? process.cwd(), dir));

function cards(dir: string): Map<string, Scorecard> {
  const meta = readRunMeta(dir);
  return new Map(
    meta.fixtures.map((entry) => [
      entry.id,
      JSON.parse(readFileSync(path.join(dir, entry.id, "scorecard.json"), "utf8")) as Scorecard,
    ]),
  );
}

const MARK = { pass: "✅", fail: "❌", skip: "➖" } as const;
const show = (check: CheckResult | undefined) =>
  check ? `${MARK[check.status]} ${check.value.replaceAll("|", "\\|")}` : "—";

const a = cards(before);
const b = cards(after);
const metaA = readRunMeta(before);
const metaB = readRunMeta(after);
const lines = [
  `Before: \`${metaA.name}\` (${metaA.model.model}, ${metaA.git.commit?.slice(0, 7) ?? "?"})`,
  `After: \`${metaB.name}\` (${metaB.model.model}, ${metaB.git.commit?.slice(0, 7) ?? "?"})`,
  "",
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
