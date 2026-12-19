import { describe, expect, test } from "vitest";
import { normalizeTitle, TITLE_MAX_WORDS } from "./text.ts";

describe("normalizeTitle", () => {
  test("keeps a short plain title", () => {
    expect(normalizeTitle("  The Cellar Beneath the Lantern \n")).toBe(
      "The Cellar Beneath the Lantern",
    );
  });

  test("strips quotes, bold and a Title: label", () => {
    expect(normalizeTitle('"The Cellar"')).toBe("The Cellar");
    expect(normalizeTitle("**The Cellar**")).toBe("The Cellar");
    expect(normalizeTitle('Title: "The Cellar"')).toBe("The Cellar");
  });

  test("keeps only the first line", () => {
    expect(normalizeTitle("The Cellar\nThis title captures the fight.")).toBe("The Cellar");
  });

  test(`cuts a long title to ${TITLE_MAX_WORDS} words`, () => {
    const title = normalizeTitle(
      "Silt Wights Rise From the Flooded Cellar Beneath Hollowmere's Oldest Inn Tonight",
    );
    expect(title).toBe("Silt Wights Rise From the Flooded Cellar Beneath Hollowmere's");
    expect(title.split(" ")).toHaveLength(TITLE_MAX_WORDS);
  });

  test("does not end a cut title on a dangling word or punctuation", () => {
    expect(
      normalizeTitle("Venn Smiles, the Journal Speaks, and the Party Goes Down Into the Dark"),
    ).toBe("Venn Smiles, the Journal Speaks, and the Party Goes");
    expect(normalizeTitle("Three Taps on the Hull, and the Broker Lies About the Survivors")).toBe(
      "Three Taps on the Hull, and the Broker Lies",
    );
    expect(normalizeTitle("One Two Three Four Five Six Seven Eight — of the Night")).toBe(
      "One Two Three Four Five Six Seven Eight",
    );
  });
});
