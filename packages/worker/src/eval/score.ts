// Re-scores a saved run folder with the current checks, without calling a
// model, and rewrites its scorecards and summary.md.
//
//   pnpm --filter @rainbot/worker eval:score <run-folder>

import path from "node:path";
import { isAskRun, readAskMeta, renderAskRates, scoreAskFolder } from "./ask.ts";
import { readRunMeta, renderFixtureCoverage, renderRates, scoreRunFolder } from "./harness.ts";

const [dir] = process.argv.slice(2);
if (!dir) {
  console.error("Usage: pnpm --filter @rainbot/worker eval:score <run-folder>");
  process.exit(1);
}
const folder = path.resolve(process.env.INIT_CWD ?? process.cwd(), dir);
if (isAskRun(folder)) {
  for (const scored of scoreAskFolder(folder, readAskMeta(folder))) {
    console.log(`${renderAskRates(scored)}\n`);
  }
  process.exit(0);
}
for (const scored of scoreRunFolder(folder, readRunMeta(folder))) {
  console.log(
    `${[renderRates(scored), renderFixtureCoverage(scored)].filter(Boolean).join("\n\n")}\n`,
  );
}
