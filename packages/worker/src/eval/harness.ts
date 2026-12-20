// Runs the worker's real prompt assembly and inference over a fixture, and
// reads and writes run folders. The database is replaced by fixture input;
// everything from the prompt text to the post-processing is the worker's own
// code (record-pipeline.ts, summarization-inference.ts, ai/models.ts).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
import { languageModel } from "../ai/models.ts";
import * as prompts from "../prompts.ts";
import {
  createRecap,
  createRecapLinks,
  createSessionLedger,
  createTitle,
  createWorldUpdate,
} from "../record-pipeline.ts";
import { completeObject, completeText } from "../summarization-inference.ts";
import { stripCodeFence } from "../text.ts";
import { scoreFixture, type PipelineOutput, type Scorecard } from "./checks.ts";
import { renderCoverage } from "./coverage.ts";
import {
  EMPTY_RESPONSE,
  leftOutStages,
  passRates,
  retryAdvice,
  STAGES,
  type CheckRate,
  type Stage,
} from "./repeats.ts";
import {
  fixtureSpeakers,
  fixtureTable,
  fixtureMaterial,
  fixtureQuests,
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

// The recap model (or another job's, such as Ask Libby's "chat") as
// resolveAiModel would return it for an admin's provider.
export function evalTarget(
  options: ModelOptions,
  job: ResolvedAiModel["job"] = "recaps",
): ResolvedAiModel {
  return {
    job,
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
  error: string | null;
  // Earlier attempts at this call that failed and were sent again.
  retries?: { error: string; reason: string; seconds: number; waitedSeconds: number }[];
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
  // Responses that failed the schema, for reading what went wrong. A retried
  // attempt's is kept under "<stage>#<attempt>".
  rawFailures: Record<string, string>;
  // The ledger and recap as the model wrote them, before the pipeline's own
  // clean-up (quotes checked against the transcript, times normalized), so a
  // dropped quote can be told from one the model never wrote. `recap` is the
  // answer the pipeline kept; when its length made it ask again, both answers
  // are in `recapAnswers`, in order.
  modelOutput: { ledger?: unknown; recap?: unknown; recapAnswers?: unknown[] };
  // Stages copied from another run instead of called (see RunOptions.pinned).
  pinned?: Stage[];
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

export interface RunOptions {
  log?: (message: string) => void;
  savePrompt?: (stage: string, system: string, prompt: string) => void;
  // The stages to call the model for (default: all). The others are copied
  // from `pinned`, so a title change can be judged on titles alone.
  stages?: readonly Stage[];
  pinned?: FixtureRun | null;
  // Stages neither called nor copied, which the `pinned` run left out.
  leftOut?: readonly Stage[];
  // How many times a failed call may be sent again (see retryAdvice).
  retries?: number;
  sleep?: (seconds: number) => Promise<void>;
}

const wait = (seconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000));

// A copied stage's output, which a stage that is called needs.
function fromPinned<T>(stage: Stage, value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error(`${stage}: not called, and the --from run has no ${stage} output`);
  }
  return value;
}

export async function runFixture(
  fixture: Fixture,
  target: ResolvedAiModel,
  options: RunOptions = {},
): Promise<FixtureRun> {
  const log = options.log ?? (() => {});
  const { savePrompt, pinned = null } = options;
  const stages = new Set<Stage>(options.stages ?? STAGES);
  const retries = options.retries ?? 0;
  const sleep = options.sleep ?? wait;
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
    modelOutput: {},
    ...(stages.size < STAGES.length && pinned
      ? {
          pinned: STAGES.filter(
            (stage) => !stages.has(stage) && !(options.leftOut ?? []).includes(stage),
          ),
        }
      : {}),
  };
  const material = fixtureMaterial(fixture);
  let proposedLinks: unknown = null;
  const recapAnswers: unknown[] = [];

  async function timed<T>(
    stage: string,
    call: () => Promise<{
      value: T;
      finishReason: string;
      inputTokens?: number;
      outputTokens?: number;
    }>,
  ): Promise<T> {
    const failed: NonNullable<CallStats["retries"]> = [];
    for (let attempt = 1; ; attempt++) {
      log(`  → ${stage}${attempt > 1 ? ` (attempt ${attempt})` : ""}…`);
      const start = performance.now();
      const elapsed = () => Math.round((performance.now() - start) / 100) / 10;
      let answered: CallStats | null = null;
      try {
        const data = await call();
        answered = {
          stage,
          seconds: elapsed(),
          finishReason: data.finishReason,
          inputTokens: data.inputTokens ?? null,
          outputTokens: data.outputTokens ?? null,
          error: null,
          ...(failed.length ? { retries: failed } : {}),
        };
        log(
          `    ${answered.seconds.toFixed(1)}s, ${data.inputTokens ?? "?"} in / ${data.outputTokens ?? "?"} out`,
        );
        if (data.finishReason === "length") throw new Error(TRUNCATED);
        run.calls.push(answered);
        return data.value;
      } catch (error) {
        const message = errorMessage(error);
        const key = attempt > 1 ? `${stage}#${attempt}` : stage;
        if (NoObjectGeneratedError.isInstance(error) && error.text) {
          run.rawFailures[key] = error.text;
        }
        const advice = answered ? null : retryAdvice(error, attempt);
        if (advice && attempt <= retries) {
          log(`    ✗ ${advice.reason}; sending again in ${advice.waitSeconds}s`);
          failed.push({
            error: message,
            reason: advice.reason,
            seconds: elapsed(),
            waitedSeconds: advice.waitSeconds,
          });
          await sleep(advice.waitSeconds);
          continue;
        }
        run.calls.push(
          answered
            ? { ...answered, error: message }
            : {
                stage,
                seconds: elapsed(),
                finishReason: NoObjectGeneratedError.isInstance(error)
                  ? (error.finishReason ?? null)
                  : null,
                inputTokens: null,
                outputTokens: null,
                error: message,
                ...(failed.length ? { retries: failed } : {}),
              },
        );
        throw new Error(`${stage}: ${message}`, { cause: error });
      }
    }
  }

  // The same calls tasks.ts makes, without its database lookups.
  const structured =
    (stage: string) =>
    <T>(prompt: string, system: string, schema: FlexibleSchema<T>, name: string) => {
      savePrompt?.(stage, system, prompt);
      return timed(stage, async () => {
        const data = await completeObject(target, prompt, system, schema, name);
        if (name === "recap_links") proposedLinks = data.object;
        if (stage === "ledger") run.modelOutput.ledger = data.object;
        if (stage === "recap") {
          recapAnswers.push(data.object);
          run.modelOutput.recap ??= data.object;
        }
        return { ...data, value: data.object };
      });
    };
  const text = (stage: string) => (prompt: string, system: string) => {
    savePrompt?.(stage, system, prompt);
    return timed(stage, async () => {
      const data = await completeText(target, prompt, system);
      const content = stripCodeFence(data.content.trim());
      if (!content) throw new Error(EMPTY_RESPONSE);
      return { ...data, value: content };
    });
  };

  // Stages after `stage` that are called and read its output.
  const needed = (...readers: Stage[]) => readers.some((stage) => stages.has(stage));

  try {
    if (stages.has("ledger")) {
      run.ledger = await createSessionLedger(material, structured("ledger"));
    } else {
      run.ledger = pinned?.ledger ?? null;
      if (pinned?.modelOutput.ledger) run.modelOutput.ledger = pinned.modelOutput.ledger;
      if (needed("recap", "world")) fromPinned("ledger", run.ledger);
    }
    if (stages.has("recap")) {
      const recap = await createRecap(
        material,
        fromPinned("ledger", run.ledger),
        structured("recap"),
        (line) => log(`  recap: ${line}`),
      );
      run.modelOutput.recap = recapAnswers[recap.kept];
      if (recapAnswers.length > 1) run.modelOutput.recapAnswers = recapAnswers;
      run.recap = recap.sections;
      run.recapMarkdown = recap.markdown;
    } else {
      run.recap = pinned?.recap ?? null;
      if (pinned?.modelOutput.recap) run.modelOutput.recap = pinned.modelOutput.recap;
      run.recapMarkdown = pinned?.recapMarkdown ?? null;
      if (needed("world", "links")) fromPinned("recap", run.recap);
      if (needed("title")) fromPinned("recap", run.recapMarkdown);
    }
    if (stages.has("title")) {
      run.title = await createTitle(
        fromPinned("recap", run.recapMarkdown),
        fixture.earlierTitles,
        text("title"),
      );
    } else {
      run.title = pinned?.title ?? null;
    }
    if (stages.has("world")) {
      run.worldUpdate = await createWorldUpdate(
        {
          world: material.world,
          corrections: material.corrections,
          table: fixtureTable(fixture),
          speakers: fixtureSpeakers(fixture),
          ledger: fromPinned("ledger", run.ledger),
          recap: fromPinned("recap", run.recap),
        },
        structured("world"),
      );
    } else {
      run.worldUpdate = pinned?.worldUpdate ?? null;
      if (needed("links")) fromPinned("world", run.worldUpdate);
    }
    if (stages.has("links")) {
      const after = worldAfterSession(
        material.world,
        fromPinned("world", run.worldUpdate),
        fromPinned("recap", run.recap),
      );
      const kept = await createRecapLinks(
        { world: after.pages, recap: run.recap! },
        structured("links"),
      );
      run.recapLinks = { proposed: proposedLinks, kept };
    } else {
      run.recapLinks = pinned?.recapLinks ?? null;
    }
  } catch (error) {
    run.errors.push(error instanceof Error ? error.message : String(error));
  }
  return run;
}

