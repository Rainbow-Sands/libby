// Re-scores a saved run folder with the current checks, without calling a
// model, and rewrites its scorecards and summary.md.
//
//   pnpm --filter @rainbot/worker eval:score <run-folder>

import path from "node:path";
import { readRunMeta, renderScorecard, scoreRunFolder } from "./harness.ts";

const [dir] = process.argv.slice(2);
if (!dir) {
  console.error("Usage: pnpm --filter @rainbot/worker eval:score <run-folder>");
  process.exit(1);
}
const folder = path.resolve(process.env.INIT_CWD ?? process.cwd(), dir);
for (const card of scoreRunFolder(folder, readRunMeta(folder))) {
  console.log(`${renderScorecard(card)}\n`);
}
