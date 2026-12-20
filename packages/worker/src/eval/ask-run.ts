// Puts each fixture's Ask Libby questions to the chat, over the ledger, recap,
// title and world of a saved recap run, and scores the answers. No database
// is needed. See ask.ts and eval/README.md.
//
//   pnpm --filter @rainbot/worker eval:ask --kind openai-compatible \
//     --base-url http://localhost:9292/v1 --model qwen4-35b-a3b \
//     --from eval/runs/baseline --name my-change
//
// Options (environment variable in brackets):
//   --kind, --base-url, --model, --effort, --api-key   as for eval
//   --from         recap run folder the material comes from (required)
//   --from-repeat  which repeat of --from to read (default 1)
//   --fixtures     comma-separated fixture ids (default: those with questions)
//   --name         run folder name (default: date and model)
//   --out          parent folder for runs (default: packages/worker/eval/runs)
//   --repeat       times each question is asked (default 3)
//   --timeout      seconds to wait for headers, or between pieces of the
//                  body, per request (default 1800)   [AI_CHAT_TIMEOUT_SECONDS]
//   --retries      times a question whose call fails with 429, 5xx, a
//                  timeout or no connection is asked again (default 2)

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
import { languageModel } from "../ai/models.ts";
import {
  askQuestion,
  askRepeatDir,
  askRepeatDirs,
  chatPromptHash,
  renderAskRates,
  scoreAskFolder,
  writeAnswers,
  type AskRunMeta,
} from "./ask.ts";
import { askMaterial } from "./ask-material.ts";
import type { AskAnswer } from "./ask-checks.ts";
import { FIXTURES_DIR, listFixtures, loadFixture } from "./fixtures.ts";
import { evalTarget, modelSettings, readFixtureRun, readRunMeta, repeatDirs } from "./harness.ts";

const RUNS_DIR = path.join(FIXTURES_DIR, "..", "runs");

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg, index) => index > 0 || arg !== "--"),
  options: {
    kind: { type: "string" },
    "base-url": { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    "api-key": { type: "string" },
    from: { type: "string" },
    "from-repeat": { type: "string", default: "1" },
    fixtures: { type: "string" },
    name: { type: "string" },
    out: { type: "string" },
    repeat: { type: "string", default: "3" },
    timeout: { type: "string", default: "1800" },
    retries: { type: "string", default: "2" },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function count(name: string, value: string, min: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min) fail(`--${name} must be a whole number ≥ ${min}`);
  return parsed;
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
if (!values.from) fail("Set --from, the recap run whose ledger, recap and world are asked about");
const repeat = count("repeat", values.repeat, 1);
const retries = count("retries", values.retries, 0);
const fromRepeat = count("from-repeat", values["from-repeat"], 1);

// Ask Libby's own request timeout (ai/http.ts), longer than the web pane's
// five minutes by default, since the eval's model is often shared and busy.
process.env.AI_CHAT_TIMEOUT_SECONDS = values.timeout;
let timeoutSeconds: number;
try {
  timeoutSeconds = aiRequestTimeoutSeconds("chat");
} catch (error) {
  fail((error as Error).message);
}

const cwd = process.env.INIT_CWD ?? process.cwd();
const fromDir = path.resolve(cwd, values.from);
const fromMeta = readRunMeta(fromDir);
const displayFrom = path.relative(path.join(FIXTURES_DIR, "..", ".."), fromDir);

const target = evalTarget(
  {
    kind: kind as (typeof AI_PROVIDER_KINDS)[number],
    baseUrl,
    apiKey: values["api-key"] ?? process.env.EVAL_API_KEY ?? null,
    model,
    reasoningEffort: effort as AiReasoningEffort | null,
  },
  "chat",
);
const settings = languageModel(target);

const ids = values.fixtures
  ? values.fixtures.split(",").map((id) => id.trim())
  : listFixtures().filter((id) => fromMeta.fixtures.some((entry) => entry.id === id));
for (const id of ids) {
  if (!listFixtures().includes(id)) fail(`Unknown fixture ${id}`);
  if (!loadFixture(id).ask?.length) fail(`${id} has no Ask Libby questions`);
}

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
  `ask-${createdAt.slice(0, 16).replace(/[:T]/g, "-")}-${model.replace(/[^\w.-]+/g, "_")}`;
const dir = path.resolve(values.out ?? RUNS_DIR, name);
if (existsSync(path.join(dir, "run.json"))) fail(`${dir} already holds a run; pick another --name`);
mkdirSync(dir, { recursive: true });
const status = git(
  "status",
  "--porcelain",
  "--",
  ":(top)",
  ":(top,exclude)packages/worker/eval/runs",
);
const meta: AskRunMeta = {
  kind: "ask",
  name,
  createdAt,
  git: {
    commit: git("rev-parse", "HEAD"),
    branch: git("rev-parse", "--abbrev-ref", "HEAD"),
    dirty: status === null ? null : status.length > 0,
  },
  model: modelSettings(target),
  prompt: chatPromptHash(),
  repeat,
  from: { run: displayFrom, repeat: fromRepeat, commit: fromMeta.git.commit },
  calls: { timeoutSeconds, retries },
  fixtures: [],
};
writeFileSync(path.join(dir, "run.json"), `${JSON.stringify(meta, null, 2)}\n`);

console.log(`Ask Libby run ${name} → ${dir}`);
console.log(
  `Model: ${kind} ${model}${baseUrl ? ` at ${baseUrl}` : ""}; material from ${displayFrom} r${fromRepeat}`,
);
for (const id of ids) {
  const fixture = loadFixture(id);
  const folder = repeatDirs(fromDir, id)[fromRepeat - 1];
  if (!folder) fail(`${values.from} has no repeat ${fromRepeat} of ${id}`);
  const material = askMaterial(fixture, readFixtureRun(folder));
  const questions = fixture.ask ?? [];
  const entry: AskRunMeta["fixtures"][number] = { id, repeats: [], rates: {} };
  meta.fixtures.push(entry);
  console.log(`\n${id}: ${questions.length} questions`);
  for (let k = 1; k <= repeat; k++) {
    const out = askRepeatDir(dir, id, k);
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    const started = Date.now();
    const answers: AskAnswer[] = [];
    for (const question of questions) {
      const answer = await askQuestion(material, settings, question, {
        retries,
        log: (message) => console.log(message),
      });
      console.log(
        `  r${k} ${question.id}: ${answer.seconds}s, ${answer.steps.length} tool call(s)${answer.error ? `, failed: ${answer.error}` : ""}`,
      );
      answers.push(answer);
    }
    writeAnswers(out, answers);
    entry.repeats.push({
      passed: 0,
      failed: 0,
      skipped: 0,
      seconds: Math.round((Date.now() - started) / 1000),
    });
    writeFileSync(path.join(dir, "run.json"), `${JSON.stringify(meta, null, 2)}\n`);
  }
  if (askRepeatDirs(dir, id).length !== repeat) fail(`${id}: a repeat was not written`);
}

console.log("");
for (const scored of scoreAskFolder(dir, meta)) console.log(`${renderAskRates(scored)}\n`);
console.log(`Wrote ${path.join(dir, "summary.md")}`);
