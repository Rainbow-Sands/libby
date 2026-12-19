import { describe, expect, it } from "vitest";
import type { RecapSections } from "./session-notes.ts";
import { correctSpellings, type SpellingFix } from "./spelling.ts";
import { carryRecapLinks, rebaseRecapLinks, type RecapLink } from "./world-links.ts";

const recap = (text: string, leftOff = ""): RecapSections => ({
  recap: text,
  leftOff,
  openThreads: [],
  loot: [],
  epicMoments: [],
  newFaces: [],
  rulings: [],
});

const link = (phrase: string, occurrence = 1, field = "recap"): RecapLink => ({
  field,
  phrase,
  occurrence,
  slug: "page",
});

function carry(text: string, fixes: SpellingFix[], links: RecapLink[], after?: string) {
  const correct = (value: string) => correctSpellings(value, fixes).text;
  return carryRecapLinks(recap(text), recap(after ?? correct(text)), links, correct);
}

describe("carryRecapLinks", () => {
  it("respells each phrase and counts its occurrence in the new text", () => {
    // "Marla Venn" was already written once, so the old second mention is now
    // the third.
    const fixes = [{ wrong: "Marla Ven", right: "Marla Venn" }];
    const text = "Marla Ven waved. Marla Venn smiled. Then Marla Ven left.";
    expect(carry(text, fixes, [link("Marla Ven", 2)])).toEqual([link("Marla Venn", 3)]);
  });

  it("keeps a phrase the fix grows into and one it does not touch", () => {
    const fixes = [{ wrong: "Marla", right: "Marla Venn" }];
    const text = "Marla met Captain Rusk; Marla Venn left.";
    expect(carry(text, fixes, [link("Marla"), link("Captain Rusk"), link("Marla", 2)])).toEqual([
      link("Marla Venn"),
      link("Captain Rusk"),
      link("Marla Venn", 2),
    ]);
  });

  it("follows the case of the text it replaces", () => {
    const fixes = [{ wrong: "Holomere", right: "Hollowmere" }];
    expect(carry("the HOLOMERE docks", fixes, [link("HOLOMERE")])).toEqual([link("HOLLOWMERE")]);
  });

  it("respells part of a fixed name and drops a link the text never held", () => {
    const fixes = [{ wrong: "Marla Ven", right: "Marla Venn" }];
    expect(carry("Marla Ven waved.", fixes, [link("Ven"), link("Rusk")])).toEqual([link("Venn")]);
  });

  it("leaves a recap changed in any other way to the linking model", () => {
    const fixes = [{ wrong: "Holomere", right: "Hollowmere" }];
    expect(carry("In Holomere.", fixes, [link("Holomere")], "In Hollowmere, at night.")).toBeNull();
  });
});

describe("rebaseRecapLinks", () => {
  it("keeps links whose field still has the phrase as often as it did", () => {
    const before = recap("Rusk met Rusk's brother at dawn.", "At the docks.");
    const now = recap("At dawn, Rusk met Rusk's brother.", "Still at the docks.");
    expect(
      rebaseRecapLinks(before, now, [
        link("Rusk"),
        link("Rusk", 2),
        link("Rusk", 3),
        link("docks", 1, "leftOff"),
        link("docks", 1, "openThreads.0"),
      ]),
    ).toEqual([link("Rusk"), link("Rusk", 2), link("docks", 1, "leftOff")]);
  });

  it("drops links to a phrase that now appears more or less often", () => {
    const before = recap("Rusk met the Widow.");
    const now = recap("Rusk met Rusk's brother and the Widow.");
    expect(rebaseRecapLinks(before, now, [link("Rusk"), link("Widow")])).toEqual([link("Widow")]);
  });
});
