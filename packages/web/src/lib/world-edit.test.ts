import { describe, expect, it } from "vitest";
import { spellingPageCounts } from "./world-edit.ts";

describe("spellingPageCounts", () => {
  it("names only the places a spelling fix changes on pages", () => {
    expect(spellingPageCounts({ pages: 3, summaries: 2, facts: 7 })).toBe(
      "2 summaries and 7 facts on 3 pages",
    );
    expect(spellingPageCounts({ pages: 1, summaries: 0, facts: 1 })).toBe("1 fact on 1 page");
    expect(spellingPageCounts({ pages: 1, summaries: 0, facts: 0 })).toBe(
      "Other details on 1 page",
    );
  });
});
