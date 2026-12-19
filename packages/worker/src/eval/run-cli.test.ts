import { spawnSync } from "node:child_process";
import path from "node:path";
import { expect, test } from "vitest";

const BASELINE = path.join(import.meta.dirname, "..", "..", "eval", "runs", "baseline");

// These refusals happen before any model is built, so no server is needed:
// the base URL is never contacted.
function run(...args: string[]) {
  const result = spawnSync(
    process.execPath,
    [
      path.join(import.meta.dirname, "run.ts"),
      "--kind",
      "openai-compatible",
      "--base-url",
      "http://127.0.0.1:9/v1",
      "--model",
      "m",
      "--out",
      path.join(import.meta.dirname, "..", "..", "eval", "runs", "never-written"),
      ...args,
    ],
    { encoding: "utf8" },
  );
  return { status: result.status, stderr: result.stderr };
}

test("--from refuses a run marked stale unless --allow-stale", () => {
  const result = run("--stages", "title", "--from", BASELINE);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`${BASELINE} is marked stale`);
});

test("--stages refuses a called stage whose readers would be copied", () => {
  const result = run("--stages", "ledger,title", "--from", BASELINE);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    "ledger is called but recap and world, which read it, would be copied",
  );
});
