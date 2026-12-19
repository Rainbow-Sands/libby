import { expect, test } from "vitest";
import {
  MAX_RETRY_AFTER_MS,
  isRetryableTranscriptionStatus,
  retryAfterMs,
  waitFor,
} from "./transcription-http.ts";

test.each([408, 409, 425, 429])("%i is retried", (status) => {
  expect(isRetryableTranscriptionStatus(status)).toBe(true);
});

test.each([400, 401, 403, 404, 413, 415, 422])("%i is unrecoverable", (status) => {
  expect(isRetryableTranscriptionStatus(status)).toBe(false);
});

test.each([500, 502, 503, 504])("server error %i is retried", (status) => {
  expect(isRetryableTranscriptionStatus(status)).toBe(true);
});

test("Retry-After in seconds", () => {
  expect(retryAfterMs("7")).toBe(7000);
  expect(retryAfterMs(" 0 ")).toBe(0);
});

test("Retry-After as an HTTP date", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  expect(retryAfterMs("Thu, 01 Jan 2026 00:00:12 GMT", now)).toBe(12_000);
  expect(retryAfterMs("Wed, 31 Dec 2025 23:59:00 GMT", now)).toBe(0);
});

test("a long Retry-After is capped", () => {
  expect(retryAfterMs("3600")).toBe(MAX_RETRY_AFTER_MS);
});

test("a missing or unreadable Retry-After is ignored", () => {
  expect(retryAfterMs(null)).toBeNull();
  expect(retryAfterMs("")).toBeNull();
  expect(retryAfterMs("soon")).toBeNull();
  expect(retryAfterMs("-5")).toBeNull();
});

test("an abort ends the wait early", async () => {
  const controller = new AbortController();
  const started = Date.now();
  const waiting = waitFor(60_000, controller.signal);
  controller.abort();
  await waiting;
  expect(Date.now() - started).toBeLessThan(1000);
});
