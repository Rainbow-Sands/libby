import { afterEach, describe, expect, it, vi } from "vitest";

// RECORDING_STALL_MINUTES is read when a query is built, never when the
// package is imported: the bot and the worker import @rainbot/db too, and a
// bad value must not stop them starting.
describe("RECORDING_STALL_MINUTES", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("defaults to 30 minutes and takes whole or fractional minutes from 15", async () => {
    const { recordingStallMs } = await import("./stuck-run-check.ts");
    expect(recordingStallMs()).toBe(30 * 60_000);
    vi.stubEnv("RECORDING_STALL_MINUTES", "45");
    expect(recordingStallMs()).toBe(45 * 60_000);
    vi.stubEnv("RECORDING_STALL_MINUTES", "15");
    expect(recordingStallMs()).toBe(15 * 60_000);
  });

  it("refuses a value too short to outlast a restart or recovery's rejoin", async () => {
    const { recordingStallMs } = await import("./stuck-run-check.ts");
    for (const value of ["5", "14.9", "0", "-1", "abc"]) {
      vi.stubEnv("RECORDING_STALL_MINUTES", value);
      expect(() => recordingStallMs()).toThrow(/at least 15/);
    }
  });

  it("is not read when the package is imported", async () => {
    vi.stubEnv("RECORDING_STALL_MINUTES", "abc");
    await expect(import("./index.ts")).resolves.toBeDefined();
  });
});
