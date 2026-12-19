import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { renderComparison } from "./comparison.ts";
import { FIXTURES_DIR } from "./fixtures.ts";
import { copiedSource, readRunMeta, repeatDirs, type RunMeta } from "./harness.ts";

const BASELINE = path.join(FIXTURES_DIR, "..", "runs", "baseline");

const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A copy of the committed baseline, changed by `edit`.
function copyBaseline(edit: (meta: RunMeta) => void = () => {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), "eval-compare-"));
  temporary.push(dir);
  cpSync(BASELINE, dir, { recursive: true });
  const meta = readRunMeta(dir);
  edit(meta);
  writeFileSync(path.join(dir, "run.json"), JSON.stringify(meta));
  return dir;
}

test("identical runs show no change and say what that does not mean", () => {
  const output = renderComparison(copyBaseline(), copyBaseline());
  expect(output).toContain("Changed system prompts (as each stage was written): none");
  expect(output).toContain("Smallest change that can be flagged (3 vs 3 runs: 0/3 against 3/3).");
  expect(output).toContain(
    "38 checks compared, each at p ≤ 0.10: with no real change, up to about 3.8 could be flagged by chance",
  );
  expect(output).toContain("That does not mean the change had no effect");
  expect(output).not.toMatch(/\| \*\*changed\*\*/);
  expect(output).not.toContain("Warning");
  expect(output).toContain("Retries per stage (calls sent again, before → after): none");
});

test("a stale run is called out", () => {
  const stale = copyBaseline((meta) => {
    meta.stale = "old prompts";
  });
  const output = renderComparison(stale, copyBaseline());
  expect(output).toMatch(/> \*\*Warning:\*\* `baseline` is marked stale: old prompts/);
});

test("a check that fails in every run after passing in every run is flagged", () => {
  const after = copyBaseline();
  for (const folder of repeatDirs(after, "starfall")) {
    writeFileSync(
      path.join(folder, "title.txt"),
      "One Two Three Four Five Six Seven Eight Nine Ten Eleven\n",
    );
  }
  const output = renderComparison(copyBaseline(), after);
  expect(output).toMatch(
    /\| Title 1-9 words, plain \| 3\/3 \| 0\/3 \| 0\.10 \| \*\*changed\*\* \|/,
  );
  expect(output).toContain(
    "1 check moved by more than run-to-run noise (up to about 3.8 could be chance",
  );
});

test("more retries after the change are reported and warned about", () => {
  const after = copyBaseline();
  const [r1] = repeatDirs(after, "hollowmere");
  const file = path.join(r1!, "calls.json");
  const calls = JSON.parse(readFileSync(file, "utf8"));
  calls.calls[0].retries = [
    {
      error: "Output does not match the schema",
      reason: "invalid JSON",
      seconds: 300,
      waitedSeconds: 0,
    },
    {
      error: "Output does not match the schema",
      reason: "invalid JSON",
      seconds: 290,
      waitedSeconds: 0,
    },
  ];
  writeFileSync(file, JSON.stringify(calls));
  const output = renderComparison(copyBaseline(), after);
  expect(output).toContain("Retries per stage (calls sent again, before → after): ledger 0 → 2");
  expect(output).toContain(
    "> **Warning:** hollowmere ledger needed more retries or failed more after the change (retries 0 in 3 runs → 2 in 3, failed 0 → 0)",
  );
});

test("a pinned comparison lists and counts only the checks the called stages feed", () => {
  const pin = (meta: RunMeta) => {
    const from = readRunMeta(BASELINE);
    meta.stages = ["title"];
    meta.from = { run: "eval/runs/baseline", repeat: 1, commit: from.git.commit };
    for (const stage of ["ledger", "recap", "world", "links"] as const) {
      meta.stageSources[stage] = copiedSource(from, "eval/runs/baseline", 1, stage);
    }
  };
  const output = renderComparison(copyBaseline(pin), copyBaseline(pin));
  expect(output).toContain("Only checks that read a stage both runs called (title) are listed.");
  expect(output).toMatch(/### hollowmere: .* of 5 listed checks passed per run/);
  expect(output).not.toContain("Quote speakers");
  expect(output).toContain("| Misheard spellings not used | 3/3 | 3/3 | 1.00 | partly copied |");
});

// A recap-only run from a ledger,recap run, which left out the later stages.
function pinRecapOnly(meta: RunMeta) {
  meta.stages = ["recap"];
  meta.from = { run: "eval/runs/long-session", repeat: 1, commit: null };
  meta.leftOut = ["title", "world", "links"];
}

test("a pinned run that left out the --from run's missing stages says so", () => {
  const output = renderComparison(copyBaseline(pinRecapOnly), copyBaseline(pinRecapOnly));
  expect(output).toContain(
    "called recap (rest from `eval/runs/long-session` r1, except title, world, links, left out)",
  );
});

test("a copied stage written with another prompt counts as a changed prompt", () => {
  const before = copyBaseline();
  const after = copyBaseline((meta) => {
    meta.stages = ["title"];
    meta.from = { run: "eval/runs/old", repeat: 1, commit: meta.git.commit };
    meta.stageSources.world = {
      ...meta.stageSources.world,
      run: "eval/runs/old",
      repeat: 1,
      prompt: "0123456789ab",
    };
  });
  const output = renderComparison(before, after);
  expect(output).toContain(
    "Changed system prompts (as each stage was written): WORLD_UPDATE_SYSTEM",
  );
  expect(output).toContain(
    "world (copied from eval/runs/old r1) was written with WORLD_UPDATE_SYSTEM 0123456789ab",
  );
});
