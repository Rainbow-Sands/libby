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
//   --fixtures  comma-separated fixture ids (default: all but on-demand ones)
//   --name      run folder name (default: date and model)
//   --out       parent folder for runs (default: packages/worker/eval/runs)
//   --save-prompts  also write each rendered prompt into the run folder
//   --repeat    runs of each fixture (default 3)
//   --stages    comma-separated stages to call the model for (default: all of
//               ledger,recap,title,world,links); the rest come from --from,
//               or without it, for the first stages only, are left out
//   --from      run folder whose outputs feed the stages not called
//   --from-repeat  which repeat of --from to read (default 1)
//   --timeout   seconds to wait for response headers, or between pieces of
//               the body, per request          [AI_REQUEST_TIMEOUT_SECONDS]
//   --retries   times a call that comes back empty, with invalid JSON, 429,
//               5xx, timed out or unreachable is sent again (default 2)
//   --resume    carry on the run --name names, skipping the repeats it
//               finished; the model, settings, prompts and code must match
//   --force-resume  resume even though the code changed (recorded)
//   --allow-stale   let --from name a run marked stale

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  AI_PROVIDER_KINDS,
  AI_REASONING_EFFORTS,
  aiRequestTimeoutSeconds,
  type AiReasoningEffort,
} from "@rainbot/db";
import {
  evalTarget,
  modelSettings,
  promptHashes,
  readFixtureRun,
  readRunMeta,
  renderFixtureCoverage,
  renderRates,
  repeatDir,
  calledSource,
  copiedSource,
  provenanceWarnings,
  repeatDirs,
  resumeProblems,
  runFixture,
  scoreRunFolder,
  writeFixtureRun,
  type FixtureRun,
  type RunMeta,
} from "./harness.ts";
import { leadingStages, leftOutStages, parseStages, stageGaps, STAGES } from "./repeats.ts";
import { defaultFixtures, FIXTURES_DIR, listFixtures, loadFixture } from "./fixtures.ts";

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
    repeat: { type: "string", default: "3" },
    stages: { type: "string" },
    from: { type: "string" },
    "from-repeat": { type: "string", default: "1" },
    timeout: { type: "string" },
    retries: { type: "string", default: "2" },
    resume: { type: "boolean", default: false },
    "force-resume": { type: "boolean", default: false },
    "allow-stale": { type: "boolean", default: false },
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

function count(name: string, value: string, min: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min) fail(`--${name} must be a whole number ≥ ${min}`);
  return parsed;
}
const repeat = count("repeat", values.repeat, 1);
const retries = count("retries", values.retries, 0);
let stages: ReturnType<typeof parseStages>;
try {
  stages = values.stages ? parseStages(values.stages) : [...STAGES];
} catch (error) {
  fail((error as Error).message);
}
const pinning = stages.length < STAGES.length && Boolean(values.from);
// Without --from, --stages may name the first stages only: the rest are left
// out (not called, not copied), and the checks that read them are skipped.
const leftOut = stages.length < STAGES.length && !values.from;
if (leftOut && !leadingStages(stages)) {
  fail(
    "--stages needs --from, the run whose outputs the others reuse, unless it names the first stages only (ledger, or ledger,recap)",
  );
}
if (!pinning && values.from) fail("--from only applies with --stages");
const cwd = process.env.INIT_CWD ?? process.cwd();
const fromDir = values.from ? path.resolve(cwd, values.from) : null;
const fromMeta = fromDir ? readRunMeta(fromDir) : null;
if (fromMeta?.stale && !values["allow-stale"]) {
  fail(
    `${values.from} is marked stale: ${fromMeta.stale}\nPin to a fresh run, or pass --allow-stale.`,
  );
}
// Stages the --from run left out have no output to copy, so this run leaves
// them out as well (a recap-only run from a ledger,recap run).
const absent = fromMeta ? leftOutStages(fromMeta).filter((stage) => !stages.includes(stage)) : [];
const gaps = pinning ? stageGaps(stages, absent) : [];
if (gaps.length) fail(`--stages ${stages.join(",")}: ${gaps.join("; ")}. Call those stages too.`);
// A run folder as the README writes it (eval/runs/<name>) when it is in this
// package, else in full.
function displayPath(folder: string): string {
  const relative = path.relative(path.join(FIXTURES_DIR, "..", ".."), folder);
  return relative && !relative.startsWith("..") ? relative : folder;
}
const fromRepeat = count("from-repeat", values["from-repeat"], 1);

// The worker's own request timeout (ai/http.ts), set before any model is
// built so every call in the run waits this long.
if (values.timeout) process.env.AI_REQUEST_TIMEOUT_SECONDS = values.timeout;
let timeoutSeconds: number;
try {
  timeoutSeconds = aiRequestTimeoutSeconds();
} catch (error) {
  fail((error as Error).message);
}

const target = evalTarget({
  kind: kind as (typeof AI_PROVIDER_KINDS)[number],
  baseUrl,
  apiKey: values["api-key"] ?? process.env.EVAL_API_KEY ?? null,
  model,
  reasoningEffort: effort as AiReasoningEffort | null,
});

const available = listFixtures();
const ids = values.fixtures ? values.fixtures.split(",").map((id) => id.trim()) : defaultFixtures();
for (const id of ids) if (!available.includes(id)) fail(`Unknown fixture ${id}`);

// The outputs each fixture's uncalled stages are copied from.
const pinnedRuns = new Map<string, FixtureRun>();
if (fromDir && fromMeta) {
  for (const id of ids) {
    if (!fromMeta.fixtures.some((entry) => entry.id === id)) fail(`${values.from} has no ${id}`);
    const folder = repeatDirs(fromDir, id)[fromRepeat - 1];
    if (!folder) fail(`${values.from} has no repeat ${fromRepeat} of ${id}`);
    pinnedRuns.set(id, readFixtureRun(folder));
  }
}

