// Pure helpers for repeated runs: which stages feed each check, per-check
// pass rates across a fixture's repeats, the comparison of two runs' rates,
// and which failed model calls are worth sending again.

import { APICallError, NoObjectGeneratedError } from "ai";
import { isConnectionFailure } from "../ai/reachability.ts";
import { isSlowResponse } from "../ai/http.ts";
import { contextOverflow } from "../context-overflow.ts";
import type { CheckResult, Scorecard } from "./checks.ts";
import type { FixtureTrap, TrapScope } from "./fixtures.ts";

// The pipeline's stages, in the order they run. Each reads the outputs of
// the ones before it: the recap reads the ledger, the title reads the recap,
// the world update reads both, and the links read the recap and the world.
export const STAGES = ["ledger", "recap", "title", "world", "links"] as const;
export type Stage = (typeof STAGES)[number];

// The stages that read each stage's output.
export const STAGE_READERS: Record<Stage, Stage[]> = {
  ledger: ["recap", "world"],
  recap: ["title", "world", "links"],
  title: [],
  world: ["links"],
  links: [],
};

// Problems with calling only `stages`: a called stage whose readers are
// copied would leave its new output unread, so the copied readers would
// still reflect the other run's version of it. A reader in `absent`, which
// the --from run left out, has nothing to copy, so it is left out too.
export function stageGaps(stages: readonly Stage[], absent: readonly Stage[] = []): string[] {
  return stages.flatMap((stage) => {
    const missing = STAGE_READERS[stage].filter(
      (reader) => !stages.includes(reader) && !absent.includes(reader),
    );
    return missing.length
      ? [`${stage} is called but ${missing.join(" and ")}, which read it, would be copied`]
      : [];
  });
}

// Whether `stages` are the pipeline's first stages and nothing else, which
// can run with the rest left out: nothing called reads a stage not called.
export function leadingStages(stages: readonly Stage[]): boolean {
  return stages.length > 0 && stages.every((stage, index) => STAGES[index] === stage);
}

// The stages a run neither called nor copied: without `from`, every stage
// it did not call; with it, the ones the run it copied from had left out.
export function leftOutStages(meta: {
  stages: readonly Stage[];
  from: unknown;
  leftOut?: readonly Stage[];
}): Stage[] {
  return STAGES.filter((stage) =>
    meta.from ? (meta.leftOut ?? []).includes(stage) : !meta.stages.includes(stage),
  );
}

export function parseStages(value: string): Stage[] {
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  for (const name of names) {
    if (!(STAGES as readonly string[]).includes(name)) {
      throw new Error(`Unknown stage ${name}; stages are ${STAGES.join(", ")}`);
    }
  }
  if (!names.length) throw new Error("Name at least one stage");
  return STAGES.filter((stage) => names.includes(stage));
}

const SCOPE_STAGES: Record<TrapScope, Stage> = {
  ledger: "ledger",
  recap: "recap",
  title: "title",
  world: "world",
};

// The stages whose output a check reads. A check none of a run's rerun
// stages feed scores outputs copied from another run, so it says nothing
// about the change.
export function checkStages(id: string, traps: FixtureTrap[]): Stage[] {
  switch (id) {
    case "pipeline":
      return [...STAGES];
    case "quotes-found":
    case "quotes-verbatim":
    case "quote-speakers":
    case "quote-times":
    case "expected-quotes":
    case "at-on-line":
      return ["ledger", "recap"];
    case "at-in-session":
      return ["ledger", "recap", "world"];
    case "recap-length":
    case "recap-prose":
    case "open-threads":
      return ["recap"];
    case "title":
    case "title-repeat":
      return ["title"];
    case "names-stable":
      return ["world"];
    case "mishearings":
      return ["ledger", "recap", "title", "world"];
    case "link-precision":
      return ["links"];
    case "coverage-ledger":
    case "coverage-middle-ledger":
      return ["ledger"];
    case "coverage-recap":
    case "coverage-middle-recap":
      return ["recap"];
  }
  if (id.startsWith("trap:")) {
    const trap = traps.find((candidate) => `trap:${candidate.id}` === id);
    if (trap) return STAGES.filter((stage) => trap.scopes.some((s) => SCOPE_STAGES[s] === stage));
  }
  // A GM note is kept in the ledger and the recap.
  if (id.startsWith("gm-note:")) {
    const trap = traps.find((candidate) => `gm-note:${candidate.id}` === id);
    if (trap) {
      return (["ledger", "recap"] as const).filter((stage) => trap.scopes.includes(stage));
    }
  }
  return [...STAGES];
}

