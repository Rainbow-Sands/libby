import { describe, expect, test } from "vitest";
import type { RecapSections, SessionLedger, Transcript } from "@rainbot/db";
import {
  findQuote,
  lineSpeaker,
  matchQuote,
  quoteSource,
  quoteTable,
  quoteTokens,
  verifyLedgerQuotes,
  verifyRecapQuotes,
  type QuoteSource,
  type QuoteTableMember,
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

// rowan is the GM; kip and ash play characters, mo is a guest.
const table: QuoteTableMember[] = [
  { userId: "u-rowan", username: "rowan", role: "dm", characterName: null },
  { userId: "u-kip", username: "kip", role: "player", characterName: "Thessaly Rook" },
  { userId: "u-ash", username: "ash", role: "player", characterName: "Doran" },
];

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
  table,
);

const lines = (rows: [number, string, string, string][]) =>
  quoteSource(transcript(rows), table).lines;

test("quoteSource counts seconds from the first line, as the inference markers do", () => {
  expect(source.lines.map((line) => line.seconds)).toEqual([0, 7, 70, 78, 81, 125, 395, 1495]);
  expect(source.durationSeconds).toBe(1495);
  expect(source.lines[1]).toMatchObject({ userId: "u-kip", username: "kip" });
});

test("quoteTokens writes out contractions, slang and number words", () => {
  expect(quoteTokens("We’re gonna need twenty, uh, bigger boats. Don't!")).toEqual(
    quoteTokens("We are going to need 20 bigger boats. Do not!"),
  );
  expect(quoteTokens("I can't, I won't")).toEqual(["i", "can", "not", "i", "will", "not"]);
});

describe("findQuote (the eval's lenient match)", () => {
  test("finds a paraphrase and says how far it strays", () => {
    const match = findQuote("I did not come all this way to get soaked by a puddle", source.lines);
    expect(match?.line.seconds).toBe(78);
    expect(match?.lines).toHaveLength(2);
    expect(match?.verbatim).toBe(false);
    expect(findQuote("She went to the coast to see her sister", source.lines)).toBeNull();
  });
});

describe("matchQuote", () => {
  test("replaces the quote with the line's own words, filler aside", () => {
    expect(matchQuote("i cast fire-bolt at the wight", source.lines)).toMatchObject({
      text: "I cast Fire Bolt at the wight!",
      line: { seconds: 7 },
    });
    expect(matchQuote("Gone north to Saltreach, I swear it", source.lines)?.text).toBe(
      "Gone north to Saltreach, I swear it",
    );
    expect(
      matchQuote("I did not come all this way to be out-damped by a puddle", source.lines),
    ).toMatchObject({
      text: "I did not come all this way to be out-damped by a puddle.",
      line: { seconds: 78 },
    });
  });

  test("keeps a one-word slip, in the line's words", () => {
    const burn = lines([[0, "u-ash", "ash", "Fine. I will burn the village, then."]]);
    expect(matchQuote("I will burn the city", burn)?.text).toBe("I will burn the village");
  });

  test("never accepts a match that gains or loses a negation", () => {
    const vow = lines([[0, "u-ash", "ash", "I will betray the crown."]]);
    expect(matchQuote("I will not betray the crown", vow)).toBeNull();
    expect(matchQuote("I will never betray the crown", vow)).toBeNull();
    expect(matchQuote("I won't betray the crown", vow)).toBeNull();
    const refusal = lines([[0, "u-ash", "ash", "I won't betray the crown."]]);
    expect(matchQuote("I will betray the crown", refusal)).toBeNull();
    expect(matchQuote("I will not betray the crown", refusal)?.text).toBe(
      "I won't betray the crown.",
    );
  });

  test("rejects a paraphrase", () => {
    expect(
      matchQuote("I did not come all this way to get soaked by a puddle", source.lines),
    ).toBeNull();
  });

  test("a loose run of GM narration doesn't push out the real line", () => {
    const scene = lines([
      [
        0,
        "u-rowan",
        "rowan",
        "The door at the end of the hall opens slowly, and you all see the light.",
      ],
      [
        10,
        "u-rowan",
        "rowan",
        "As you step inside you see piles of gold and the bones of a dragon.",
      ],
      [20, "u-rowan", "rowan", "Roll perception."],
      [30, "u-ash", "ash", "The door opens and we see the dragon!"],
    ]);
    expect(matchQuote("The door opens and you see the dragon", scene)).toMatchObject({
      text: "The door opens and we see the dragon!",
      line: { userId: "u-ash", seconds: 30 },
    });
  });

  test("credits the quoted line, not a run of lines that contains it", () => {
    const gm = lines([
      [0, "u-rowan", "rowan", "Footsteps on the stairs."],
      [60, "u-rowan", "rowan", "A candle comes down the steps."],
      [120, "u-rowan", "rowan", "You found the cellar, then."],
    ]);
    expect(matchQuote("You found the cellar, then.", gm, 0)?.line.seconds).toBe(120);
  });

  test("among repeats, prefers the line in the cited minute over a shorter one", () => {
    const repeats = lines([
      [10, "u-kip", "kip", "We need to go now."],
      [5400, "u-ash", "ash", "Okay we need to go now guys."],
    ]);
    expect(matchQuote("We need to go now", repeats, 5400)).toMatchObject({
      text: "We need to go now",
      // Seconds count from the first line, at 10.
      line: { userId: "u-ash", seconds: 5390 },
    });
    expect(matchQuote("Run!", source.lines)?.line.seconds).toBe(125);
    expect(matchQuote("Run!", source.lines, 360)?.line.seconds).toBe(395);
  });

  test("counts a cited minute marker as covering the minute after it", () => {
    const yeses = lines([
      [58, "u-kip", "kip", "Yes."],
      [115, "u-ash", "ash", "Yes."],
    ]);
    expect(matchQuote("Yes.", yeses, 60)?.line.userId).toBe("u-ash");
  });

  test("matches casual speech quoted formally", () => {
    const boat = lines([[0, "u-kip", "kip", "We're gonna need a bigger boat."]]);
    expect(matchQuote("We are going to need a bigger boat", boat)?.text).toBe(
      "We're gonna need a bigger boat.",
    );
  });

  test("joins a speaker's sentence across a short interjection", () => {
    const crosstalk = lines([
      [0, "u-kip", "kip", "Wait, I have an idea."],
      [3, "u-ash", "ash", "lol"],
      [5, "u-kip", "kip", "What if we bribe him?"],
    ]);
    expect(matchQuote("I have an idea. What if we bribe him?", crosstalk)).toMatchObject({
      text: "I have an idea. What if we bribe him?",
      line: { userId: "u-kip", seconds: 0 },
    });
  });

  test("drops a quote split between two speakers", () => {
    const exchange = lines([
      [0, "u-rowan", "rowan", "Who goes there?"],
      [2, "u-kip", "kip", "A friend."],
    ]);
    expect(matchQuote("Who goes there? A friend.", exchange)).toBeNull();
  });
});

