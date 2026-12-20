// The Ask Libby eval: each fixture's questions (fixture.json's `ask`) put to
// the chat's own prompt, model settings and read tools, over the ledger,
// recap and world of a saved recap run (ask-material.ts), then scored with
// ask-checks.ts. eval:ask writes a run folder that eval:score and
// eval:compare read like a recap run's.
//
//   eval/runs/<name>/
//     run.json          kind "ask", model settings, the chat prompt's hash,
//                       the recap run the material came from, pass rates
//     summary.md
//     <fixture>/r<k>/answers.json   every answer with its tool calls
//     <fixture>/r<k>/scorecard.json

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { generateText, type LanguageModel } from "ai";
import { CHAT_STOP, campaignChatSystem } from "../chat/campaign-chat.ts";
import { scoreAsk, type AskAnswer, type AskSession } from "./ask-checks.ts";
import type { AskMaterial } from "./ask-material.ts";
import type { Scorecard } from "./checks.ts";
import { loadFixture, type AskQuestion, type Fixture } from "./fixtures.ts";
import { modelSettings, type RepeatTotals, type RunMeta } from "./harness.ts";
import {
  CHANGE_P,
  compareRates,
  formatRate,
  passRates,
  retryAdvice,
  smallestFlaggable,
  type CheckRate,
} from "./repeats.ts";

export interface AskRunMeta {
  kind: "ask";
  name: string;
  createdAt: string;
  git: RunMeta["git"];
  model: ReturnType<typeof modelSettings>;
  // Hash of the web pane's chat system prompt.
  prompt: string;
  repeat: number;
  // The recap run, and its repeat, whose outputs every question reads.
  from: { run: string; repeat: number; commit: string | null };
  calls: { timeoutSeconds: number; retries: number };
  fixtures: {
    id: string;
    repeats: RepeatTotals[];
    rates: Record<string, { passed: number; of: number }>;
  }[];
}

export function chatPromptHash(): string {
  return createHash("sha256").update(campaignChatSystem("web")).digest("hex").slice(0, 12);
}

// What the model is told a tool returned, cut short for answers.json.
const SAVED_OUTPUT_CHARS = 1500;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message.split("\n")[0]! : String(error);
}

// One question in a fresh conversation, as the web pane sends it. A busy,
// failing, slow or unreachable server is waited for and asked again, up to
// `retries` times; any other failure is recorded as the answer's error.
export async function askQuestion(
  material: AskMaterial,
  model: { model: LanguageModel; providerOptions?: object; temperature?: number },
  question: AskQuestion,
  options: {
    retries: number;
    log?: (message: string) => void;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<AskAnswer> {
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const started = performance.now();
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await generateText({
        model: model.model,
        system: material.system,
        messages: [{ role: "user", content: question.question }],
        tools: material.tools,
        stopWhen: CHAT_STOP,
        maxRetries: 0,
        providerOptions: model.providerOptions as never,
        temperature: model.temperature,
      });
      const steps = result.steps.flatMap((step) =>
        step.toolResults.map((toolResult) => ({
          tool: toolResult.toolName,
          input: toolResult.input,
          output: String(toolResult.output).slice(0, SAVED_OUTPUT_CHARS),
        })),
      );
      return {
        id: question.id,
        question: question.question,
        text: result.text.trim(),
        error: result.text.trim() ? null : "Empty answer",
        steps,
        seconds: Math.round((performance.now() - started) / 1000),
        finishReason: result.finishReason ?? null,
        inputTokens: result.totalUsage.inputTokens ?? null,
        outputTokens: result.totalUsage.outputTokens ?? null,
      };
    } catch (error) {
      const advice = retryAdvice(error, attempt);
      if (advice && attempt <= options.retries) {
        options.log?.(`  ${question.id}: ${advice.reason}, asking again in ${advice.waitSeconds}s`);
        await sleep(advice.waitSeconds * 1000);
        continue;
      }
      return {
        id: question.id,
        question: question.question,
        text: "",
        error: errorText(error),
        steps: [],
        seconds: Math.round((performance.now() - started) / 1000),
        finishReason: null,
        inputTokens: null,
        outputTokens: null,
      };
    }
  }
}

// ── Scoring ─────────────────────────────────────────────────────────────────

// Every "at" in a recap, the only times Libby can cite for a session whose
// transcript she doesn't have.
function noteTimes(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(noteTimes);
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, inner]) =>
      key === "at" && typeof inner === "string" ? [inner] : noteTimes(inner),
    );
  }
  return [];
}

// The sessions answers may cite, numbered as ask-material.ts numbers them.
export function askSessions(fixture: Fixture): AskSession[] {
  const current: AskSession = {
    number: fixture.previous ? 2 : 1,
    lineSeconds: fixture.lines.map((line) => line.seconds),
    noteTimes: [],
  };
  return fixture.previous
    ? [
        { number: 1, lineSeconds: [], noteTimes: noteTimes(fixture.previous.recapSections) },
        current,
      ]
    : [current];
}

export function isAskRun(dir: string): boolean {
  const file = path.join(dir, "run.json");
  return existsSync(file) && JSON.parse(readFileSync(file, "utf8")).kind === "ask";
}