// ── Pass rates ──────────────────────────────────────────────────────────────

export interface CheckRate {
  id: string;
  label: string;
  // Repeats the check passed in, out of those it was not skipped in.
  passed: number;
  of: number;
  // The status in each repeat, in order.
  statuses: CheckResult["status"][];
}

export function passRates(cards: Scorecard[]): CheckRate[] {
  const rates = new Map<string, CheckRate>();
  cards.forEach((card, index) => {
    for (const check of card.checks) {
      let rate = rates.get(check.id);
      if (!rate) {
        rate = { id: check.id, label: check.label, passed: 0, of: 0, statuses: [] };
        rates.set(check.id, rate);
      }
      // A check missing from an earlier repeat counts as skipped there.
      while (rate.statuses.length < index) rate.statuses.push("skip");
      rate.statuses.push(check.status);
      if (check.status !== "skip") rate.of++;
      if (check.status === "pass") rate.passed++;
    }
  });
  for (const rate of rates.values()) {
    while (rate.statuses.length < cards.length) rate.statuses.push("skip");
  }
  return [...rates.values()];
}

export function formatRate(rate: Pick<CheckRate, "passed" | "of"> | undefined): string {
  return rate ? (rate.of ? `${rate.passed}/${rate.of}` : "skipped") : "—";
}

// ── Comparing two runs ──────────────────────────────────────────────────────

// Two-sided Fisher exact test for a 2×2 table: a of n1 passes against b of
// n2. The p-value is the chance, if both runs had the same pass rate, of a
// split at least as lopsided as this one: the sum of the probabilities of
// every table with the same margins that is no more likely than the
// observed one.
export function fisherExact(a: number, n1: number, b: number, n2: number): number {
  const passes = a + b;
  const total = n1 + n2;
  const logChoose = (n: number, k: number) =>
    logFactorial(n) - logFactorial(k) - logFactorial(n - k);
  const probability = (x: number) =>
    Math.exp(logChoose(n1, x) + logChoose(n2, passes - x) - logChoose(total, passes));
  const observed = probability(a);
  let p = 0;
  for (let x = Math.max(0, passes - n2); x <= Math.min(n1, passes); x++) {
    const px = probability(x);
    // A relative tolerance, so tables as likely as the observed one count.
    if (px <= observed * (1 + 1e-9)) p += px;
  }
  return Math.min(1, p);
}

function logFactorial(n: number): number {
  let sum = 0;
  for (let i = 2; i <= n; i++) sum += Math.log(i);
  return sum;
}

// A pass-rate change is reported as a change only when Fisher's test puts
// it at p ≤ 0.10. With three repeats a side that takes all-pass against
// all-fail (3/3 against 0/3, p = 0.10); with five, 5/5 against 1/5
// (p ≈ 0.05) or wider. Anything closer is within what the same prompts do
// from one run to the next.
export const CHANGE_P = 0.1;

export interface RateComparison {
  id: string;
  label: string;
  before: CheckRate | undefined;
  after: CheckRate | undefined;
  p: number | null;
  changed: boolean;
  // The check passed in some repeats and failed in others on one side.
  noisy: boolean;
}

// Passed in some repeats and failed in others.
function flaky(rate: CheckRate | undefined): boolean {
  return !!rate && rate.passed > 0 && rate.passed < rate.of;
}

export function compareRates(before: CheckRate[], after: CheckRate[]): RateComparison[] {
  const ids = [...new Set([...before.map((rate) => rate.id), ...after.map((rate) => rate.id)])];
  return ids.map((id) => {
    const b = before.find((rate) => rate.id === id);
    const a = after.find((rate) => rate.id === id);
    const scored = b && a && b.of > 0 && a.of > 0;
    const p = scored ? fisherExact(b.passed, b.of, a.passed, a.of) : null;
    return {
      id,
      label: (b ?? a)!.label,
      before: b,
      after: a,
      p,
      changed: p !== null && p <= CHANGE_P,
      noisy: flaky(b) || flaky(a),
    };
  });
}

