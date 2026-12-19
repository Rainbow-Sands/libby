import { describe, expect, test } from "vitest";
import { RECAP_SYSTEM, SESSION_LEDGER_SYSTEM, WORLD_UPDATE_SYSTEM } from "./prompts.ts";

describe("claims and GM asides", () => {
  test.each([
    ["ledger", SESSION_LEDGER_SYSTEM],
    ["recap", RECAP_SYSTEM],
  ])("the %s prompt records NPC words as claims and drops GM asides", (_, prompt) => {
    expect(prompt).toContain("What an NPC says is a claim, not a fact");
    expect(prompt).toContain("A GM aside the characters don't know");
    expect(prompt).toContain('"behind the screen"');
  });

  test("the world update keeps claims as claims and GM-only knowledge out of facts", () => {
    expect(WORLD_UPDATE_SYSTEM).toContain("What an NPC only claimed stays a claim");
    expect(WORLD_UPDATE_SYSTEM).toContain("Never record what only the GM knows");
  });
});
