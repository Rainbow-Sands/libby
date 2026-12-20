import { describe, expect, test } from "vitest";
import { RECAP_SYSTEM, SESSION_LEDGER_SYSTEM, WORLD_UPDATE_SYSTEM } from "./prompts.ts";

describe("claims and GM asides", () => {
  test.each([
    ["ledger", SESSION_LEDGER_SYSTEM],
    ["recap", RECAP_SYSTEM],
  ])("the %s prompt records NPC words as claims and GM asides as GM notes", (_, prompt) => {
    expect(prompt).toContain(
      'What an NPC says is a claim, not a fact, until the story confirms it: write "the innkeeper claimed…" rather than stating the claim as true.',
    );
    expect(prompt).toContain("A GM aside the characters don't know");
    expect(prompt).toContain('"behind the screen"');
    expect(prompt).toContain(
      "Record it only in gmNotes, as what the GM said, and keep it out of every other field.",
    );
    expect(prompt).not.toContain("leave it out of every field");
    expect(prompt).toMatch(/^- gmNotes: /m);
  });

  test("the world update keeps claims as claims and GM-only knowledge out of facts", () => {
    expect(WORLD_UPDATE_SYSTEM).toContain("What an NPC only claimed stays a claim");
    expect(WORLD_UPDATE_SYSTEM).toContain("Never record what only the GM knows");
  });
});