// The world as the session leaves it, by the worker's own planWorldUpdate,
// and the established pages it renamed.
// The world after the session with every page's facts, as readPage and
// the world index read it, and which pages the update touched or created.
export function worldStatesAfterSession(
  world: WorldPageState[],
  update: WorldUpdate,
  recap: RecapSections,
): { pages: WorldPageState[]; touched: Set<string>; created: Set<string> } {
  const plan = planWorldUpdate(world, update, SESSION_ID, recap);
  const planned = new Map(plan.pages.map((page) => [page.slug, page]));
  const pages: WorldPageState[] = [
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
  return {
    pages,
    touched: new Set(planned.keys()),
    created: new Set(plan.pages.filter((page) => page.created).map((page) => page.slug)),
  };
}

export function worldAfterSession(
  world: WorldPageState[],
  update: WorldUpdate,
  recap: RecapSections,
): { pages: WorldPageSummary[]; renames: { slug: string; from: string; to: string }[] } {
  const after = worldStatesAfterSession(world, update, recap);
  const bySlug = new Map(after.pages.map((page) => [page.slug, page]));
  const renames = world.flatMap((page) => {
    const next = bySlug.get(page.slug);
    return next && next.content.name !== page.content.name
      ? [{ slug: page.slug, from: page.content.name, to: next.content.name }]
      : [];
  });
  return { pages: after.pages.map((page) => pageSummary(page, after)), renames };
}

// A page as the world index lists it: its header, without facts.
export function pageSummary(
  { content: { facts: _facts, ...header }, ...page }: WorldPageState,
  after: { touched: Set<string>; created: Set<string> },
): WorldPageSummary {
  return {
    ...page,
    content: header,
    avatarId: null,
    memberUserId: null,
    createdInSessionId: after.created.has(page.slug) ? SESSION_ID : PREVIOUS_SESSION_ID,
    revisionSessionId: after.touched.has(page.slug) ? SESSION_ID : PREVIOUS_SESSION_ID,
  };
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
      quests: fixtureQuests(fixture),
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

export interface RepeatTotals {
  passed: number;
  failed: number;
  skipped: number;
  seconds: number;
}

export interface StageSource {
  // The run the output was copied from, or null when this run called it.
  run: string | null;
  repeat: number | null;
  // Short hash of the stage's system prompt, or null when unknown.
  prompt: string | null;
  model: string | null;
  commit: string | null;
  dirty: boolean | null;
}

// The system prompt each stage is written with.
export const STAGE_PROMPTS: Record<Stage, string> = {
  ledger: "SESSION_LEDGER_SYSTEM",
  recap: "RECAP_SYSTEM",
  title: "TITLE_SYSTEM",
  world: "WORLD_UPDATE_SYSTEM",
  links: "RECAP_LINKS_SYSTEM",
};

// The source of a stage this run called.
export function calledSource(meta: Pick<RunMeta, "prompts" | "model" | "git">, stage: Stage) {
  return {
    run: null,
    repeat: null,
    prompt: meta.prompts[STAGE_PROMPTS[stage]] ?? null,
    model: meta.model.model,
    commit: meta.git.commit,
    dirty: meta.git.dirty,
  } satisfies StageSource;
}

// The source of a stage copied from `from` (repeat `repeat`, shown as
// `name`): where that run got it, which may itself have been copied.
export function copiedSource(
  from: RunMeta,
  name: string,
  repeat: number,
  stage: Stage,
): StageSource {
  const source = from.stageSources[stage];
  return source.run === null ? { ...source, run: name, repeat } : source;
}

// Warnings about the stages a run copied: written with a different system
// prompt or model than the stages it called, or by other code (prompt
// assembly and clean-up are not in the prompt hashes).
export function provenanceWarnings(meta: RunMeta): string[] {
  const warnings: string[] = [];
  const commits = new Set<string>();
  for (const stage of STAGES) {
    const source = meta.stageSources[stage];
    if (source.run === null) continue;
    const label = `${stage} (copied from ${source.run} r${source.repeat ?? 1})`;
    const current = meta.prompts[STAGE_PROMPTS[stage]] ?? null;
    if (source.prompt === null) {
      warnings.push(`${label} has no recorded ${STAGE_PROMPTS[stage]} hash`);
    } else if (source.prompt !== current) {
      warnings.push(
        `${label} was written with ${STAGE_PROMPTS[stage]} ${source.prompt}, but this code's is ${current ?? "missing"}`,
      );
    }
    if (source.model !== null && source.model !== meta.model.model) {
      warnings.push(`${label} was written by ${source.model}, not ${meta.model.model}`);
    }
    if (source.commit !== meta.git.commit || source.dirty) {
      commits.add(
        `${stage} at ${source.commit?.slice(0, 7) ?? "?"}${source.dirty ? " (uncommitted)" : ""}`,
      );
    }
  }
  if (commits.size) {
    warnings.push(
      `copied stages were written by other code (${[...commits].join(", ")}); changes to prompt assembly or clean-up since then are not in them`,
    );
  }
  return warnings;
}

export interface RunMeta {
  name: string;
  createdAt: string;
  git: { commit: string | null; branch: string | null; dirty: boolean | null };
  model: ReturnType<typeof modelSettings>;
  // Short hashes of the system prompts, so a prompt change shows in a diff.
  prompts: Record<string, string>;
  // How many times each fixture ran. Repeat k is in <fixture>/r<k>/.
  repeat: number;
  // The stages the model was called for; the rest were copied from `from`,
  // or left out (all of them without `from`; `leftOut` with it).
  stages: Stage[];
  from: { run: string; repeat: number; commit: string | null } | null;
  // With `from`, the stages that run had left out, which this one left out too.
  leftOut?: Stage[];
  // The request timeout and retry budget every call had, or null when the
  // run predates them.
  calls: { timeoutSeconds: number; retries: number } | null;
  // When and from which code an interrupted run was carried on (--resume).
  // `forced` when --force-resume let it carry on under different code.
  resumed?: { at: string; git: RunMeta["git"]; forced?: boolean }[];
  // Where each stage's output came from: called in this run (run null), or
  // copied, with the prompt, model and code that wrote it.
  stageSources: Record<Stage, StageSource>;
  // Why this run should no longer be compared against or pinned to.
  stale?: string;
  fixtures: {
    id: string;
    repeats: RepeatTotals[];
    // Per-check passes out of the repeats the check was scored in.
    rates: Record<string, { passed: number; of: number }>;
  }[];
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
  if (Object.keys(run.modelOutput).length) {
    writeJson(path.join(dir, "model-output.json"), run.modelOutput);
  }
  // Written last: a repeat folder with calls.json is finished (repeatDirs).
  writeJson(path.join(dir, "calls.json"), {
    errors: run.errors,
    calls: run.calls,
    rawFailures: run.rawFailures,
    ...(run.pinned ? { pinned: run.pinned } : {}),
  });
}

export function readFixtureRun(dir: string): FixtureRun {
  const calls = readJson<Pick<FixtureRun, "errors" | "calls" | "rawFailures" | "pinned">>(
    path.join(dir, "calls.json"),
  );
  const title = existsSync(path.join(dir, "title.txt"))
    ? readFileSync(path.join(dir, "title.txt"), "utf8").replace(/\n$/, "")
    : null;
  const recapMarkdown = existsSync(path.join(dir, "recap.md"))
    ? readFileSync(path.join(dir, "recap.md"), "utf8").replace(/\n$/, "")
    : null;
  const ledger = readJson<SessionLedger>(path.join(dir, "ledger.json"));
  return {
    // Ledgers saved before GM notes have none, as the worker reads them.
    ledger: ledger ? { ...ledger, gmNotes: ledger.gmNotes ?? [] } : null,
    recap: readJson(path.join(dir, "recap.json")),
    recapMarkdown,
    title,
    worldUpdate: readJson(path.join(dir, "world-update.json")),
    recapLinks: readJson(path.join(dir, "recap-links.json")),
    errors: calls?.errors ?? [],
    calls: calls?.calls ?? [],
    rawFailures: calls?.rawFailures ?? {},
    modelOutput: readJson(path.join(dir, "model-output.json")) ?? {},
    ...(calls?.pinned ? { pinned: calls.pinned } : {}),
  };
}

// The folder of each finished repeat of a fixture, in order: <fixture>/r1,
// r2, …, or the fixture folder itself for a run from before repeats. A
// repeat is finished once its calls.json is written, which writeFixtureRun
// does last; the folder of a repeat a run was stopped in has none, so it is
// neither scored nor counted, and --resume runs it again.
export function repeatDirs(dir: string, fixture: string): string[] {
  const fixtureDir = path.join(dir, fixture);
  if (!existsSync(path.join(fixtureDir, "r1"))) return [fixtureDir];
  const folders = readdirSync(fixtureDir)
    .filter((name) => /^r\d+$/.test(name))
    .toSorted((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    .map((name) => path.join(fixtureDir, name));
  // Stop at the first unfinished one, so repeat k is always folder rk.
  const unfinished = folders.findIndex((folder) => !existsSync(path.join(folder, "calls.json")));
  return unfinished === -1 ? folders : folders.slice(0, unfinished);
}

export function repeatDir(dir: string, fixture: string, repeat: number): string {
  return path.join(dir, fixture, `r${repeat}`);
}

// Reads run.json, filling in what runs from before repeats left out.
export function readRunMeta(dir: string): RunMeta {
  const raw = readJson<
    Omit<RunMeta, "fixtures"> & {
      fixtures: (Partial<RunMeta["fixtures"][number]> & Partial<RepeatTotals> & { id: string })[];
    }
  >(path.join(dir, "run.json"));
  if (!raw) throw new Error(`${dir} has no run.json`);
  const stages = raw.stages ?? [...STAGES];
  const from = raw.from ?? null;
  // Runs from before stage sources: called stages are this run's own, and a
  // copied stage's prompt and model are unknown.
  const stageSources =
    raw.stageSources ??
    (Object.fromEntries(
      STAGES.map((stage) => [
        stage,
        stages.includes(stage)
          ? calledSource(raw, stage)
          : {
              run: from?.run ?? "unknown",
              repeat: from?.repeat ?? null,
              prompt: null,
              model: null,
              commit: from?.commit ?? null,
              dirty: null,
            },
      ]),
    ) as Record<Stage, StageSource>);
  return {
    ...raw,
    repeat: raw.repeat ?? 1,
    stages,
    from,
    calls: raw.calls ?? null,
    stageSources,
    fixtures: raw.fixtures.map((entry) => ({
      id: entry.id,
      repeats: entry.repeats ?? [
        {
          passed: entry.passed ?? 0,
          failed: entry.failed ?? 0,
          skipped: entry.skipped ?? 0,
          seconds: entry.seconds ?? 0,
        },
      ],
      rates: entry.rates ?? {},
    })),
  };
}

export interface FixtureScores {
  fixture: string;
  // One scorecard per repeat, in order.
  cards: Scorecard[];
}

// Scores a run folder's saved output with the current checks, writing
// nothing.
export function scoreRunOutputs(dir: string, meta: RunMeta): FixtureScores[] {
  return meta.fixtures.map((entry) => {
    const fixture = loadFixture(entry.id);
    return {
      fixture: entry.id,
      cards: repeatDirs(dir, entry.id).map((folder) => scoreRun(fixture, readFixtureRun(folder))),
    };
  });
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

// Why a run can't be carried on with the given settings: its repeats would
// not be comparable. That covers the model, its settings, the system prompts,
// what is pinned, and the code (prompt assembly and clean-up are not in the
// prompt hashes). `force` (--force-resume) lets the code differ; the run
// records it, and summary.md and eval:compare show it.
export function resumeProblems(
  existing: RunMeta,
  fresh: RunMeta,
  { force = false }: { force?: boolean } = {},
): string[] {
  const problems = modelDifferences(existing.model, fresh.model);
  const changed = [...new Set([...Object.keys(existing.prompts), ...Object.keys(fresh.prompts)])]
    .filter((name) => existing.prompts[name] !== fresh.prompts[name])
    .toSorted();
  if (changed.length) problems.push(`system prompts changed: ${changed.join(", ")}`);
  if (existing.repeat !== fresh.repeat) {
    problems.push(`repeat: ${existing.repeat} → ${fresh.repeat}`);
  }
  if (existing.stages.join() !== fresh.stages.join()) {
    problems.push(`stages: ${existing.stages.join(",")} → ${fresh.stages.join(",")}`);
  }
  if (JSON.stringify(existing.from) !== JSON.stringify(fresh.from)) {
    problems.push("--from or --from-repeat changed");
  }
  if (JSON.stringify(existing.calls) !== JSON.stringify(fresh.calls)) {
    problems.push(
      `timeout or retries: ${JSON.stringify(existing.calls)} → ${JSON.stringify(fresh.calls)}`,
    );
  }
  if (!force) {
    if (existing.git.commit !== fresh.git.commit) {
      problems.push(
        `code: ${existing.git.commit?.slice(0, 12) ?? "?"} → ${fresh.git.commit?.slice(0, 12) ?? "?"} (--force-resume to carry on anyway)`,
      );
    }
    if (existing.git.dirty || fresh.git.dirty) {
      problems.push("uncommitted changes in the repository (--force-resume to carry on anyway)");
    }
  }
  return problems;
}

// Whether a run carried on under different code than it started with.
export function resumedAcrossCode(meta: RunMeta): boolean {
  return (meta.resumed ?? []).some(
    (entry) => entry.forced || entry.git.commit !== meta.git.commit || entry.git.dirty,
  );
}

// Calls sent again and calls that failed for good, per stage, over a
// fixture's finished repeats.
export function retryCounts(
  dir: string,
  fixture: string,
): Record<string, { retries: number; failed: number }> {
  const counts: Record<string, { retries: number; failed: number }> = {};
  for (const folder of repeatDirs(dir, fixture)) {
    for (const call of readFixtureRun(folder).calls) {
      const count = (counts[call.stage] ??= { retries: 0, failed: 0 });
      count.retries += call.retries?.length ?? 0;
      if (call.error) count.failed++;
    }
  }
  return counts;
}

// Scores every repeat of every fixture in a run folder and writes their
// scorecard.json files, run.json's totals and pass rates, and summary.md.
export function scoreRunFolder(dir: string, meta: RunMeta): FixtureScores[] {
  const scores = scoreRunOutputs(dir, meta);
  for (const [index, entry] of meta.fixtures.entries()) {
    const { cards } = scores[index]!;
    const folders = repeatDirs(dir, entry.id);
    cards.forEach((card, repeat) => {
      writeJson(path.join(folders[repeat]!, "scorecard.json"), card);
      const totals = { passed: card.passed, failed: card.failed, skipped: card.skipped };
      entry.repeats[repeat] = { seconds: entry.repeats[repeat]?.seconds ?? 0, ...totals };
    });
    entry.repeats.length = cards.length;
    entry.rates = Object.fromEntries(
      passRates(cards).map((rate) => [rate.id, { passed: rate.passed, of: rate.of }]),
    );
  }
  writeJson(path.join(dir, "run.json"), meta);
  writeFileSync(path.join(dir, "summary.md"), renderSummary(dir, meta, scores));
  return scores;
}

const MARK = { pass: "✅", fail: "❌", skip: "➖" } as const;

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

export function renderScorecard(card: Scorecard, heading = card.fixture): string {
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
    `### ${heading}: ${card.passed} passed, ${card.failed} failed, ${card.skipped} skipped`,
    "",
    "| | Check | Result |",
    "|---|---|---|",
    ...rows,
    ...(details.length ? ["", "Failures:", "", ...details] : []),
  ].join("\n");
}

function spread(cards: Scorecard[]): string {
  const counts = cards.map((card) => card.passed);
  const mean = counts.reduce((sum, count) => sum + count, 0) / (counts.length || 1);
  const total = cards[0] ? cards[0].passed + cards[0].failed : 0;
  const range = counts.length > 1 ? ` (${Math.min(...counts)}–${Math.max(...counts)})` : "";
  return `${Number(mean.toFixed(1))}${range} of ${total} passed, ${cards.length} run${cards.length === 1 ? "" : "s"}`;
}

// A fixture's checks, one column per repeat, with each check's pass rate.
export function renderRates({ fixture, cards }: FixtureScores): string {
  const rates: CheckRate[] = passRates(cards);
  const columns = cards.map((_, index) => `r${index + 1}`);
  return [
    `### ${fixture}: ${spread(cards)}`,
    "",
    `| Check | ${columns.join(" | ")} | Passed |`,
    `|---|${columns.map(() => "---|").join("")}---|`,
    ...rates.map((rate) => {
      const marks = rate.statuses.map((status) => MARK[status]);
      const flaky = rate.passed > 0 && rate.passed < rate.of ? " (varies)" : "";
      return `| ${cell(rate.label)} | ${marks.join(" | ")} | ${rate.of ? `${rate.passed}/${rate.of}` : "skipped"}${flaky} |`;
    }),
  ].join("\n");
}

// The fixture's key events by hour, pooled over its repeats, or "" when it
// lists none.
export function renderFixtureCoverage({ fixture, cards }: FixtureScores): string {
  const reports = cards.flatMap((card) => (card.coverage ? [card.coverage] : []));
  return reports.length ? renderCoverage(fixture, reports) : "";
}

function renderCalls(calls: CallStats[]): string {
  return (
    calls
      .map((call) => {
        const tokens = call.outputTokens
          ? ` (${call.inputTokens ?? "?"} in / ${call.outputTokens} out)`
          : "";
        const retried = call.retries?.length
          ? `, retried after ${call.retries.map((retry) => retry.reason).join(", ")}`
          : "";
        return `${call.stage} ${call.seconds}s${tokens}${call.error ? " failed" : ""}${retried}`;
      })
      .join("; ") || "none"
  );
}

function renderSummary(dir: string, meta: RunMeta, scores: FixtureScores[]): string {
  const model = meta.model;
  const thinking = JSON.stringify(model.providerOptions);
  const sections = scores.map((scored) => {
    const folders = repeatDirs(dir, scored.fixture);
    const repeats = scored.cards.map((card, index) => {
      const run = readFixtureRun(folders[index]!);
      const failures = card.checks
        .filter((check) => check.status === "fail" && check.details.length)
        .map(
          (check) =>
            `- **${check.label}** (${cell(check.value)})\n${check.details.map((detail) => `  - ${cell(detail)}`).join("\n")}`,
        );
      return [
        `<details><summary>r${index + 1}: ${card.passed} passed, ${card.failed} failed. Title: ${cell(run.title ?? "(none)")}</summary>`,
        "",
        `Calls: ${renderCalls(run.calls)}${run.pinned ? `. Copied from ${meta.from?.run ?? "another run"}: ${run.pinned.join(", ")}` : ""}`,
        "",
        ...(failures.length ? ["Failures:", "", ...failures, ""] : []),
        ...(run.recap ? ["Recap:", "", run.recap.recap, ""] : []),
        "</details>",
      ].join("\n");
    });
    const coverage = renderFixtureCoverage(scored);
    return [renderRates(scored), "", ...(coverage ? [coverage, ""] : []), ...repeats].join("\n");
  });
  const passed = scores.flatMap((s) => s.cards).reduce((sum, card) => sum + card.passed, 0);
  const total = scores
    .flatMap((s) => s.cards)
    .reduce((sum, card) => sum + card.passed + card.failed, 0);
  const leftOut = leftOutStages(meta);
  const pinned = STAGES.filter((stage) => !meta.stages.includes(stage) && !leftOut.includes(stage));
  return [
    `# Eval run: ${meta.name}`,
    "",
    `- Model: ${model.kind} \`${model.model}\`${model.baseUrl ? ` at ${model.baseUrl}` : ""}`,
    `- Reasoning effort: ${model.reasoningEffort ?? "default"}; temperature: ${model.temperature ?? "provider default"}; provider options: \`${thinking}\``,
    `- Code: ${meta.git.commit?.slice(0, 12) ?? "unknown"}${meta.git.branch ? ` on ${meta.git.branch}` : ""}${meta.git.dirty ? " (uncommitted changes)" : ""}`,
    `- Run at: ${meta.createdAt}`,
    ...(meta.stale ? [`- **Stale, don't compare against or pin to this run:** ${meta.stale}`] : []),
    `- Repeats per fixture: ${meta.repeat}`,
    ...(meta.resumed?.length
      ? [
          `- Resumed after an interruption: ${meta.resumed.map((entry) => `${entry.at} at ${entry.git.commit?.slice(0, 12) ?? "unknown"}${entry.forced ? " (forced, under different code)" : ""}`).join("; ")}`,
        ]
      : []),
    ...(pinned.length || leftOut.length
      ? [
          [
            `- Stages called: ${meta.stages.join(", ")}`,
            ...(meta.from && pinned.length
              ? [`copied from \`${meta.from.run}\` r${meta.from.repeat}: ${pinned.join(", ")}`]
              : []),
            ...(leftOut.length ? [`left out: ${leftOut.join(", ")}`] : []),
          ].join("; "),
        ]
      : []),
    ...(meta.calls
      ? [
          `- Request timeout: ${meta.calls.timeoutSeconds}s; retries per call: ${meta.calls.retries}`,
        ]
      : []),
    ...provenanceWarnings(meta).map((warning) => `- **Warning:** ${warning}`),
    `- Checks passed: ${passed}/${total} across all repeats`,
    "",
    ...sections.flatMap((section) => [section, ""]),
  ].join("\n");
}
