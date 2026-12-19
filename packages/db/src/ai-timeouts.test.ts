import { afterEach, expect, test } from "vitest";
import {
  DEFAULT_AI_CHAT_TIMEOUT_SECONDS,
  DEFAULT_AI_REQUEST_TIMEOUT_SECONDS,
  AI_JOB_EXPIRY_SECONDS,
  DEFAULT_AI_DIARIZATION_TIMEOUT_SECONDS,
  MAX_AI_DIARIZATION_TIMEOUT_SECONDS,
  MAX_AI_REQUEST_TIMEOUT_SECONDS,
  aiRequestTimeoutSeconds,
} from "./ai-timeouts.ts";

const NAMES = [
  "AI_REQUEST_TIMEOUT_SECONDS",
  "AI_CHAT_TIMEOUT_SECONDS",
  "AI_DIARIZATION_TIMEOUT_SECONDS",
] as const;
const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));

afterEach(() => {
  for (const name of NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

test("background work waits half an hour and Ask Libby five minutes by default", () => {
  delete process.env.AI_REQUEST_TIMEOUT_SECONDS;
  delete process.env.AI_CHAT_TIMEOUT_SECONDS;
  expect(aiRequestTimeoutSeconds()).toBe(DEFAULT_AI_REQUEST_TIMEOUT_SECONDS);
  expect(DEFAULT_AI_REQUEST_TIMEOUT_SECONDS).toBe(1800);
  expect(aiRequestTimeoutSeconds("chat")).toBe(DEFAULT_AI_CHAT_TIMEOUT_SECONDS);
  expect(DEFAULT_AI_CHAT_TIMEOUT_SECONDS).toBe(300);
});

test("each timeout can be set on its own, blank meaning the default", () => {
  process.env.AI_REQUEST_TIMEOUT_SECONDS = "3600";
  process.env.AI_CHAT_TIMEOUT_SECONDS = " ";
  expect(aiRequestTimeoutSeconds("background")).toBe(3600);
  expect(aiRequestTimeoutSeconds("chat")).toBe(300);
});

test.each(["0", "-5", "soon"])("refuses a timeout of %s", (value) => {
  process.env.AI_REQUEST_TIMEOUT_SECONDS = value;
  expect(() => aiRequestTimeoutSeconds()).toThrow("AI_REQUEST_TIMEOUT_SECONDS");
});

test("jobs that call a model never expire under a request still in progress", () => {
  // pg-boss allows at most a day.
  expect(AI_JOB_EXPIRY_SECONDS).toBe(24 * 60 * 60);
  // A run step's three calls, each waiting the whole timeout for headers and
  // again for a gap in its answer.
  expect(MAX_AI_REQUEST_TIMEOUT_SECONDS * 3 * 2).toBeLessThan(AI_JOB_EXPIRY_SECONDS);
  expect(MAX_AI_DIARIZATION_TIMEOUT_SECONDS * 2).toBeLessThan(AI_JOB_EXPIRY_SECONDS);
  process.env.AI_REQUEST_TIMEOUT_SECONDS = String(MAX_AI_REQUEST_TIMEOUT_SECONDS);
  expect(aiRequestTimeoutSeconds()).toBe(MAX_AI_REQUEST_TIMEOUT_SECONDS);
  process.env.AI_REQUEST_TIMEOUT_SECONDS = String(MAX_AI_REQUEST_TIMEOUT_SECONDS + 1);
  expect(() => aiRequestTimeoutSeconds()).toThrow("at most");
  process.env.AI_DIARIZATION_TIMEOUT_SECONDS = String(MAX_AI_DIARIZATION_TIMEOUT_SECONDS + 1);
  expect(() => aiRequestTimeoutSeconds("diarization")).toThrow("at most");
});

test("speaker detection waits four hours by default", () => {
  delete process.env.AI_DIARIZATION_TIMEOUT_SECONDS;
  expect(aiRequestTimeoutSeconds("diarization")).toBe(DEFAULT_AI_DIARIZATION_TIMEOUT_SECONDS);
  expect(DEFAULT_AI_DIARIZATION_TIMEOUT_SECONDS).toBe(4 * 60 * 60);
});
