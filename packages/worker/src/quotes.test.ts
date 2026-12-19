import { describe, expect, test } from "vitest";
import type { RecapSections, SessionLedger, Transcript } from "@rainbot/db";
import {
  findQuote,
  lineSpeaker,
  quoteSource,
  verifyLedgerQuotes,
  verifyRecapQuotes,
  type QuoteSource,
} from "./quotes.ts";

const START = Date.parse("2026-11-01T19:00:00Z");

// One clip per line: [seconds after the start, user id, username, text].
function transcript(lines: [number, string, string, string][]): Transcript {
  return {
    version: 1,
    segments: lines.map(([seconds, userId, username, text], index) => ({
      segmentId: `seg-${index}`,
      timestamp: new Date(START + seconds * 1000).toISOString(),
      userId,
      username,
      text,
      noSpeechProb: 0.02,
      whisper: null,
    })),
  };
}

const cast = [
  { userId: "u-kip", username: "kip", characterName: "Thessaly Rook" },
  { userId: "u-ash", username: "ash", characterName: "Doran" },
];

// rowan is the GM, mo a spectator with no character.
const source: QuoteSource = quoteSource(
  transcript([
    [5, "u-rowan", "rowan", "The rain hammers the inn's shutters."],
    [12, "u-kip", "kip", "Um, I cast Fire Bolt at the wight!"],
    [75, "u-rowan", "rowan", "Gone north to Saltreach, I swear it on my mother."],
    [83, "u-ash", "ash", "I did not come all this way"],
    [86, "u-ash", "ash", "to be out-damped by a puddle."],
    [130, "u-mo", "mo", "Run!"],
    [400, "u-kip", "kip", "Run!"],
    [1500, "u-mo", "mo", "Same time next week?"],
  ]),
  cast,
  "u-rowan",
);

test("quoteSource counts seconds from the first line, as the inference markers do", () => {
  expect(source.lines.map((line) => line.seconds)).toEqual([0, 7, 70, 78, 81, 125, 395, 1495]);
  expect(source.durationSeconds).toBe(1495);
  expect(source.lines[1]).toMatchObject({ userId: "u-kip", username: "kip" });
});

describe("findQuote", () => {
  test("ignores case, punctuation, filler and curly quotes", () => {
    const match = findQuote("i cast fire-bolt at the wight", source.lines);
    expect(match?.line.seconds).toBe(7);
    expect(match?.verbatim).toBe(true);
    expect(
      findQuote("Gone north to Saltreach, I swear it on my mother’s", source.lines)?.strong,
    ).toBe(true);
  });

  test("joins a speaker's consecutive lines", () => {
    const match = findQuote(
      "I did not come all this way to be out-damped by a puddle",
      source.lines,
    );
    expect(match?.line.seconds).toBe(78);
    expect(match?.lines).toHaveLength(2);
  });

  test("tells a close quote from a paraphrase", () => {
    // One word in five may differ...
    expect(findQuote("I cast Fire Bolt at that wight", source.lines)?.strong).toBe(true);
    // ...but a looser rewording is not kept, and a new line is not found.
    expect(
      findQuote("I did not come all this way to get soaked by a puddle", source.lines)?.strong,
    ).toBe(false);
    expect(findQuote("She went to the coast to see her sister", source.lines)).toBeNull();
  });

  test("credits the quoted line, not a run of lines that contains it", () => {
    const gm = quoteSource(
      transcript([
        [0, "u-rowan", "rowan", "Footsteps on the stairs."],
        [60, "u-rowan", "rowan", "A candle comes down the steps."],
        [120, "u-rowan", "rowan", "You found the cellar, then."],
      ]),
      cast,
      "u-rowan",
    );
    expect(findQuote("You found the cellar, then.", gm.lines, 0)?.line.seconds).toBe(120);
  });

  test("prefers the line nearest the cited time among equal matches", () => {
    expect(findQuote("Run!", source.lines)?.line.seconds).toBe(125);
    expect(findQuote("Run!", source.lines, 360)?.line.seconds).toBe(395);
  });
});

describe("lineSpeaker", () => {
  const [gm, kip, , , , mo] = source.lines;

  test("credits a player as their character, whatever the model said", () => {
    expect(lineSpeaker(kip, "kip", source)).toBe("Thessaly Rook");
    expect(lineSpeaker(kip, "Doran", source)).toBe("Thessaly Rook");
  });

  test("credits someone without a character by username", () => {
    expect(lineSpeaker(mo, "Thessaly", source)).toBe("mo");
  });

  test("keeps the NPC a GM line is credited to, unless it names someone at the table", () => {
    expect(lineSpeaker(gm, "Innkeeper Marla", source)).toBe("Innkeeper Marla");
    expect(lineSpeaker(gm, "Thessaly", source)).toBe("GM");
    expect(lineSpeaker(gm, "mo", source)).toBe("GM");
    expect(lineSpeaker(gm, null, source)).toBe("GM");
  });
});

test("verifyLedgerQuotes keeps found quotes with exact times and speakers and clamps times", () => {
  const ledger: SessionLedger = {
    events: [
      { at: "0:01:00", summary: "Venn's story." },
      { at: "1:10:00", summary: "Past the end." },
    ],
    entities: [],
    loot: [],
    threads: [],
    quotes: [
      { speaker: "Venn", text: "Gone north to Saltreach, I swear it", context: "", at: "0:01:00" },
      { speaker: "kip", text: "I cast Fire Bolt at the wight!", context: "", at: "0:00:00" },
      { speaker: "Doran", text: "Puddles are my nemesis", context: "", at: "0:01:00" },
    ],
    rulings: [],
    uncertainties: [],
    leftOff: "",
  };
  const checked = verifyLedgerQuotes(ledger, source);
  expect(checked.quotes).toEqual([
    { speaker: "Venn", text: "Gone north to Saltreach, I swear it", context: "", at: "0:01:10" },
    {
      speaker: "Thessaly Rook",
      text: "I cast Fire Bolt at the wight!",
      context: "",
      at: "0:00:07",
    },
  ]);
  expect(checked.events.map((event) => event.at)).toEqual(["0:01:00", "0:24:55"]);
});

test("verifyRecapQuotes drops quotes it can't find but keeps the moment", () => {
  const sections: RecapSections = {
    recap: "",
    leftOff: "",
    openThreads: [{ title: "Find Venn", status: "new", note: "", at: "2:00:00" }],
    loot: [],
    epicMoments: [
      {
        description: "Fire Bolt.",
        quote: "I cast fire bolt at the wight",
        speaker: "kip",
        at: "0:00:00",
      },
      { description: "A speech.", quote: "Victory is ours!", speaker: "Doran", at: "0:05:00" },
      { description: "A late one.", quote: null, speaker: "Doran", at: "3:00:00" },
    ],
    newFaces: [],
    rulings: [{ ruling: "Flanking.", at: "0:02:00" }],
  };
  const checked = verifyRecapQuotes(sections, source);
  expect(checked.epicMoments).toEqual([
    {
      description: "Fire Bolt.",
      quote: "I cast fire bolt at the wight",
      speaker: "Thessaly Rook",
      at: "0:00:07",
    },
    { description: "A speech.", quote: null, speaker: null, at: "0:05:00" },
    { description: "A late one.", quote: null, speaker: "Doran", at: null },
  ]);
  expect(checked.openThreads[0].at).toBeNull();
  expect(checked.rulings[0].at).toBe("0:02:00");
});