export function readAskMeta(dir: string): AskRunMeta {
  const meta = JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8")) as AskRunMeta;
  if (meta.kind !== "ask") throw new Error(`${dir} is not an Ask Libby run`);
  return meta;
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function askRepeatDir(dir: string, fixture: string, repeat: number): string {
  return path.join(dir, fixture, `r${repeat}`);
}

// The finished repeats of a fixture: answers.json is written last.
export function askRepeatDirs(dir: string, fixture: string): string[] {
  const folders: string[] = [];
  for (let k = 1; existsSync(path.join(askRepeatDir(dir, fixture, k), "answers.json")); k++) {
    folders.push(askRepeatDir(dir, fixture, k));
  }
  return folders;
}

export function readAnswers(folder: string): AskAnswer[] {
  return JSON.parse(readFileSync(path.join(folder, "answers.json"), "utf8")) as AskAnswer[];
}

export function writeAnswers(folder: string, answers: AskAnswer[]): void {
  writeJson(path.join(folder, "answers.json"), answers);
}

export interface AskScores {
  fixture: string;
  cards: Scorecard[];
}

// Every repeat scored with the current checks and questions, writing nothing.
export function scoreAskOutputs(dir: string, meta: AskRunMeta): AskScores[] {
  return meta.fixtures.map((entry) => {
    const fixture = loadFixture(entry.id);
    return {
      fixture: entry.id,
      cards: askRepeatDirs(dir, entry.id).map((folder) =>
        scoreAsk(entry.id, fixture.ask ?? [], readAnswers(folder), askSessions(fixture)),
      ),
    };
  });
}

const MARK = { pass: "✅", fail: "❌", skip: "➖" } as const;

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

export function renderAskRates({ fixture, cards }: AskScores): string {
  const rates: CheckRate[] = passRates(cards);
  const columns = cards.map((_, index) => `r${index + 1}`);
  const total = cards[0] ? cards[0].passed + cards[0].failed : 0;
  const mean = cards.reduce((sum, card) => sum + card.passed, 0) / (cards.length || 1);
  return [
    `### ${fixture}: ${Number(mean.toFixed(1))} of ${total} passed, ${cards.length} run${cards.length === 1 ? "" : "s"}`,
    "",
    `| Check | ${columns.join(" | ")} | Passed |`,
    `|---|${columns.map(() => "---|").join("")}---|`,
    ...rates.map((rate) => {
      const flaky = rate.passed > 0 && rate.passed < rate.of ? " (varies)" : "";
      return `| ${cell(rate.label)} | ${rate.statuses.map((status) => MARK[status]).join(" | ")} | ${rate.of ? `${rate.passed}/${rate.of}` : "skipped"}${flaky} |`;
    }),
  ].join("\n");
}

function renderAskSummary(dir: string, meta: AskRunMeta, scores: AskScores[]): string {
  const sections = scores.map((scored) => {
    const folders = askRepeatDirs(dir, scored.fixture);
    const repeats = scored.cards.map((card, index) => {
      const answers = readAnswers(folders[index]!);
      const failures = card.checks
        .filter((check) => check.status === "fail" && check.details.length)
        .map(
          (check) =>
            `- **${cell(check.label)}** (${cell(check.value)})\n${check.details.map((detail) => `  - ${cell(detail)}`).join("\n")}`,
        );
      const calls = answers
        .map(
          (answer) =>
            `${answer.id} ${answer.seconds}s, ${answer.steps.length} tool call(s)${answer.steps.length ? ` (${answer.steps.map((step) => step.tool).join(", ")})` : ""}${answer.error ? ", failed" : ""}`,
        )
        .join("; ");
      return [
        `<details><summary>r${index + 1}: ${card.passed} passed, ${card.failed} failed</summary>`,
        "",
        `Answers: ${calls}`,
        "",
        ...(failures.length ? ["Failures:", "", ...failures, ""] : []),
        "</details>",
      ].join("\n");
    });
    return [renderAskRates(scored), "", ...repeats].join("\n");
  });
  const model = meta.model;
  return [
    `# Ask Libby eval run: ${meta.name}`,
    "",
    `- Model: ${model.kind} \`${model.model}\`${model.baseUrl ? ` at ${model.baseUrl}` : ""}`,
    `- Reasoning effort: ${model.reasoningEffort ?? "default"}; temperature: ${model.temperature ?? "provider default"}; provider options: \`${JSON.stringify(model.providerOptions)}\``,
    `- Code: ${meta.git.commit?.slice(0, 12) ?? "unknown"}${meta.git.branch ? ` on ${meta.git.branch}` : ""}${meta.git.dirty ? " (uncommitted changes)" : ""}`,
    `- Run at: ${meta.createdAt}`,
    `- Chat prompt: ${meta.prompt}`,
    `- Material: ledger, recap, title and world from \`${meta.from.run}\` r${meta.from.repeat}`,
    `- Repeats per fixture: ${meta.repeat}; request timeout ${meta.calls.timeoutSeconds}s; retries per question ${meta.calls.retries}`,
    "",
    ...sections.flatMap((section) => [section, ""]),
  ].join("\n");
}

// Scores every finished repeat, writing scorecard.json, run.json's totals
// and pass rates, and summary.md.
export function scoreAskFolder(dir: string, meta: AskRunMeta): AskScores[] {
  const scores = scoreAskOutputs(dir, meta);
  for (const [index, entry] of meta.fixtures.entries()) {
    const { cards } = scores[index]!;
    const folders = askRepeatDirs(dir, entry.id);
    cards.forEach((card, repeat) => {
      writeJson(path.join(folders[repeat]!, "scorecard.json"), card);
      entry.repeats[repeat] = {
        seconds: entry.repeats[repeat]?.seconds ?? 0,
        passed: card.passed,
        failed: card.failed,
        skipped: card.skipped,
      };
    });
    entry.repeats.length = cards.length;
    entry.rates = Object.fromEntries(
      passRates(cards).map((rate) => [rate.id, { passed: rate.passed, of: rate.of }]),
    );
  }
  writeJson(path.join(dir, "run.json"), meta);
  writeFileSync(path.join(dir, "summary.md"), renderAskSummary(dir, meta, scores));
  return scores;
}

// ── Comparing ───────────────────────────────────────────────────────────────

function describe(label: string, meta: AskRunMeta): string {
  const model = meta.model;
  return `${label}: \`${meta.name}\`, ${meta.repeat} run${meta.repeat === 1 ? "" : "s"} per fixture, material from \`${meta.from.run}\` r${meta.from.repeat}, ${model.kind} \`${model.model}\`, chat prompt ${meta.prompt}, code ${meta.git.commit?.slice(0, 7) ?? "?"}${meta.git.dirty ? " (uncommitted changes)" : ""}`;
}

function spread(cards: Scorecard[]): string {
  if (!cards.length) return "?";
  const counts = cards.map((card) => card.passed);
  const mean = counts.reduce((sum, count) => sum + count, 0) / counts.length;
  return `${Number(mean.toFixed(1))} (${Math.min(...counts)}–${Math.max(...counts)})`;
}

// Two Ask Libby runs' pass rates side by side, re-scored with the current
// checks, flagged as eval:compare flags a recap run's.
export function renderAskComparison(before: string, after: string): string {
  const metaA = readAskMeta(before);
  const metaB = readAskMeta(after);
  const a = new Map(scoreAskOutputs(before, metaA).map((s) => [s.fixture, s.cards]));
  const b = new Map(scoreAskOutputs(after, metaB).map((s) => [s.fixture, s.cards]));
  const warnings = [
    ...(JSON.stringify(metaA.model) !== JSON.stringify(metaB.model)
      ? ["the runs used different models or settings"]
      : []),
    ...(JSON.stringify(metaA.from) !== JSON.stringify(metaB.from)
      ? ["the runs read material from different recap runs, so answers had different records"]
      : []),
    ...(metaA.repeat < 2 || metaB.repeat < 2
      ? ["one run has a single repeat per fixture; run with --repeat 3 or more"]
      : []),
  ];
  const sections: string[] = [];
  let flagged = 0;
  let compared = 0;
  for (const fixture of new Set([...a.keys(), ...b.keys()])) {
    const left = a.get(fixture) ?? [];
    const right = b.get(fixture) ?? [];
    const comparisons = compareRates(passRates(left), passRates(right));
    flagged += comparisons.filter((comparison) => comparison.changed).length;
    compared += comparisons.filter((comparison) => comparison.p !== null).length;
    const split = smallestFlaggable(left.length, right.length);
    sections.push(
      `### ${fixture}: ${spread(left)} → ${spread(right)} checks passed per run`,
      "",
      `Smallest change that can be flagged: ${split ? `${split.a}/${left.length} against ${split.b}/${right.length}` : "none"}.`,
      "",
      "| Check | Before | After | p | |",
      "|---|---|---|---|---|",
      ...comparisons.map((comparison) => {
        const notes = [comparison.changed ? "**changed**" : "", comparison.noisy ? "varies" : ""];
        return `| ${cell(comparison.label)} | ${formatRate(comparison.before)} | ${formatRate(comparison.after)} | ${comparison.p === null ? "—" : comparison.p.toFixed(2)} | ${notes.filter(Boolean).join(", ")} |`;
      }),
      "",
    );
  }
  const expected = Math.round(compared * CHANGE_P * 10) / 10;
  return [
    describe("Before", metaA),
    describe("After", metaB),
    "",
    `Chat prompt ${metaA.prompt === metaB.prompt ? "unchanged" : `changed (${metaA.prompt} → ${metaB.prompt})`}. Both runs re-scored with the current checks and questions. **changed** marks a pass-rate change with Fisher's exact p ≤ ${CHANGE_P.toFixed(2)}; up to about ${expected} of ${compared} checks could be flagged by chance.`,
    "",
    ...warnings.flatMap((warning) => [`> **Warning:** ${warning}`, ""]),
    ...sections,
    flagged
      ? `${flagged} check(s) moved by more than run-to-run noise.`
      : "No check moved further than these repeat counts can tell apart from noise.",
  ].join("\n");
}