function git(...args: string[]): string | null {
  try {
    return execFileSync("git", args, { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

const resume = values.resume || values["force-resume"];
if (resume && !values.name) fail("--resume needs --name, the run to carry on");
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
const fresh: RunMeta = {
  name,
  createdAt,
  git: {
    commit: git("rev-parse", "HEAD"),
    branch: git("rev-parse", "--abbrev-ref", "HEAD"),
    dirty: status === null ? null : status.length > 0,
  },
  model: modelSettings(target),
  prompts: promptHashes(),
  repeat,
  stages,
  from: fromDir
    ? {
        run: displayPath(fromDir),
        repeat: fromRepeat,
        commit: fromMeta?.git.commit ?? null,
      }
    : null,
  calls: { timeoutSeconds, retries },
  ...(absent.length ? { leftOut: absent } : {}),
  stageSources: {} as RunMeta["stageSources"],
  fixtures: [],
};
for (const stage of STAGES) {
  fresh.stageSources[stage] =
    stages.includes(stage) || absent.includes(stage) || !fromMeta || !fresh.from
      ? calledSource(fresh, stage)
      : copiedSource(fromMeta, fresh.from.run, fromRepeat, stage);
}

// A resumed run keeps its folder's run.json and the repeats it finished.
let meta = fresh;
if (resume) {
  if (!existsSync(path.join(dir, "run.json"))) fail(`${dir} has no run.json to resume`);
  const existing = readRunMeta(dir);
  const force = values["force-resume"];
  const problems = resumeProblems(existing, fresh, { force });
  if (problems.length) fail(`Can't resume ${name}:\n- ${problems.join("\n- ")}`);
  meta = existing;
  const forced = force && resumeProblems(existing, fresh).length > 0;
  meta.resumed = [
    ...(meta.resumed ?? []),
    { at: createdAt, git: fresh.git, ...(forced ? { forced: true } : {}) },
  ];
} else if (existsSync(path.join(dir, "run.json"))) {
  fail(`${dir} already holds a run; pick another --name, or add --resume to carry it on`);
}

// Written now, so a run stopped during its first repeat can be resumed.
writeFileSync(path.join(dir, "run.json"), `${JSON.stringify(meta, null, 2)}\n`);

console.log(`Run ${name}${resume ? " (resumed)" : ""} → ${dir}`);
console.log(`Model: ${kind} ${model}${baseUrl ? ` at ${baseUrl}` : ""}`);
console.log(
  `${repeat} run${repeat === 1 ? "" : "s"} per fixture, one call at a time; timeout ${timeoutSeconds}s, ${retries} retries per call`,
);
if (pinning) {
  const copied = STAGES.filter((stage) => !stages.includes(stage) && !absent.includes(stage));
  console.log(
    `Calling ${stages.join(", ")}; copying ${copied.join(", ")} from ${values.from} r${fromRepeat}${absent.length ? `; leaving out ${absent.join(", ")}, which it left out` : ""}`,
  );
}
if (leftOut) {
  console.log(
    `Calling ${stages.join(", ")}; leaving out ${STAGES.filter((stage) => !stages.includes(stage)).join(", ")}`,
  );
}
for (const warning of provenanceWarnings(meta)) console.log(`Warning: ${warning}`);
for (const id of ids) {
  const fixture = loadFixture(id);
  console.log(
    `\n${id}: ${fixture.lines.length} lines, ${Math.round(fixture.durationSeconds / 60)} min`,
  );
  let entry = meta.fixtures.find((candidate) => candidate.id === id);
  if (!entry) {
    entry = { id, repeats: [], rates: {} };
    meta.fixtures.push(entry);
  }
  // Only repeats whose folder is finished count, whatever run.json says.
  const finished = existsSync(path.join(dir, id, "r1")) ? repeatDirs(dir, id).length : 0;
  entry.repeats.length = Math.min(entry.repeats.length, finished);
  for (let k = entry.repeats.length + 1; k <= repeat; k++) {
    console.log(`${id} r${k}/${repeat}`);
    const folder = repeatDir(dir, id, k);
    // A repeat an interruption cut short starts again from nothing.
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    const savePrompt = values["save-prompts"]
      ? (stage: string, system: string, prompt: string) =>
          writeFileSync(
            path.join(folder, `prompt-${stage}.txt`),
            `# System\n\n${system}\n\n# Prompt\n\n${prompt}\n`,
          )
      : undefined;
    const started = Date.now();
    const run = await runFixture(fixture, target, {
      log: (message) => console.log(message),
      savePrompt,
      stages,
      leftOut: absent,
      pinned: pinnedRuns.get(id) ?? null,
      retries,
    });
    for (const error of run.errors) console.log(`  ✗ ${error}`);
    writeFixtureRun(folder, run);
    entry.repeats.push({
      passed: 0,
      failed: 0,
      skipped: 0,
      seconds: Math.round((Date.now() - started) / 1000),
    });
    // Keep run.json current, so an interrupted run can still be scored.
    writeFileSync(path.join(dir, "run.json"), `${JSON.stringify(meta, null, 2)}\n`);
  }
}

const scores = scoreRunFolder(dir, meta);
console.log("");
for (const scored of scores)
  console.log(
    `${[renderRates(scored), renderFixtureCoverage(scored)].filter(Boolean).join("\n\n")}\n`,
  );
console.log(`Wrote ${path.join(dir, "summary.md")}`);
