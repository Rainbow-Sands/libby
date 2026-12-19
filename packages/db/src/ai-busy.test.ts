import { describe, expect, it } from "vitest";
import { AI_BUSY_STALE_MS, isAiBusyHolding, type AiBusy } from "./ai-busy.ts";

const now = new Date("2026-12-19T12:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);

const held: AiBusy = {
  providerId: "p1",
  job: "recaps",
  baseUrl: "http://gpu.local/v1",
  error: "429 Too Many Requests",
  strikes: 2,
  holds: 1,
  lastRejectedAt: ago(60_000),
  heldSince: ago(60_000),
  busyUntil: ago(45_000),
  releaseAt: null,
  queuedUntil: null,
};

describe("isAiBusyHolding", () => {
  it("holds once the provider is busy", () => {
    expect(isAiBusyHolding(held, now)).toBe(true);
  });

  it("holds nothing for a single strike", () => {
    expect(isAiBusyHolding({ ...held, heldSince: null, busyUntil: null }, now)).toBe(false);
  });

  it("goes stale ten minutes after its last 429, hold and turn", () => {
    const old = ago(AI_BUSY_STALE_MS + 1000);
    const stale = { ...held, lastRejectedAt: old, heldSince: old, busyUntil: old };
    expect(isAiBusyHolding(stale, now)).toBe(false);
    // A turn given out later keeps it current.
    expect(isAiBusyHolding({ ...stale, queuedUntil: ago(1000) }, now)).toBe(true);
  });
});
