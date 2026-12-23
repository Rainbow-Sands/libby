import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ClipRestarts,
  HEALTHY_CLIP_MS,
  RESTART_DELAYS_MS,
  STREAM_CLIP_INTERVAL_MS,
} from "./clip-restarts.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("ClipRestarts", () => {
  it("lets the first failure restart at once, then waits longer, up to a limit", () => {
    const resume = vi.fn();
    const restarts = new ClipRestarts(resume);
    expect(restarts.mustWait("alice")).toBe(false);

    for (const delay of [...RESTART_DELAYS_MS, RESTART_DELAYS_MS.at(-1)!]) {
      resume.mockClear();
      restarts.failed("alice", "encoder failed", 100);
      expect(restarts.mustWait("alice")).toBe(delay > 0);
      if (delay === 0) continue;
      vi.advanceTimersByTime(delay - 1);
      expect(resume).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(resume).toHaveBeenCalledExactlyOnceWith("alice");
      expect(restarts.mustWait("alice")).toBe(false);
    }
  });

  it("starts over after a clip that worked, or one that recorded a while first", () => {
    const restarts = new ClipRestarts(vi.fn());
    restarts.failed("alice", "encoder failed", 100);
    restarts.succeeded("alice");
    restarts.failed("alice", "encoder failed", 100);
    expect(restarts.mustWait("alice")).toBe(false);

    restarts.failed("alice", "encoder failed", HEALTHY_CLIP_MS);
    expect(restarts.mustWait("alice")).toBe(false);
  });

  it("never waits long after a stream failure, however many there were", () => {
    const resume = vi.fn();
    const restarts = new ClipRestarts(resume);
    restarts.failed("alice", "stream failed", 100);
    expect(restarts.mustWait("alice")).toBe(false);
    for (let i = 0; i < 10; i++) restarts.failed("alice", "stream failed", 100);
    expect(restarts.mustWait("alice")).toBe(true);
    vi.advanceTimersByTime(STREAM_CLIP_INTERVAL_MS);
    expect(resume).toHaveBeenCalledOnce();

    restarts.failed("alice", "stream failed", 100);
    expect(restarts.mustWait("alice")).toBe(false);
    // Nor do they count against the encoder.
    restarts.failed("alice", "encoder failed", 100);
    expect(restarts.mustWait("alice")).toBe(false);
  });

  it("still resumes a waiting speaker when an earlier clip of theirs is encoded", () => {
    const resume = vi.fn();
    const restarts = new ClipRestarts(resume);
    restarts.failed("alice", "encoder failed", 100);
    restarts.failed("alice", "encoder failed", 100);
    expect(restarts.mustWait("alice")).toBe(true);
    restarts.succeeded("alice");
    vi.runAllTimers();
    expect(resume).toHaveBeenCalledOnce();
  });

  it("keeps speakers apart, and resumes nobody once stopped", () => {
    const resume = vi.fn();
    const restarts = new ClipRestarts(resume);
    restarts.failed("alice", "encoder failed", 100);
    restarts.failed("alice", "encoder failed", 100);
    expect(restarts.mustWait("alice")).toBe(true);
    expect(restarts.mustWait("bob")).toBe(false);
    restarts.stop();
    restarts.mustWait("alice");
    vi.runAllTimers();
    expect(resume).not.toHaveBeenCalled();
  });
});
