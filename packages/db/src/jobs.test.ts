import { describe, expect, it } from "vitest";
import { PROCESSING_QUEUE_OPTIONS, TRANSCRIPTION_QUEUE_OPTIONS, isLiveJob } from "./jobs.ts";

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

const job = (state: string, heartbeatOn: Date | null, startedOn: Date | null = null) => ({
  state,
  heartbeatOn,
  heartbeatSeconds: 60,
  startedOn,
});

describe("isLiveJob", () => {
  const now = new Date("2026-12-18T20:00:00Z");
  const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);

  it("counts jobs waiting to start or retry, however old", () => {
    expect(isLiveJob(job("created", null), now)).toBe(true);
    expect(isLiveJob(job("retry", null), now)).toBe(true);
  });

  it("counts a running job only while its worker keeps beating", () => {
    expect(isLiveJob(job("active", ago(30)), now)).toBe(true);
    expect(isLiveJob(job("active", ago(300)), now)).toBe(false);
    expect(isLiveJob(job("active", null, ago(30)), now)).toBe(true);
    expect(isLiveJob(job("active", null, ago(3600)), now)).toBe(false);
  });

  it("never counts a finished job", () => {
    for (const state of ["completed", "failed", "cancelled"]) {
      expect(isLiveJob(job(state, ago(1)), now)).toBe(false);
    }
  });
});