describe("lineSpeaker", () => {
  const [gm, kip, , , , mo] = source.lines;

  test("credits a player as their character, whatever the model said", () => {
    expect(lineSpeaker(kip, "kip", source)).toBe("Thessaly Rook");
    expect(lineSpeaker(kip, "Doran", source)).toBe("Thessaly Rook");
    expect(lineSpeaker(kip, "The wizard", source)).toBe("Thessaly Rook");
  });

  test("credits a guest, or a player without a character, by username", () => {
    expect(lineSpeaker(mo, "Thessaly", source)).toBe("mo");
    expect(lineSpeaker(mo, "the deckhand", source)).toBe("mo");
  });

  test("credits a former player as the character they played", () => {
    const former = quoteSource(transcript([[0, "u-kat", "oldkat", "For the queen!"]]), [
      ...table,
      { userId: "u-kat", username: "oldkat", role: "former", characterName: "Ilse" },
    ]);
    expect(lineSpeaker(former.lines[0], "Ilse", former)).toBe("Ilse");
  });

  test("keeps the NPC a GM line is credited to, unless it names someone at the table", () => {
    expect(lineSpeaker(gm, "Innkeeper Marla", source)).toBe("Innkeeper Marla");
    expect(lineSpeaker(gm, "Thessaly", source)).toBe("GM");
    expect(lineSpeaker(gm, "mo", source)).toBe("GM");
    expect(lineSpeaker(gm, null, source)).toBe("GM");
  });

  test("keeps an NPC credit for anyone's line when the GM wasn't heard", () => {
    const standIn = quoteSource(
      transcript([
        [0, "u-kip", "kip", "The innkeeper glares. Out, all of you."],
        [9, "u-mo", "mo", "Ha."],
      ]),
      table,
    );
    const [kipLine, moLine] = standIn.lines;
    expect(lineSpeaker(kipLine, "Innkeeper Marla", standIn)).toBe("Innkeeper Marla");
    expect(lineSpeaker(kipLine, "kip", standIn)).toBe("Thessaly Rook");
    expect(lineSpeaker(moLine, null, standIn)).toBe("mo");
  });

  test("quoteTable builds the table from the cast and the GM until getCampaignTable exists", () => {
    expect(
      quoteTable([{ userId: "u-kip", username: "kip", characterName: "Thessaly Rook" }], "u-rowan"),
    ).toEqual([
      { userId: "u-rowan", username: "", role: "dm", characterName: null },
      { userId: "u-kip", username: "kip", role: "player", characterName: "Thessaly Rook" },
    ]);
  });
});

test("verifyLedgerQuotes keeps found quotes in the line's words, with its time and speaker", () => {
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
      { speaker: "kip", text: "I cast Fire Bolt at the wight", context: "", at: "0:00:00" },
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
        quote: "I cast fire bolt at that wight",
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
      quote: "I cast Fire Bolt at the wight!",
      speaker: "Thessaly Rook",
      at: "0:00:07",
    },
    { description: "A speech.", quote: null, speaker: null, at: "0:05:00" },
    { description: "A late one.", quote: null, speaker: "Doran", at: null },
  ]);
  expect(checked.openThreads[0].at).toBeNull();
  expect(checked.rulings[0].at).toBe("0:02:00");
});
