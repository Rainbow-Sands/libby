import { describe, expect, it } from "vitest";
import { initialPlayedAt, localDateTime } from "./played-at";

const NOW = new Date("2026-12-19T20:15:00.000Z");

describe("initialPlayedAt", () => {
  it("keeps the date a failed upload sent", () => {
    const sent = "2026-11-28T23:30:00.000Z";
    const value = initialPlayedAt(sent, NOW);
    // The field holds local time, which reads back as the same moment.
    expect(new Date(value).toISOString()).toBe(sent);
    expect(value).not.toBe(localDateTime(NOW));
  });

  it("starts at now without one", () => {
    expect(initialPlayedAt(undefined, NOW)).toBe(localDateTime(NOW));
    expect(initialPlayedAt("", NOW)).toBe(localDateTime(NOW));
    expect(initialPlayedAt("not a date", NOW)).toBe(localDateTime(NOW));
  });
});
