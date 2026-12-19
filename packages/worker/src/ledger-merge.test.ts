import { expect, test } from "vitest";
import type { SessionLedger } from "@rainbot/db";
import { estimateTokens } from "./context-budget.ts";
import { matchKey, mergeLedgers, partNotes } from "./ledger-merge.ts";

function ledger(overrides: Partial<SessionLedger>): SessionLedger {
  return {
    events: [],
    entities: [],
    loot: [],
    threads: [],
    quotes: [],
    rulings: [],
    uncertainties: [],
    leftOff: "",
    ...overrides,
  };
}

test("matchKey ignores case, accents, punctuation and a leading article", () => {
  expect(matchKey("The Drowned Lantern")).toBe(matchKey("drowned lantern!"));
  expect(matchKey("Oríel Thane")).toBe("oriel thane");
});

test("a single part's ledger is returned as it is", () => {
  const only = ledger({ leftOff: "At the gate." });
  expect(mergeLedgers([only])).toBe(only);
});

test("entities merge by name or other spelling, keeping the first spelling", () => {
  const merged = mergeLedgers([
    ledger({
      entities: [
        {
          name: "Magister Venn",
          kind: "npc",
          heardAs: ["Magister Fen"],
          firstSeenThisSession: true,
          note: "Lied about the archivist.",
          at: "0:04:00",
        },
        {
          name: "Pell",
          kind: "other",
          heardAs: [],
          firstSeenThisSession: true,
          note: "A clerk.",
          at: "0:08:00",
        },
      ],
    }),
    ledger({
      entities: [
        {
          name: "magister fen",
          kind: "npc",
          heardAs: ["Venn"],
          firstSeenThisSession: false,
          note: "Was found in the cellar.",
          at: "0:41:00",
        },
        {
          name: "Pell",
          kind: "npc",
          heardAs: [],
          firstSeenThisSession: false,
          note: "A clerk.",
          at: "0:30:00",
        },
        {
          name: "The Drowned Lantern",
          kind: "location",
          heardAs: [],
          firstSeenThisSession: false,
          note: "The inn.",
          at: "0:31:00",
        },
      ],
    }),
  ]);
  expect(merged.entities).toEqual([
    {
      name: "Magister Venn",
      kind: "npc",
      heardAs: ["Magister Fen", "Venn"],
      firstSeenThisSession: true,
      note: "Lied about the archivist. Was found in the cellar.",
      at: "0:04:00",
    },
    {
      name: "Pell",
      kind: "npc",
      heardAs: [],
      firstSeenThisSession: true,
      note: "A clerk.",
      at: "0:08:00",
    },
    {
      name: "The Drowned Lantern",
      kind: "location",
      heardAs: [],
      firstSeenThisSession: false,
      note: "The inn.",
      at: "0:31:00",
    },
  ]);
});

test("threads keep their first title; new stays new unless a later part resolves it", () => {
  const merged = mergeLedgers([
    ledger({
      threads: [
        { title: "Find Oriel", status: "new", note: "She is missing.", at: "0:02:00" },
        { title: "The Brass Key", status: "advanced", note: "Found a key.", at: "0:24:00" },
        { title: "The Debt", status: "advanced", note: "Paid half.", at: "0:10:00" },
      ],
    }),
    ledger({
      threads: [
        { title: "find oriel", status: "advanced", note: "Her journal turned up.", at: "0:30:00" },
        {
          title: "The Brass Key",
          status: "resolved",
          note: "It opened the cellar.",
          at: "0:40:00",
        },
        { title: "The Debt", status: "advanced", note: "Paid the rest.", at: "0:50:00" },
      ],
    }),
  ]);
  expect(merged.threads).toEqual([
    {
      title: "Find Oriel",
      status: "new",
      note: "She is missing. Her journal turned up.",
      at: "0:02:00",
    },
    {
      title: "The Brass Key",
      status: "resolved",
      note: "Found a key. It opened the cellar.",
      at: "0:24:00",
    },
    { title: "The Debt", status: "advanced", note: "Paid half. Paid the rest.", at: "0:10:00" },
  ]);
});

test("events and quotes said again in the overlap are dropped; the rest stay in order", () => {
  const merged = mergeLedgers([
    ledger({
      events: [
        { at: "0:10:00", summary: "The party entered the flooded cellar." },
        { at: "0:28:00", summary: "Doran fought the first silt wight in the water." },
      ],
      quotes: [
        { speaker: "Doran Vale", text: "Out-damped by a puddle!", context: "", at: "0:17:00" },
      ],
      rulings: [{ ruling: "Advantage in the dark.", at: "0:12:00" }],
      uncertainties: ["Fen or Venn?"],
    }),
    ledger({
      events: [
        { at: "0:28:00", summary: "Doran fought the first silt wight in the cellar water." },
        { at: "0:31:00", summary: "Thessaly found the journal behind the crates." },
      ],
      quotes: [
        { speaker: "Doran", text: "out-damped by a puddle", context: "", at: "0:17:00" },
        { speaker: "Venn", text: "I did so hope you wouldn't.", context: "", at: "0:41:00" },
      ],
      rulings: [{ ruling: "advantage in the dark", at: "0:29:00" }],
      uncertainties: ["Fen or Venn?"],
      leftOff: "In the cellar with the journal.",
    }),
  ]);
  expect(merged.events.map((event) => event.at)).toEqual(["0:10:00", "0:28:00", "0:31:00"]);
  expect(merged.quotes.map((quote) => quote.speaker)).toEqual(["Doran Vale", "Venn"]);
  expect(merged.rulings).toHaveLength(1);
  expect(merged.uncertainties).toEqual(["Fen or Venn?"]);
  expect(merged.leftOff).toBe("In the cellar with the journal.");
});

test("loot merges by item, keeping the last known holder", () => {
  const merged = mergeLedgers([
    ledger({
      loot: [{ item: "Brass key", holder: null, note: "Dropped by a wight.", at: "0:24:00" }],
    }),
    ledger({
      loot: [
        { item: "brass key", holder: "Thessaly", note: "Pocketed.", at: "0:25:00" },
        { item: "15 silver", holder: null, note: "", at: "0:40:00" },
      ],
    }),
  ]);
  expect(merged.loot).toEqual([
    { item: "Brass key", holder: "Thessaly", note: "Dropped by a wight. Pocketed.", at: "0:24:00" },
    { item: "15 silver", holder: null, note: "", at: "0:40:00" },
  ]);
});

test("part notes list names, threads and where the last part ended, within their budget", () => {
  const found = ledger({
    entities: Array.from({ length: 80 }, (_, i) => ({
      name: `Person ${i}`,
      kind: "npc" as const,
      heardAs: [`Persun ${i}`],
      firstSeenThisSession: true,
      note: "",
      at: "0:01:00",
    })),
    threads: [{ title: "Find Oriel", status: "new", note: "She is missing.", at: "0:02:00" }],
    leftOff: "At the cellar door.",
  });
  const full = partNotes(found, 10_000);
  expect(full).toContain("- Person 3 [npc] (also heard as Persun 3)");
  expect(full).toContain("- Find Oriel (new): She is missing.");
  expect(full).toContain("Where the previous part ended: At the cellar door.");

  const small = partNotes(found, 300);
  expect(estimateTokens(small)).toBeLessThanOrEqual(300);
  expect(small).not.toContain("also heard as");
  // The newest names are kept.
  expect(small).toContain("- Person 79 [npc]");
  expect(small).toContain("- Find Oriel (new)");
});
