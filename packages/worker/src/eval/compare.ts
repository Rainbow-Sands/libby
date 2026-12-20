// Prints two runs' per-check pass rates side by side as markdown, for a PR
// description. Both runs are re-scored with the current checks first, so a
// PR that changes a check compares like with like. Nothing is written. See
// renderComparison in comparison.ts.
//
//   pnpm --filter @rainbot/worker eval:compare <before-run> <after-run>

import path from "node:path";
import { isAskRun, renderAskComparison } from "./ask.ts";
import { renderComparison } from "./comparison.ts";

const args = process.argv.slice(2).filter((arg) => arg !== "--");
if (args.length !== 2) {
  console.error("Usage: pnpm --filter @rainbot/worker eval:compare <before-run> <after-run>");
  process.exit(1);
}
const [before, after] = args.map((dir) => path.resolve(process.env.INIT_CWD ?? process.cwd(), dir));
const asks = [before!, after!].filter(isAskRun).length;
if (asks === 1) {
  console.error("Compare two recap runs or two Ask Libby runs, not one of each.");
  process.exit(1);
}
console.log(asks ? renderAskComparison(before!, after!) : renderComparison(before!, after!));
