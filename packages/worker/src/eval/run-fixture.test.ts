import path from "node:path";
import { APICallError } from "ai";
import { beforeEach, expect, test, vi } from "vitest";
import type { ResolvedAiModel } from "@rainbot/db";
import { FIXTURES_DIR, loadFixture } from "./fixtures.ts";

const completeText = vi.fn();
const completeObject = vi.fn();
vi.mock("../summarization-inference.ts", () => ({
  completeText: (...args: unknown[]) => completeText(...args),
  completeObject: (...args: unknown[]) => completeObject(...args),
}));

const { readFixtureRun, repeatDirs, runFixture } = await import("./harness.ts");

const BASELINE = path.join(FIXTURES_DIR, "..", "runs", "baseline");
const fixture = loadFixture("hollowmere");
const pinned = readFixtureRun(repeatDirs(BASELINE, "hollowmere")[0]!);
const target = {} as ResolvedAiModel;

const answer = (content: string) => ({
  content,
  provider: "eval",
  model: "m",
  finishReason: "stop",
  inputTokens: 10,
  outputTokens: 5,
});
const busy = () =>
  new APICallError({
    message: "Too Many Requests",
    url: "http://localhost/v1/chat/completions",
    requestBodyValues: {},
    statusCode: 429,
  });

beforeEach(() => {
  completeText.mockReset();
  completeObject.mockReset();
});

test("a title-only run calls the title stage and copies the rest", async () => {
  completeText.mockResolvedValueOnce(answer("The Lantern Keeper Lies"));
  const run = await runFixture(fixture, target, { stages: ["title"], pinned });
  expect(run.errors).toEqual([]);
  expect(completeObject).not.toHaveBeenCalled();
  expect(completeText).toHaveBeenCalledTimes(1);
  // The title prompt is built from the pinned recap.
  expect(completeText.mock.calls[0]![1]).toContain(pinned.recapMarkdown!.slice(0, 40));
  expect(run.title).toBe("The Lantern Keeper Lies");
  expect(run.ledger).toEqual(pinned.ledger);
  expect(run.worldUpdate).toEqual(pinned.worldUpdate);
  expect(run.recapLinks).toEqual(pinned.recapLinks);
  expect(run.pinned).toEqual(["ledger", "recap", "world", "links"]);
  expect(run.calls.map((call) => call.stage)).toEqual(["title"]);
});

test("a called stage whose input was not copied fails instead of guessing", async () => {
  const run = await runFixture(fixture, target, {
    stages: ["title"],
    pinned: { ...pinned, recap: null, recapMarkdown: null },
  });
  expect(run.errors).toEqual([expect.stringMatching(/^recap: not called/)]);
  expect(completeText).not.toHaveBeenCalled();
});

test("an empty answer and a 429 are sent again and recorded", async () => {
  completeText
    .mockResolvedValueOnce(answer("   "))
    .mockRejectedValueOnce(busy())
    .mockResolvedValueOnce(answer("Down the Flooded Stairs"));
  const sleep = vi.fn(async () => {});
  const run = await runFixture(fixture, target, { stages: ["title"], pinned, retries: 2, sleep });
  expect(run.errors).toEqual([]);
  expect(run.title).toBe("Down the Flooded Stairs");
  // The 429 came on the second attempt, so it waits 2 × 30 s.
  expect(sleep.mock.calls).toEqual([[0], [60]]);
  expect(run.calls).toHaveLength(1);
  expect(run.calls[0]).toMatchObject({ stage: "title", error: null });
  expect(run.calls[0]!.retries!.map((retry) => retry.reason)).toEqual([
    "empty response",
    "429 busy",
  ]);
});

test("retries are bounded, and the last failure is recorded", async () => {
  completeText.mockRejectedValue(busy());
  const sleep = vi.fn(async () => {});
  const run = await runFixture(fixture, target, { stages: ["title"], pinned, retries: 1, sleep });
  expect(completeText).toHaveBeenCalledTimes(2);
  expect(run.errors).toEqual(["title: Too Many Requests"]);
  expect(run.calls).toHaveLength(1);
  expect(run.calls[0]).toMatchObject({ stage: "title", error: "Too Many Requests" });
  expect(run.calls[0]!.retries).toHaveLength(1);
});

test("without retries a failure is final", async () => {
  completeText.mockResolvedValueOnce(answer(""));
  const run = await runFixture(fixture, target, { stages: ["title"], pinned });
  expect(completeText).toHaveBeenCalledTimes(1);
  expect(run.errors).toEqual([expect.stringMatching(/empty response/)]);
});
