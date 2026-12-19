import { describe, expect, it } from "vitest";
import { PROCESSING_QUEUE_OPTIONS, TRANSCRIPTION_QUEUE_OPTIONS } from "./jobs.ts";

// The shortest time pg-boss can take to use up a queue's retries: retry n
// waits at least retryDelay * 2^n seconds, capped at retryDelayMax.
function shortestRetryWindowSeconds(options: {
  retryLimit: number;
  retryDelay: number;
  retryDelayMax?: number;
}): number {
  let total = 0;
  for (let retry = 0; retry < options.retryLimit; retry++) {
    total += Math.min(options.retryDelayMax ?? Infinity, options.retryDelay * 2 ** retry);
  }
  return total;
}

describe("queue retry windows", () => {
  it("give a language model outage half an hour before a run fails", () => {
    expect(shortestRetryWindowSeconds(PROCESSING_QUEUE_OPTIONS)).toBeGreaterThanOrEqual(30 * 60);
  });

  it("give a transcription outage half an hour before a clip fails", () => {
    expect(shortestRetryWindowSeconds(TRANSCRIPTION_QUEUE_OPTIONS)).toBeGreaterThanOrEqual(30 * 60);
  });

  it("never wait more than five minutes between retries", () => {
    expect(PROCESSING_QUEUE_OPTIONS.retryDelayMax).toBe(300);
    expect(TRANSCRIPTION_QUEUE_OPTIONS.retryDelayMax).toBe(300);
  });
});
