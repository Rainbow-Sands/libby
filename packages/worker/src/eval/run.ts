// Runs the recap pipeline over the evaluation fixtures with a model from the
// command line or environment, writes a run folder and prints a scorecard.
// No database or SECRETS_KEY is needed.
//
//   pnpm --filter @rainbot/worker eval --kind openai-compatible \
//     --base-url http://localhost:9292/v1 --model qwen4-35b-a3b [--name my-run]
//
// Options (environment variable in brackets):
//   --kind      anthropic | openai | openai-compatible   [EVAL_PROVIDER_KIND]
//   --base-url  provider base URL                        [EVAL_BASE_URL]
//   --model     model id                                 [EVAL_MODEL]
//   --effort    none|minimal|low|medium|high|xhigh|max   [EVAL_REASONING_EFFORT]
//   --api-key   (prefer the environment variable)        [EVAL_API_KEY]
//   --fixtures  comma-separated fixture ids (default: all)
//   --name      run folder name (default: date and model)
//   --out       parent folder for runs (default: packages/worker/eval/runs)
//   --save-prompts  also write each rendered prompt into the run folder
//   --context-tokens N  size prompts for an N-token context window
//   --chunk-tokens N    split the transcript for the ledger into N-token parts

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { AI_PROVIDER_KINDS, AI_REASONING_EFFORTS, type AiReasoningEffort } from "@rainbot/db";
import {
  evalTarget,
  modelSettings,
  promptHashes,
  renderScorecard,
  runFixture,
  scoreRunFolder,
  writeFixtureRun,
  type RunMeta,
} from "./harness.ts";
import { FIXTURES_DIR, listFixtures, loadFixture } from "./fixtures.ts";
import { resolveInferenceLimits } from "../ai/limits.ts";
import type { PromptLimits } from "../context-budget.ts";

const RUNS_DIR = path.join(FIXTURES_DIR, "..", "runs");

const { values } = parseArgs({
  // pnpm passes a "--" separator through to the script.
  args: process.argv.slice(2).filter((arg, index) => index > 0 || arg !== "--"),
  options: {
    kind: { type: "string" },
    "base-url": { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    "api-key": { type: "string" },
    fixtures: { type: "string" },
    name: { type: "string" },
    out: { type: "string" },
    "save-prompts": { type: "boolean", default: false },
    "context-tokens": { type: "string" },
    "chunk-tokens": { type: "string" },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const kind = values.kind ?? process.env.EVAL_PROVIDER_KIND;
const model = values.model ?? process.env.EVAL_MODEL;
const baseUrl = values["base-url"] ?? process.env.EVAL_BASE_URL ?? null;
const effort = values.effort ?? process.env.EVAL_REASONING_EFFORT ?? null;
if (!kind || !(AI_PROVIDER_KINDS as readonly string[]).includes(kind)) {
  fail(`Set --kind or EVAL_PROVIDER_KIND to one of: ${AI_PROVIDER_KINDS.join(", ")}`);
}
if (!model) fail("Set --model or EVAL_MODEL");
if (kind === "openai-compatible" && !baseUrl)
  fail("An openai-compatible provider needs --base-url");
if (effort && !(AI_REASONING_EFFORTS as readonly string[]).includes(effort)) {
  fail(`--effort must be one of: ${AI_REASONING_EFFORTS.join(", ")}`);
}

const target = evalTarget({
  kind: kind as (typeof AI_PROVIDER_KINDS)[number],
  baseUrl,
  apiKey: values["api-key"] ?? process.env.EVAL_API_KEY ?? null,
  model,
  reasoningEffort: effort as AiReasoningEffort | null,
});

// The limits the worker would use for this model, or forced ones, to see how
// a long session is split for a small context.
const resolved = await resolveInferenceLimits(target);
const positiveOption = (name: string, value: string | undefined): number | null => {
  if (value === undefined) return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) fail(`--${name} must be a positive whole number`);
  return parsed;
};
const forcedContext = positiveOption("context-tokens", values["context-tokens"]);
const limits: PromptLimits = {
  ...resolved,
  contextTokens: forcedContext ?? resolved.contextTokens,
  maxOutputTokens: forcedContext
    ? Math.min(resolved.maxOutputTokens ?? forcedContext, forcedContext)
    : resolved.maxOutputTokens,
  chunkTokens: positiveOption("chunk-tokens", values["chunk-tokens"]),
};

const available = listFixtures();
const ids = values.fixtures ? values.fixtures.split(",").map((id) => id.trim()) : available;
for (const id of ids) if (!available.includes(id)) fail(`Unknown fixture ${id}`);

function git(...args: string[]): string | null {
  try {
    return execFileSync("git", args, { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

const createdAt = new Date().toISOString();
const name =
  values.name ??
  `${createdAt.slice(0, 16).replace(/[:T]/g, "-")}-${model.replace(/[^\w.-]+/g, "_")}`;
const dir = path.resolve(values.out ?? RUNS_DIR, name);
mkdirSync(dir, { recursive: true });

// Any uncommitted change in the repository counts, since the prompts read
// code from every package, except earlier run folders.
const status = git(
  "status",
  "--porcelain",
  "--",
  ":(top)",
  ":(top,exclude)packages/worker/eval/runs",
);
const meta: RunMeta = {
  name,
  createdAt,
  git: {
    commit: git("rev-parse", "HEAD"),
    branch: git("rev-parse", "--abbrev-ref", "HEAD"),
    dirty: status === null ? null : status.length > 0,
  },
  model: modelSettings(target),
  prompts: promptHashes(),
  limits,
  fixtures: [],
};

console.log(`Run ${name} → ${dir}`);
console.log(`Model: ${kind} ${model}${baseUrl ? ` at ${baseUrl}` : ""}`);
console.log(
  `Limits: context ${limits.contextTokens ?? "unknown"}, output ${limits.maxOutputTokens ?? "unknown"}, thinking ${limits.reasoningTokens}${limits.chunkTokens ? `, ledger parts of ${limits.chunkTokens} tokens` : ""}`,
);
for (const id of ids) {
  const fixture = loadFixture(id);
  console.log(
    `\n${id}: ${fixture.lines.length} lines, ${Math.round(fixture.durationSeconds / 60)} min`,
  );
  const fixtureDir = path.join(dir, id);
  mkdirSync(fixtureDir, { recursive: true });
  const savePrompt = values["save-prompts"]
    ? (stage: string, system: string, prompt: string) =>
        writeFileSync(
          path.join(fixtureDir, `prompt-${stage}.txt`),
          `# System\n\n${system}\n\n# Prompt\n\n${prompt}\n`,
        )
    : undefined;
  const started = Date.now();
  const run = await runFixture(
    fixture,
    target,
    (message) => console.log(message),
    savePrompt,
    limits,
  );
  for (const error of run.errors) console.log(`  ✗ ${error}`);
  writeFixtureRun(fixtureDir, run);
  meta.fixtures.push({
    id,
    passed: 0,
    failed: 0,
    skipped: 0,
    seconds: Math.round((Date.now() - started) / 1000),
  });
}

const cards = scoreRunFolder(dir, meta);
console.log("");
for (const card of cards) console.log(`${renderScorecard(card)}\n`);
console.log(`Wrote ${path.join(dir, "summary.md")}`);
