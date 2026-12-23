import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createStreamErrorLog, LOG_INTERVAL_MS } from "./stream-error-log.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("logs the first error of each speaker, then one every few seconds with a count", () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const log = createStreamErrorLog();
  const error = new Error("bad packet");
  for (let ms = 0; ms <= LOG_INTERVAL_MS; ms += 20) {
    log("alice", error);
    if (ms === 100) log("bob", error);
    vi.advanceTimersByTime(20);
  }
  expect(logged.mock.calls).toEqual([
    ["audio stream error (alice):", error],
    ["audio stream error (bob):", error],
    ["audio stream error (alice), and 249 more since the last one:", error],
  ]);
});
