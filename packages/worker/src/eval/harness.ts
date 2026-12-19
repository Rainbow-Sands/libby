// Runs the worker's real prompt assembly and inference over a fixture, and
// reads and writes run folders. The database is replaced by fixture input;
// everything from the prompt text to the post-processing is the worker's own
// code (record-pipeline.ts, summarization-inference.ts, ai/models.ts).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { NoObjectGeneratedError, type FlexibleSchema } from "ai";
import {
  planWorldUpdate,
  type AiProviderKind,
  type AiReasoningEffort,
  type RecapLink,
  type RecapSections,
  type ResolvedAiModel,
  type SessionLedger,
  type WorldPageState,
  type WorldPageSummary,
  type WorldUpdate,
} from "@rainbot/db";
import { resolveInferenceLimits } from "../ai/limits.ts";
import { languageModel } from "../ai/models.ts";
import type { PromptLimits } from "../context-budget.ts";
import { OutputTruncatedError } from "../errors.ts";
import * as prompts from "../prompts.ts";
import {
  createRecap,
  createRecapLinks,
  createSessionLedger,
  createTitle,
  createWorldUpdate,
  type CompletionOptions,
} from "../record-pipeline.ts";
import { completeObject, completeText } from "../summarization-inference.ts";
import { stripCodeFence } from "../text.ts";
import { scoreFixture, type PipelineOutput, type Scorecard } from "./checks.ts";
import {
  fixtureCast,
  fixtureMaterial,
  fixtureWorld,
  loadFixture,
  PREVIOUS_SESSION_ID,
  SESSION_ID,
  type Fixture,
} from "./fixtures.ts";

export interface ModelOptions {
  kind: AiProviderKind;
  baseUrl: string | null;
  apiKey: string | null;
  model: string;
  reasoningEffort: AiReasoningEffort | null;
}

// The recap model as resolveAiModel would return it for an admin's provider.
export function evalTarget(options: ModelOptions): ResolvedAiModel {
  return {
    job: "recaps",
    provider: {
      id: "eval",
      name: options.kind,
      kind: options.kind,
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      updatedAt: new Date(0),
    },
    model: options.model,
    reasoningEffort: options.reasoningEffort,
    source: "default",
  };
}

// What the run used, without the API key.
export function modelSettings(target: ResolvedAiModel) {
  const settings = languageModel(target);
  return {
    kind: target.provider.kind,
    baseUrl: target.provider.baseUrl,
    model: target.model,
    reasoningEffort: target.reasoningEffort,
    temperature: settings.temperature ?? null,
    providerOptions: settings.providerOptions ?? null,
  };
}

export interface CallStats {
  stage: string;
  seconds: number;
  finishReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  // The output limit the call was sent with, when it had one.
  maxOutputTokens?: number | null;
  error: string | null;
}

// Everything one fixture's run wrote, as saved in its folder.
export interface FixtureRun {
  ledger: SessionLedger | null;
  recap: RecapSections | null;
  recapMarkdown: string | null;
  title: string | null;
  worldUpdate: WorldUpdate | null;
  recapLinks: { proposed: unknown; kept: RecapLink[] } | null;
  errors: string[];
  calls: CallStats[];
  // Responses that failed the schema, for reading what went wrong.
  rawFailures: Record<string, string>;
}

const TRUNCATED = "Inference output reached the provider or model output limit and was truncated";

