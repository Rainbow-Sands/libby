import { describe, expect, it } from "vitest";
import { lastStartedBy } from "./transcript";

describe("lastStartedBy", () => {
  it("counts a turn begun partway through a second as begun by that second", () => {
    // A citation of a line 12.6 s in reads 0:00:12, so #at-12 opens its turn,
    // not the one before it.
    expect(lastStartedBy([0, 5.2, 12.6, 30], 12)).toBe(2);
    expect(lastStartedBy([0, 5.2, 12.6, 30], 29)).toBe(2);
    expect(lastStartedBy([0, 5.2, 12.6, 30], 30)).toBe(3);
  });

  it("is -1 before the first turn", () => {
    expect(lastStartedBy([4.5, 9], 3)).toBe(-1);
    expect(lastStartedBy([], 3)).toBe(-1);
  });
});
