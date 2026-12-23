import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSaveLimit } from "./save-limit.ts";

const limits = { idleMs: 90, maxMs: 300 };

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("createSaveLimit", () => {
  it("runs out when no clip is saved for the idle limit", () => {
    const { signal } = createSaveLimit(limits);
    vi.advanceTimersByTime(89);
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(signal.aborted).toBe(true);
  });

  it("starts the idle limit again with each saved clip, up to the overall one", () => {
    const { signal, saved } = createSaveLimit(limits);
    for (let at = 60; at < 300; at += 60) {
      vi.advanceTimersByTime(60);
      saved();
    }
    vi.advanceTimersByTime(59);
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(signal.aborted).toBe(true);
  });

  it("never runs out once stopped, even if a clip is saved later", () => {
    const { signal, saved, stop } = createSaveLimit(limits);
    stop();
    saved();
    vi.advanceTimersByTime(1000);
    expect(signal.aborted).toBe(false);
  });
});