function errorMessage(error: unknown): string {
  if (NoObjectGeneratedError.isInstance(error)) {
    if (error.finishReason === "length") return TRUNCATED;
    const cause = error.cause instanceof Error ? error.cause.message : error.message;
    return `Output does not match the schema: ${cause.slice(0, 1500)}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export async function runFixture(
  fixture: Fixture,
  target: ResolvedAiModel,
  log: (message: string) => void = () => {},
  savePrompt?: (stage: string, system: string, prompt: string) => void,
  // The model's limits, as the worker would resolve them when left out.
  limits?: PromptLimits,
): Promise<FixtureRun> {
  const promptLimits = limits ?? (await resolveInferenceLimits(target));
  const run: FixtureRun = {
    ledger: null,
    recap: null,
    recapMarkdown: null,
    title: null,
    worldUpdate: null,
    recapLinks: null,
    errors: [],
    calls: [],
    rawFailures: {},
  };
  const material = fixtureMaterial(fixture);
  let proposedLinks: unknown = null;

  async function timed<T>(
    stage: string,
    call: () => Promise<{
      value: T;
      finishReason: string;
      inputTokens?: number;
      outputTokens?: number;
    }>,
    maxOutputTokens?: number,
  ): Promise<T> {
    log(`  → ${stage}…`);
    const start = performance.now();
    try {
      const data = await call();
      const seconds = (performance.now() - start) / 1000;
      run.calls.push({
        stage,
        seconds: Math.round(seconds * 10) / 10,
        finishReason: data.finishReason,
        inputTokens: data.inputTokens ?? null,
        outputTokens: data.outputTokens ?? null,
        maxOutputTokens: maxOutputTokens ?? null,
        error: null,
      });
      log(
        `    ${seconds.toFixed(1)}s, ${data.inputTokens ?? "?"} in / ${data.outputTokens ?? "?"} out`,
      );
      if (data.finishReason === "length") throw new OutputTruncatedError(TRUNCATED);
      return data.value;
    } catch (error) {
      const message = errorMessage(error);
      if (NoObjectGeneratedError.isInstance(error) && error.text) {
        run.rawFailures[stage] = error.text;
      }
      const last = run.calls.at(-1);
      if (last?.stage === stage) last.error = message;
      else {
        run.calls.push({
          stage,
          seconds: Math.round((performance.now() - start) / 100) / 10,
          finishReason: NoObjectGeneratedError.isInstance(error)
            ? (error.finishReason ?? null)
            : null,
          inputTokens: null,
          outputTokens: null,
          error: message,
        });
      }
      // Kept as it is so the pipeline can tell a prompt or answer too large
      // for the context, and try smaller parts as the worker does.
      if (error instanceof OutputTruncatedError) throw error;
      throw new Error(`${stage}: ${message}`, { cause: error });
    }
  }

  // The same calls tasks.ts makes, without its database lookups.
  const structured =
    (stage: string) =>
    <T>(
      prompt: string,
      system: string,
      schema: FlexibleSchema<T>,
      name: string,
      options: CompletionOptions = {},
    ) => {
      // A long session's ledger is one call per part: "ledger-part-2-of-5".
      const call = options.label ? `${stage}-${options.label.replace(/\W+/g, "-")}` : stage;
      savePrompt?.(call, system, prompt);
      return timed(
        call,
        async () => {
          const data = await completeObject(target, prompt, system, schema, name, {
            maxOutputTokens: options.maxOutputTokens,
          });
          if (name === "recap_links") proposedLinks = data.object;
          return { ...data, value: data.object };
        },
        options.maxOutputTokens,
      );
    };
  const text = (stage: string) => (prompt: string, system: string) => {
    savePrompt?.(stage, system, prompt);
    return timed(stage, async () => {
      const data = await completeText(target, prompt, system);
      const content = stripCodeFence(data.content.trim());
      if (!content) throw new Error("Summarization provider returned an empty response");
      return { ...data, value: content };
    });
  };

  try {
    run.ledger = await createSessionLedger(material, structured("ledger"), promptLimits);
    const recap = await createRecap(material, run.ledger, structured("recap"), promptLimits);
    run.recap = recap.sections;
    run.recapMarkdown = recap.markdown;
    run.title = await createTitle(recap.markdown, fixture.earlierTitles, text("title"));
    run.worldUpdate = await createWorldUpdate(
      {
        world: material.world,
        corrections: material.corrections,
        cast: fixtureCast(fixture),
        ledger: run.ledger,
        recap: run.recap,
      },
      structured("world"),
      promptLimits,
    );
    const after = worldAfterSession(material.world, run.worldUpdate, run.recap);
    const kept = await createRecapLinks(
      { world: after.pages, recap: run.recap },
      structured("links"),
    );
    run.recapLinks = { proposed: proposedLinks, kept };
  } catch (error) {
    run.errors.push(error instanceof Error ? error.message : String(error));
  }
  return run;
}

// The world as the session leaves it, by the worker's own planWorldUpdate,
// and the established pages it renamed.
export function worldAfterSession(
  world: WorldPageState[],
  update: WorldUpdate,
  recap: RecapSections,
): { pages: WorldPageSummary[]; renames: { slug: string; from: string; to: string }[] } {
  const plan = planWorldUpdate(world, update, SESSION_ID, recap);
  const planned = new Map(plan.pages.map((page) => [page.slug, page]));
  const renames = world.flatMap((page) => {
    const next = planned.get(page.slug);
    return next && next.content.name !== page.content.name
      ? [{ slug: page.slug, from: page.content.name, to: next.content.name }]
      : [];
  });
  const merged: WorldPageState[] = [
    ...world.map((page) => {
      const next = planned.get(page.slug);
      return next ? { ...page, kind: next.kind, content: next.content } : page;
    }),
    ...plan.pages
      .filter((page) => page.created)
      .map((page) => ({
        id: `page-${page.slug}`,
        slug: page.slug,
        kind: page.kind,
        content: page.content,
      })),
  ];
  const pages = merged.map(({ content: { facts: _facts, ...header }, ...page }) => ({
    ...page,
    content: header,
    avatarId: null,
    memberUserId: null,
    createdInSessionId: planned.get(page.slug)?.created ? SESSION_ID : PREVIOUS_SESSION_ID,
    revisionSessionId: planned.has(page.slug) ? SESSION_ID : PREVIOUS_SESSION_ID,
  }));
  return { pages, renames };
}

// ── Scoring ─────────────────────────────────────────────────────────────────

export function scoreRun(fixture: Fixture, run: FixtureRun): Scorecard {
  const world = fixtureWorld(fixture);
  const after =
    run.worldUpdate && run.recap ? worldAfterSession(world, run.worldUpdate, run.recap) : null;
  const output: PipelineOutput = {
    ledger: run.ledger,
    recap: run.recap,
    title: run.title,
    worldUpdate: run.worldUpdate,
    renames: after?.renames ?? null,
    worldAfter: run.recapLinks && after ? after.pages : null,
    proposedLinks: proposedCount(run.recapLinks?.proposed),
    links: run.recapLinks?.kept ?? null,
  };
  return scoreFixture(
    fixture.id,
    output,
    {
      lines: fixture.lines,
      durationSeconds: fixture.durationSeconds,
      members: fixture.members,
      world,
      earlierTitles: fixture.earlierTitles,
      expectations: fixture.expectations,
    },
    run.errors,
  );
}

function proposedCount(proposed: unknown): number | null {
  const links = (proposed as { links?: unknown } | null)?.links;
  return Array.isArray(links) ? links.length : null;
}

// ── Run folders ─────────────────────────────────────────────────────────────

export interface RunMeta {
  name: string;
  createdAt: string;
  git: { commit: string | null; branch: string | null; dirty: boolean | null };
  model: ReturnType<typeof modelSettings>;
  // Short hashes of the system prompts, so a prompt change shows in a diff.
  prompts: Record<string, string>;
  // The context, output and thinking limits prompts were sized for, when the
  // run recorded them.
  limits?: PromptLimits;
  fixtures: { id: string; passed: number; failed: number; skipped: number; seconds: number }[];
}

export function promptHashes(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(prompts).map(([name, text]) => [
      name,
      createHash("sha256").update(String(text)).digest("hex").slice(0, 12),
    ]),
  );
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readJson<T>(file: string): T | null {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : null;
}

export function writeFixtureRun(dir: string, run: FixtureRun): void {
  mkdirSync(dir, { recursive: true });
  if (run.ledger) writeJson(path.join(dir, "ledger.json"), run.ledger);
  if (run.recap) writeJson(path.join(dir, "recap.json"), run.recap);
  if (run.recapMarkdown) writeFileSync(path.join(dir, "recap.md"), `${run.recapMarkdown}\n`);
  if (run.title !== null) writeFileSync(path.join(dir, "title.txt"), `${run.title}\n`);
  if (run.worldUpdate) writeJson(path.join(dir, "world-update.json"), run.worldUpdate);
  if (run.recapLinks) writeJson(path.join(dir, "recap-links.json"), run.recapLinks);
  writeJson(path.join(dir, "calls.json"), {
    errors: run.errors,
    calls: run.calls,
    rawFailures: run.rawFailures,
  });
}

export function readFixtureRun(dir: string): FixtureRun {
  const calls = readJson<Pick<FixtureRun, "errors" | "calls" | "rawFailures">>(
    path.join(dir, "calls.json"),
  );
  const title = existsSync(path.join(dir, "title.txt"))
    ? readFileSync(path.join(dir, "title.txt"), "utf8").replace(/\n$/, "")
    : null;
  const recapMarkdown = existsSync(path.join(dir, "recap.md"))
    ? readFileSync(path.join(dir, "recap.md"), "utf8").replace(/\n$/, "")
    : null;
  return {
    ledger: readJson(path.join(dir, "ledger.json")),
    recap: readJson(path.join(dir, "recap.json")),
    recapMarkdown,
    title,
    worldUpdate: readJson(path.join(dir, "world-update.json")),
    recapLinks: readJson(path.join(dir, "recap-links.json")),
    errors: calls?.errors ?? [],
    calls: calls?.calls ?? [],
    rawFailures: calls?.rawFailures ?? {},
  };
}

export function readRunMeta(dir: string): RunMeta {
  const meta = readJson<RunMeta>(path.join(dir, "run.json"));
  if (!meta) throw new Error(`${dir} has no run.json`);
  return meta;
}

// Scores every fixture in a run folder and writes scorecard.json files,
// run.json's totals and summary.md.
// Scores a run folder's saved output with the current checks, writing
// nothing.
export function scoreRunOutputs(dir: string, meta: RunMeta): Scorecard[] {
  return meta.fixtures.map((entry) =>
    scoreRun(loadFixture(entry.id), readFixtureRun(path.join(dir, entry.id))),
  );
}

// What makes two runs' outputs comparable: the provider, model and settings.
export function modelDifferences(a: RunMeta["model"], b: RunMeta["model"]): string[] {
  const keys = ["kind", "baseUrl", "model", "reasoningEffort", "temperature"] as const;
  const differences: string[] = keys
    .filter((key) => a[key] !== b[key])
    .map((key) => `${key}: ${String(a[key])} → ${String(b[key])}`);
  if (JSON.stringify(a.providerOptions) !== JSON.stringify(b.providerOptions)) {
    differences.push(
      `providerOptions: ${JSON.stringify(a.providerOptions)} → ${JSON.stringify(b.providerOptions)}`,
    );
  }
  return differences;
}

export function scoreRunFolder(dir: string, meta: RunMeta): Scorecard[] {
  const cards = meta.fixtures.map((entry) => {
    const fixture = loadFixture(entry.id);
    const run = readFixtureRun(path.join(dir, entry.id));
    const card = scoreRun(fixture, run);
    writeJson(path.join(dir, entry.id, "scorecard.json"), card);
    Object.assign(entry, { passed: card.passed, failed: card.failed, skipped: card.skipped });
    return card;
  });
  writeJson(path.join(dir, "run.json"), meta);
  writeFileSync(path.join(dir, "summary.md"), renderSummary(dir, meta, cards));
  return cards;
}

const MARK = { pass: "✅", fail: "❌", skip: "➖" } as const;

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

export function renderScorecard(card: Scorecard): string {
  const rows = card.checks.map(
    (check) => `| ${MARK[check.status]} | ${cell(check.label)} | ${cell(check.value)} |`,
  );
  const details = card.checks
    .filter((check) => check.status === "fail" && check.details.length)
    .map(
      (check) =>
        `- **${check.label}**\n${check.details.map((detail) => `  - ${cell(detail)}`).join("\n")}`,
    );
  return [
    `### ${card.fixture}: ${card.passed} passed, ${card.failed} failed, ${card.skipped} skipped`,
    "",
    "| | Check | Result |",
    "|---|---|---|",
    ...rows,
    ...(details.length ? ["", "Failures:", "", ...details] : []),
  ].join("\n");
}

