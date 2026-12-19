import { describe, expect, it } from "vitest";
import { campaignChatSystem } from "./campaign-chat.ts";

describe("campaignChatSystem", () => {
  it("never suggests replaceInRecaps for a misspelling", () => {
    const sentences = campaignChatSystem("web").split(/(?<=\.)\s/);
    const misspellings = sentences.filter(
      (sentence) => /replaceInRecaps/.test(sentence) && /misspel/i.test(sentence),
    );
    expect(misspellings.length).toBeGreaterThan(0);
    for (const sentence of misspellings)
      expect(sentence).toMatch(/never replaceInRecaps|Do not add/);
  });
});
