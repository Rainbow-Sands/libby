import { expect, test } from "vitest";
import { isRetryableTranscriptionStatus } from "./transcription-http.ts";

test.each([408, 409, 425, 429])("%i is retried", (status) => {
  expect(isRetryableTranscriptionStatus(status)).toBe(true);
});

test.each([400, 401, 403, 404, 413, 415, 422])("%i is unrecoverable", (status) => {
  expect(isRetryableTranscriptionStatus(status)).toBe(false);
});

test.each([500, 502, 503, 504])("server error %i is retried", (status) => {
  expect(isRetryableTranscriptionStatus(status)).toBe(true);
});
