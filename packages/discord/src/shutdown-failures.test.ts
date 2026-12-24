import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createShutdownFailures, DATABASE_TROUBLE_LIMIT_MS } from "./shutdown-failures.ts";

const failing = (code: string) =>
  new Error("Failed query", { cause: Object.assign(new Error(code), { code }) });

// Fails every five minutes for `ms`, and says whether it gave up.
const failFor = (giveUp: (error: unknown) => boolean, error: Error, ms: number) => {
  for (let passed = 0; passed < ms; passed += 5 * 60_000) {
    if (giveUp(error)) return true;
    vi.advanceTimersByTime(5 * 60_000);
  }
  return false;
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("createShutdownFailures", () => {
  it("gives up on the third failure of the session itself", () => {
    const giveUp = createShutdownFailures();
    expect(giveUp(failing("23503"))).toBe(false);
    expect(giveUp(failing("23503"))).toBe(false);
    expect(failFor(giveUp, failing("23503"), 11 * 60_000)).toBe(true);
  });

  it("holds a missing table against it only after six hours of that", () => {
    const giveUp = createShutdownFailures();
    // Not from when the recording began.
    vi.advanceTimersByTime(DATABASE_TROUBLE_LIMIT_MS);
    expect(failFor(giveUp, failing("42P01"), DATABASE_TROUBLE_LIMIT_MS)).toBe(false);
    expect(failFor(giveUp, failing("42P01"), 30 * 60_000)).toBe(true);
  });

  it("counts neither the time in which the database was away, nor that in which it was fine", () => {
    const giveUp = createShutdownFailures();
    giveUp(failing("40P01"));
    vi.advanceTimersByTime(60_000);
    expect(failFor(giveUp, failing("ECONNREFUSED"), 7 * 60 * 60_000)).toBe(false);
    expect(failFor(giveUp, failing("42P01"), 5 * 60 * 60_000)).toBe(false);
    // The session's own: the database did its work.
    giveUp(failing("23503"));
    vi.advanceTimersByTime(7 * 60 * 60_000);
    expect(failFor(giveUp, failing("42P01"), 30 * 60_000)).toBe(false);
  });

  it("adds up trouble that comes and goes, so that it ends as well", () => {
    const giveUp = createShutdownFailures();
    let passed = 0;
    // Half an hour of each in turn.
    while (passed < 24 && !failFor(giveUp, failing("42P01"), 30 * 60_000)) {
      expect(failFor(giveUp, failing("ECONNREFUSED"), 30 * 60_000)).toBe(false);
      passed++;
    }
    // Six hours of trouble, and as long away.
    expect(passed).toBe(12);
  });

  it("doesn't go by the computer's clock, which may be set at any time", () => {
    const giveUp = createShutdownFailures();
    expect(failFor(giveUp, failing("42P01"), 60 * 60_000)).toBe(false);
    vi.setSystemTime(Date.now() + 30 * 24 * 60 * 60_000);
    expect(failFor(giveUp, failing("42P01"), 4 * 60 * 60_000)).toBe(false);
    vi.setSystemTime(Date.now() - 60 * 24 * 60 * 60_000);
    // Back a long way, it doesn't get more time either.
    expect(failFor(giveUp, failing("42P01"), 90 * 60_000)).toBe(true);
  });

  it("never holds it against the session that the database is away", () => {
    const giveUp = createShutdownFailures();
    expect(failFor(giveUp, failing("ECONNREFUSED"), 24 * 60 * 60_000)).toBe(false);
  });
});
