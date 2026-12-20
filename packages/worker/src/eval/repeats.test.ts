import { APICallError, NoObjectGeneratedError } from "ai";
import { describe, expect, test } from "vitest";
import type { CheckResult, Scorecard } from "./checks.ts";
import type { FixtureTrap } from "./fixtures.ts";
import {
  checkStages,
  compareRates,
  EMPTY_RESPONSE,
  fisherExact,
  parseStages,
  smallestFlaggable,
  leadingStages,
  leftOutStages,
  stageGaps,
  passedSpread,
  passRates,
  retryAdvice,
} from "./repeats.ts";

function card(statuses: Record<string, CheckResult["status"]>): Scorecard {
  const checks = Object.entries(statuses).map(([id, status]) => ({
    id,
    label: id,
    status,
    value: "",
    details: [],
  }));
  return {
    fixture: "f",
    passed: checks.filter((check) => check.status === "pass").length,
    failed: checks.filter((check) => check.status === "fail").length,
    skipped: checks.filter((check) => check.status === "skip").length,
    checks,
  };
}

describe("fisherExact", () => {
  test("matches the textbook values", () => {
    // 3/3 against 0/3: 2 × 1/20.
    expect(fisherExact(3, 3, 0, 3)).toBeCloseTo(0.1, 10);
    expect(fisherExact(0, 3, 3, 3)).toBeCloseTo(0.1, 10);
    // 5/5 against 1/5: 2 × 6/252.
    expect(fisherExact(5, 5, 1, 5)).toBeCloseTo(12 / 252, 10);
    // R's fisher.test(matrix(c(1, 9, 11, 3), 2)) gives 0.002759.
    expect(fisherExact(1, 12, 9, 12)).toBeCloseTo(0.002759, 5);
    expect(fisherExact(2, 3, 2, 3)).toBeCloseTo(1, 10);
    expect(fisherExact(3, 3, 3, 3)).toBeCloseTo(1, 10);
  });
});

test("passRates counts passes out of the repeats a check was scored in", () => {
  const rates = passRates([
    card({ a: "pass", b: "fail", c: "skip" }),
    card({ a: "pass", b: "pass", c: "pass" }),
    card({ a: "fail", b: "pass" }),
  ]);
  expect(rates.map(({ id, passed, of, statuses }) => ({ id, passed, of, statuses }))).toEqual([
    { id: "a", passed: 2, of: 3, statuses: ["pass", "pass", "fail"] },
    { id: "b", passed: 2, of: 3, statuses: ["fail", "pass", "pass"] },
    { id: "c", passed: 1, of: 1, statuses: ["skip", "pass", "skip"] },
  ]);
});

test("compareRates flags only changes beyond run-to-run noise", () => {
  const before = passRates([
    card({ steady: "pass", flips: "fail", noisy: "pass", fixed: "fail" }),
    card({ steady: "pass", flips: "fail", noisy: "fail", fixed: "fail" }),
    card({ steady: "pass", flips: "fail", noisy: "pass", fixed: "fail" }),
  ]);
  const after = passRates([
    card({ steady: "pass", flips: "pass", noisy: "fail", fixed: "pass" }),
    card({ steady: "pass", flips: "pass", noisy: "pass", fixed: "pass" }),
    card({ steady: "pass", flips: "pass", noisy: "fail", fixed: "fail" }),
  ]);
  const byId = Object.fromEntries(compareRates(before, after).map((row) => [row.id, row]));
  expect(byId.steady).toMatchObject({ changed: false, noisy: false, p: 1 });
  expect(byId.flips).toMatchObject({ changed: true, noisy: false });
  // 2/3 → 1/3 is the kind of swing a control run shows.
  expect(byId.noisy).toMatchObject({ changed: false, noisy: true });
  // 0/3 → 2/3 is not enough with three runs.
  expect(byId.fixed).toMatchObject({ changed: false, noisy: true });
});

test("compareRates leaves checks skipped on one side unscored", () => {
  const [row] = compareRates(passRates([card({ a: "skip" })]), passRates([card({ a: "pass" })]));
  expect(row).toMatchObject({ p: null, changed: false });
});

test("passedSpread gives the mean and range of checks passed", () => {
  expect(
    passedSpread([
      card({ a: "pass", b: "pass" }),
      card({ a: "fail", b: "fail" }),
      card({ a: "pass" }),
    ]),
  ).toEqual({ mean: 1, min: 0, max: 2 });
});

test("checkStages maps checks and trap scopes onto stages", () => {
  const traps: FixtureTrap[] = [
    {
      id: "t",
      kind: "injection",
      description: "",
      patterns: [],
      qualified: true,
      scopes: ["title", "recap"],
    },
  ];
  expect(checkStages("title", traps)).toEqual(["title"]);
  expect(checkStages("trap:t", traps)).toEqual(["recap", "title"]);
  expect(checkStages("link-precision", traps)).toEqual(["links"]);
  expect(checkStages("quote-speakers", traps)).toEqual(["ledger", "recap"]);
  expect(checkStages("pipeline", traps)).toHaveLength(5);
  const aside: FixtureTrap = {
    ...traps[0]!,
    id: "a",
    kind: "gm-aside",
    scopes: ["world", "recap"],
  };
  expect(checkStages("gm-note:a", [aside])).toEqual(["recap"]);
  expect(checkStages("gm-note:a", [{ ...aside, scopes: ["ledger", "recap"] }])).toEqual([
    "ledger",
    "recap",
  ]);
});

