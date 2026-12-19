import { describe, expect, it } from "vitest";
import { formatDateTime } from "./dates.ts";

describe("formatDateTime", () => {
  it("writes the day and the time", () => {
    expect(formatDateTime(new Date("2026-12-19T21:42:00Z"), "UTC")).toBe("Dec 19, 2026, 9:42 p.m.");
  });

  it("reads an ISO string the same as a Date", () => {
    expect(formatDateTime("2026-03-04T08:05:00Z", "UTC")).toBe("Mar 4, 2026, 8:05 a.m.");
  });
});
