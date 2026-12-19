import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";

const RUNS = path.join(import.meta.dirname, "..", "..", "eval", "runs");
const BASELINE = path.join(RUNS, "baseline");
// A ledger,recap run with the later stages left out.
const LONG_SESSION = path.join(RUNS, "long-session-qwen4-v2");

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

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("--from refuses a run marked stale unless --allow-stale", () => {
  const stale = mkdtempSync(path.join(tmpdir(), "eval-stale-"));
  temporary.push(stale);
  cpSync(BASELINE, stale, { recursive: true });
  const meta = JSON.parse(readFileSync(path.join(stale, "run.json"), "utf8"));
  writeFileSync(path.join(stale, "run.json"), JSON.stringify({ ...meta, stale: "old prompts" }));
  const result = run("--stages", "title", "--from", stale);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`${stale} is marked stale: old prompts`);
});

test("--stages refuses a called stage whose readers would be copied", () => {
  const result = run("--stages", "ledger,title", "--from", BASELINE);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    "ledger is called but recap and world, which read it, would be copied",
  );
});

test("--stages without --from must name the first stages only", () => {
  const result = run("--stages", "recap,title");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("unless it names the first stages only");
});

test("--stages recap from a run that left out the later stages leaves them out too", () => {
  // The stage check passes; the run then stops at the fixture the --from run lacks.
  const result = run("--stages", "recap", "--from", LONG_SESSION, "--fixtures", "hollowmere");
  expect(result.status).toBe(1);
  expect(result.stderr).not.toContain("would be copied");
  expect(result.stderr).toContain("has no hollowmere");
});

test("--stages recap from a run that has the later stages must call them", () => {
  const result = run("--stages", "recap", "--from", BASELINE);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    "recap is called but title and world and links, which read it, would be copied",
  );
});
