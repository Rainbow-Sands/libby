import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, test } from "vitest";
import type { AskAnswer } from "./ask-checks.ts";
import {
  askQuestion,
  askRepeatDir,
  isAskRun,
  readAskMeta,
  renderAskComparison,
  scoreAskFolder,
  writeAnswers,
  type AskRunMeta,
} from "./ask.ts";
import { askMaterial } from "./ask-material.ts";
import { FIXTURES_DIR, loadFixture } from "./fixtures.ts";
import { readFixtureRun, repeatDirs } from "./harness.ts";

const BASELINE = path.join(FIXTURES_DIR, "..", "runs", "baseline");
const fixture = loadFixture("hollowmere");
const material = askMaterial(fixture, readFixtureRun(repeatDirs(BASELINE, "hollowmere")[0]!));
const question = fixture.ask!.find((candidate) => candidate.id === "time-puddle")!;

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 2, text: 2, reasoning: 0 },
};

// A model that answers each call with the next scripted step.
function scripted(steps: (() => unknown)[]) {
  const prompts: unknown[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async (options) => {
      prompts.push(options.prompt);
      return steps.shift()!() as never;
    },
  });
  return { model, prompts };
}

const toolCall = (toolName: string, input: unknown) => () => ({
  content: [{ type: "tool-call", toolCallId: "c1", toolName, input: JSON.stringify(input) }],
  finishReason: { unified: "tool-calls", raw: undefined },
  usage,
  warnings: [],
});
const text = (value: string) => () => ({
  content: [{ type: "text", text: value }],
  finishReason: { unified: "stop", raw: undefined },
  usage,
  warnings: [],
});

function busy(): never {
  throw new APICallError({
    message: "Too Many Requests",
    url: "http://localhost/v1/chat/completions",
    requestBodyValues: {},
    statusCode: 429,
  });
}

describe("askQuestion", () => {
  test("runs the chat's tools and keeps each call with the answer", async () => {
    const { model, prompts } = scripted([
      toolCall("searchCampaign", { query: "puddle" }),
      text("Doran said it as the fight began (Session 2, 0:17:00)."),
    ]);
    const answer = await askQuestion(material, { model }, question, { retries: 0 });
    expect(answer.error).toBeNull();
    expect(answer.text).toBe("Doran said it as the fight began (Session 2, 0:17:00).");
    expect(answer.steps).toHaveLength(1);
    expect(answer.steps[0]!.tool).toBe("searchCampaign");
    expect(answer.steps[0]!.output).toMatch(/0:17:00/);
    expect(answer.inputTokens).toBe(6);
    expect(JSON.stringify(prompts[0])).toContain(question.question);
  });

  test("asks again after a busy server, and records a failure it can't get past", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    const { model } = scripted([busy, text("At 0:17:00 (Session 2, 0:17:00).")]);
    const answer = await askQuestion(material, { model }, question, { retries: 1, sleep });
    expect(answer.error).toBeNull();
    expect(waits).toEqual([30_000]);

    const failing = scripted([busy, busy]);
    const failed = await askQuestion(material, { model: failing.model }, question, {
      retries: 1,
      sleep,
    });
    expect(failed.error).toMatch(/Too Many Requests/);
    expect(failed.text).toBe("");
  });

  test("calls an empty answer an error", async () => {
    const { model } = scripted([text("  ")]);
    expect((await askQuestion(material, { model }, question, { retries: 0 })).error).toBe(
      "Empty answer",
    );
  });
});

// A run folder with the given answer texts for every hollowmere question,
// one list per repeat.
function runFolder(name: string, repeats: string[][]): string {
  const dir = mkdtempSync(path.join(tmpdir(), `ask-${name}-`));
  const meta: AskRunMeta = {
    kind: "ask",
    name,
    createdAt: "2026-12-19T00:00:00.000Z",
    git: { commit: "abc1234", branch: "main", dirty: false },
    model: {
      kind: "openai-compatible",
      baseUrl: "http://localhost:9292/v1",
      model: "m",
      reasoningEffort: null,
      temperature: null,
      providerOptions: null,
    },
    prompt: "p",
    repeat: repeats.length,
    from: { run: "eval/runs/baseline", repeat: 1, commit: null },
    calls: { timeoutSeconds: 1800, retries: 2 },
    fixtures: [{ id: "hollowmere", repeats: [], rates: {} }],
  };
  writeFileSync(path.join(dir, "run.json"), JSON.stringify(meta));
  repeats.forEach((texts, index) => {
    const folder = askRepeatDir(dir, "hollowmere", index + 1);
    mkdirSync(folder, { recursive: true });
    writeAnswers(
      folder,
      fixture.ask!.map(
        (q, i): AskAnswer => ({
          id: q.id,
          question: q.question,
          text: texts[i] ?? "",
          error: texts[i] ? null : "Empty answer",
          steps: [],
          seconds: 1,
          finishReason: "stop",
          inputTokens: 1,
          outputTokens: 1,
        }),
      ),
    );
  });
  return dir;
}

test("a run folder is scored, summarised and compared", () => {
  const good = fixture.ask!.map((q) =>
    q.id === "time-puddle" ? "Doran said the puddle line (Session 2, 0:17:00)." : "",
  );
  const before = runFolder("before", [good, good, good]);
  const after = runFolder("after", [[], [], []]);
  expect(isAskRun(before)).toBe(true);
  expect(isAskRun(BASELINE)).toBe(false);

  const [scored] = scoreAskFolder(before, readAskMeta(before));
  const puddle = scored!.cards[0]!.checks.find((check) => check.id === "ask-time-puddle")!;
  expect(puddle.status).toBe("pass");

  const comparison = renderAskComparison(before, after);
  expect(comparison).toMatch(/Before: `before`, 3 runs per fixture/);
  expect(comparison).toMatch(
    /\| Ask \(time\): When did Doran say .* \| 3\/3 \| 0\/3 \| 0\.10 \| \*\*changed\*\* \|/,
  );
});