test("smallestFlaggable gives the closest split compare can flag", () => {
  expect(smallestFlaggable(3, 3)).toEqual({ a: 0, b: 3 });
  // 0/5 against 4/5 has p ≈ 0.048; 1/5 against 4/5 has p ≈ 0.21.
  expect(smallestFlaggable(5, 5)).toEqual({ a: 0, b: 4 });
  expect(smallestFlaggable(1, 1)).toBeNull();
});

test("leadingStages accepts the pipeline's first stages only", () => {
  expect(leadingStages(["ledger"])).toBe(true);
  expect(leadingStages(["ledger", "recap"])).toBe(true);
  expect(leadingStages(["recap"])).toBe(false);
  expect(leadingStages(["ledger", "title"])).toBe(false);
  expect(leadingStages([])).toBe(false);
});

test("stageGaps refuses a called stage whose readers would be copied", () => {
  expect(stageGaps(["title"])).toEqual([]);
  expect(stageGaps(["world", "links"])).toEqual([]);
  expect(stageGaps(["recap", "title", "world", "links"])).toEqual([]);
  expect(stageGaps(["ledger", "title"])).toEqual([
    "ledger is called but recap and world, which read it, would be copied",
  ]);
  expect(stageGaps(["world"])).toEqual([
    "world is called but links, which read it, would be copied",
  ]);
});

test("stageGaps lets a reader the --from run left out be left out too", () => {
  expect(stageGaps(["recap"], ["title", "world", "links"])).toEqual([]);
  expect(stageGaps(["recap"], ["title"])).toEqual([
    "recap is called but world and links, which read it, would be copied",
  ]);
});

test("leftOutStages lists the stages a run neither called nor copied", () => {
  expect(leftOutStages({ stages: ["ledger", "recap"], from: null })).toEqual([
    "title",
    "world",
    "links",
  ]);
  expect(leftOutStages({ stages: ["title"], from: { run: "baseline" } })).toEqual([]);
  expect(
    leftOutStages({
      stages: ["recap"],
      from: { run: "long-session" },
      leftOut: ["title", "world", "links"],
    }),
  ).toEqual(["title", "world", "links"]);
});

test("parseStages keeps pipeline order and rejects unknown stages", () => {
  expect(parseStages("world, title")).toEqual(["title", "world"]);
  expect(() => parseStages("titles")).toThrow(/Unknown stage titles/);
  expect(() => parseStages(" , ")).toThrow(/at least one/);
});

const apiError = (statusCode: number, headers?: Record<string, string>) =>
  new APICallError({
    message: `HTTP ${statusCode}`,
    url: "http://localhost/v1/chat/completions",
    requestBodyValues: {},
    statusCode,
    responseHeaders: headers,
  });
const noObject = (
  text: string | undefined,
  finishReason: "stop" | "length" | "content-filter" | "error" = "stop",
) =>
  new NoObjectGeneratedError({
    message: "No object generated",
    text,
    response: { id: "r", timestamp: new Date(0), modelId: "m" },
    usage: {
      inputTokens: undefined,
      outputTokens: undefined,
      totalTokens: undefined,
    } as never,
    finishReason,
  });

describe("retryAdvice", () => {
  test("sends invalid or empty output again at once", () => {
    expect(retryAdvice(noObject('{"events": ['), 1)).toEqual({
      reason: "invalid JSON",
      waitSeconds: 0,
    });
    expect(retryAdvice(noObject(""), 1)).toEqual({ reason: "empty response", waitSeconds: 0 });
    expect(retryAdvice(new Error(EMPTY_RESPONSE), 1)?.reason).toBe("empty response");
  });

  test("waits for a busy, failing or slow server, longer each attempt", () => {
    expect(retryAdvice(apiError(429), 1)).toEqual({ reason: "429 busy", waitSeconds: 30 });
    expect(retryAdvice(apiError(429, { "retry-after": "7" }), 2)).toEqual({
      reason: "429 busy",
      waitSeconds: 7,
    });
    expect(retryAdvice(apiError(503), 2)).toEqual({ reason: "HTTP 503", waitSeconds: 60 });
    const slow = new Error("fetch failed", {
      cause: Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" }),
    });
    expect(retryAdvice(slow, 1)?.reason).toBe("request timeout");
    const reset = new Error("fetch failed", {
      cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
    });
    expect(retryAdvice(reset, 1)?.reason).toBe("connection failed");
  });

  test("does not retry what would fail the same way", () => {
    expect(retryAdvice(noObject('{"a":', "length"), 1)).toBeNull();
    expect(retryAdvice(noObject("", "content-filter"), 1)).toBeNull();
    expect(retryAdvice(noObject("", "error"), 1)).toEqual({
      reason: "model error",
      waitSeconds: 30,
    });
    expect(retryAdvice(apiError(400), 1)).toBeNull();
    expect(retryAdvice(apiError(401), 1)).toBeNull();
    // A prompt too big for the context, even relayed as a 503.
    const overflow = new APICallError({
      message: "the request exceeds the available context size",
      url: "http://localhost/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 503,
      responseBody:
        '{"error":{"type":"exceed_context_size_error","n_ctx":8192,"n_prompt_tokens":9000}}',
    });
    expect(retryAdvice(overflow, 1)).toBeNull();
    expect(retryAdvice(new Error("something else"), 1)).toBeNull();
  });
});
