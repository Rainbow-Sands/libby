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

  it("never holds it against the session that the database is away", () => {
    const giveUp = createShutdownFailures();
    expect(failFor(giveUp, failing("ECONNREFUSED"), 24 * 60 * 60_000)).toBe(false);
  });
});
