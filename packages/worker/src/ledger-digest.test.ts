import { expect, test } from "vitest";
import type { SessionLedger } from "@rainbot/db";
import { estimateTokens } from "./context-budget.ts";
import { ledgerForPrompt, shorten, spread } from "./ledger-digest.ts";

function bigLedger(events: number): SessionLedger {
  const long = "A sentence about what happened. ".repeat(20);
  return {
    events: Array.from({ length: events }, (_, i) => ({
      at: `0:${String(i % 60).padStart(2, "0")}:00`,
      summary: `Event ${i}. ${long}`,
    })),
    entities: Array.from({ length: 40 }, (_, i) => ({
      name: `Person ${i}`,
      kind: "npc" as const,
      heardAs: [`Persun ${i}`],
      firstSeenThisSession: true,
      note: long,
      at: "0:01:00",
    })),
    loot: [],
    threads: [{ title: "The Road", status: "new", note: long, at: "0:01:00" }],
    quotes: Array.from({ length: 60 }, (_, i) => ({
      speaker: "Doran",
      text: `Line ${i}`,
      context: long,
      at: "0:02:00",
    })),
    rulings: [],
    uncertainties: Array.from({ length: 30 }, () => long),
    leftOff: "At the gate.",
  };
}

test("shorten cuts at a sentence or a word", () => {
  expect(shorten("Short.", 50)).toBe("Short.");
  expect(shorten("First sentence here. Second sentence that runs on.", 30)).toBe(
    "First sentence here.",
  );
  expect(shorten("one two three four five six", 12)).toBe("one two…");
});

test("spread keeps the first and last and spaces the rest", () => {
  expect(spread([1, 2, 3, 4, 5, 6, 7, 8, 9], 3)).toEqual([1, 5, 9]);
  expect(spread([1, 2], 5)).toEqual([1, 2]);
});

test("a ledger that fits is sent indented, as before", () => {
  const ledger = bigLedger(3);
  expect(ledgerForPrompt(ledger, 1_000_000)).toBe(JSON.stringify(ledger, null, 2));
});

test("a ledger too big loses detail in order until it fits", () => {
  const ledger = bigLedger(300);
  const budget = 12_000;
  const text = ledgerForPrompt(ledger, budget);
  expect(estimateTokens(text)).toBeLessThanOrEqual(budget);
  const digest = JSON.parse(text) as SessionLedger;
  expect(digest.uncertainties).toEqual([]);
  expect(digest.quotes.length).toBeLessThanOrEqual(12);
  expect(digest.entities).toHaveLength(40);
  expect(digest.entities[0].heardAs).toEqual([]);
  // Events are thinned evenly, the first and last kept.
  expect(digest.events.length).toBeLessThan(300);
  expect(digest.events[0].summary.startsWith("Event 0.")).toBe(true);
  expect(digest.events.at(-1)!.summary.startsWith("Event 299.")).toBe(true);
  expect(digest.leftOff).toBe("At the gate.");
});

test("the world update keeps other spellings, and a batch's own notes whole", () => {
  const ledger = bigLedger(300);
  const digest = JSON.parse(
    ledgerForPrompt(ledger, 12_000, { spellings: true, focus: new Set(["Person 3"]) }),
  ) as SessionLedger;
  expect(digest.entities[0].heardAs).toEqual(["Persun 0"]);
  expect(digest.entities[3].note.length).toBeGreaterThan(digest.entities[0].note.length * 3);
});