function renderSummary(dir: string, meta: RunMeta, cards: Scorecard[]): string {
  const model = meta.model;
  const thinking = JSON.stringify(model.providerOptions);
  const sections = cards.map((card) => {
    const run = readFixtureRun(path.join(dir, card.fixture));
    const calls = run.calls
      .map(
        (call) =>
          `${call.stage} ${call.seconds}s${call.outputTokens ? ` (${call.inputTokens ?? "?"} in / ${call.outputTokens} out)` : ""}${call.error ? " failed" : ""}`,
      )
      .join(", ");
    return [
      renderScorecard(card),
      "",
      `Title: ${run.title ?? "(none)"}`,
      "",
      `Calls: ${calls || "none"}`,
      "",
      ...(run.recap
        ? ["<details><summary>Recap</summary>", "", run.recap.recap, "", "</details>"]
        : []),
    ].join("\n");
  });
  const passed = cards.reduce((sum, card) => sum + card.passed, 0);
  const total = cards.reduce((sum, card) => sum + card.passed + card.failed, 0);
  return [
    `# Eval run: ${meta.name}`,
    "",
    `- Model: ${model.kind} \`${model.model}\`${model.baseUrl ? ` at ${model.baseUrl}` : ""}`,
    `- Reasoning effort: ${model.reasoningEffort ?? "default"}; temperature: ${model.temperature ?? "provider default"}; provider options: \`${thinking}\``,
    `- Code: ${meta.git.commit?.slice(0, 12) ?? "unknown"}${meta.git.branch ? ` on ${meta.git.branch}` : ""}${meta.git.dirty ? " (uncommitted changes)" : ""}`,
    `- Run at: ${meta.createdAt}`,
    `- Checks passed: ${passed}/${total}`,
    "",
    ...sections.flatMap((section) => [section, ""]),
  ].join("\n");
}
