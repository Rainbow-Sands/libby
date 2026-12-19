import { describe, expect, it } from "vitest";
import { formatDate, formatDateTime, sameDay } from "./dates.ts";

describe("formatDateTime", () => {
  it("writes the day and the time", () => {
    expect(formatDateTime(new Date("2026-12-19T21:42:00Z"), "UTC")).toBe("Dec 19, 2026, 9:42 p.m.");
  });

  it("reads an ISO string the same as a Date", () => {
    expect(formatDateTime("2026-03-04T08:05:00Z", "UTC")).toBe("Mar 4, 2026, 8:05 a.m.");
  });
});

describe("formatDate", () => {
  const late = "2026-12-20T02:12:00Z"; // Dec 19, 10:42 p.m. in St. John's

  it("writes each format the site uses", () => {
    expect(formatDate(late, "dayMonth", "UTC")).toBe("Dec 20");
    expect(formatDate(late, "date", "UTC")).toBe("Dec 20, 2026");
    expect(formatDate(late, "monthYear", "UTC")).toBe("December 2026");
    expect(formatDate(late, "time", "UTC")).toBe("2:12 a.m.");
    expect(formatDate(late, "dayMonthTime", "UTC")).toBe("Dec 20, 2:12 a.m.");
    expect(formatDate(late, "dateTime", "UTC")).toBe("Dec 20, 2026, 2:12 a.m.");
    expect(formatDate(late, "longDateTime", "UTC")).toBe("December 20, 2026 at 2:12 a.m.");
  });

  it("writes the reader's wall clock and calendar day, not the server's", () => {
    expect(formatDate(late, "dateTime", "America/St_Johns")).toBe("Dec 19, 2026, 10:42 p.m.");
    expect(formatDate(late, "dayMonth", "America/St_Johns")).toBe("Dec 19");
    expect(formatDate(late, "full", "America/St_Johns")).toMatch(/Newfoundland/);
  });
});

describe("sameDay", () => {
  it("compares calendar days in the given zone", () => {
    const evening = "2026-12-19T23:00:00Z";
    const night = "2026-12-20T02:00:00Z";
    expect(sameDay(evening, night, "UTC")).toBe(false);
    expect(sameDay(evening, night, "America/St_Johns")).toBe(true);
  });
});