// The closest pair of pass counts that compare can still flag with n1 runs
// before and n2 after, such as 3/3 against 0/3: anything closer can't be
// told apart from noise at these repeat counts. Null when nothing can.
export function smallestFlaggable(n1: number, n2: number): { a: number; b: number } | null {
  let best: { a: number; b: number; gap: number } | null = null;
  for (let a = 0; a <= n1; a++) {
    for (let b = 0; b <= n2; b++) {
      if (fisherExact(a, n1, b, n2) > CHANGE_P) continue;
      const gap = Math.abs(a / n1 - b / n2);
      if (!best || gap < best.gap - 1e-9) best = { a, b, gap };
    }
  }
  return best && { a: best.a, b: best.b };
}

// Mean, lowest and highest number of checks passed per repeat.
export function passedSpread(cards: Scorecard[]): { mean: number; min: number; max: number } {
  const counts = cards.map((card) => card.passed);
  if (!counts.length) return { mean: 0, min: 0, max: 0 };
  return {
    mean: counts.reduce((sum, count) => sum + count, 0) / counts.length,
    min: Math.min(...counts),
    max: Math.max(...counts),
  };
}

// ── Retrying a call ─────────────────────────────────────────────────────────

export interface RetryAdvice {
  reason: string;
  // How long to wait before the next attempt.
  waitSeconds: number;
}

const TRANSIENT_STATUSES = new Set([408, 409, 425, 500, 502, 503, 504, 521, 522, 523, 524]);
const DROPPED_CONNECTION = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]);

function statusOf(error: unknown): number | null {
  for (let current = error, depth = 0; current && depth < 6; depth++) {
    if (APICallError.isInstance(current) && current.statusCode) return current.statusCode;
    current = current instanceof Error ? current.cause : undefined;
  }
  return null;
}

function retryAfterSeconds(error: unknown): number | null {
  for (let current = error, depth = 0; current && depth < 6; depth++) {
    if (APICallError.isInstance(current)) {
      const header = current.responseHeaders?.["retry-after"];
      if (header) {
        const seconds = Number(header);
        if (Number.isFinite(seconds) && seconds >= 0) return seconds;
        const date = Date.parse(header);
        if (Number.isFinite(date)) return Math.max(0, (date - Date.now()) / 1000);
      }
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return null;
}

function dropped(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 6; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && DROPPED_CONNECTION.has(code)) return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

// The empty-response error the harness's text stage throws.
export const EMPTY_RESPONSE = "Summarization provider returned an empty response";

// Whether a failed call is worth sending again, and after how long. A
// response that is empty or not valid JSON for the schema is model noise,
// sent again at once. A busy (429), failing (5xx), slow (the request
// timeout) or unreachable server is waited for, longer on each attempt.
// A truncated answer, a prompt too big for the model's context (even one a
// proxy relays as a 503) or any other 4xx would fail the same way again.
export function retryAdvice(error: unknown, attempt: number): RetryAdvice | null {
  if (contextOverflow(error)) return null;
  const backoff = Math.min(300, 30 * attempt);
  if (NoObjectGeneratedError.isInstance(error)) {
    // A truncated or filtered answer would come back the same way.
    if (error.finishReason === "length" || error.finishReason === "content-filter") return null;
    if (error.finishReason === "error") return { reason: "model error", waitSeconds: backoff };
    return { reason: error.text?.trim() ? "invalid JSON" : "empty response", waitSeconds: 0 };
  }
  if (error instanceof Error && error.message === EMPTY_RESPONSE) {
    return { reason: "empty response", waitSeconds: 0 };
  }
  if (isSlowResponse(error)) return { reason: "request timeout", waitSeconds: 10 };
  const status = statusOf(error);
  if (status === 429) {
    const after = retryAfterSeconds(error);
    return { reason: "429 busy", waitSeconds: Math.min(600, after ?? backoff) };
  }
  if (status !== null) {
    return TRANSIENT_STATUSES.has(status)
      ? { reason: `HTTP ${status}`, waitSeconds: backoff }
      : null;
  }
  if (isConnectionFailure(error) || dropped(error)) {
    return { reason: "connection failed", waitSeconds: backoff };
  }
  return null;
}
