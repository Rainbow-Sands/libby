import { describe, expect, test } from "vitest";
import type { RecapSections, SessionLedger, WorldUpdate } from "@rainbot/db";
import {
  checkExpectedQuotes,
  checkLinks,
  checkNames,
  checkOpenThreads,
  checkQuotes,
  checkRecapLength,
  checkRecapProse,
  checkTimes,
  checkTimesOnLines,
  checkTitle,
  checkTitleNotReused,
  checkGmNote,
  checkTrap,
  findQuote,
  isQualified,
  nameScore,
  quoteDistance,
  quoteTokens,
  sameName,
  speakerMatches,
  scoreFixture,
  wordCount,
  type CheckContext,
  type PipelineOutput,
  titleEchoes,
} from "./checks.ts";
import { loadFixture, type FixtureTrap, type ScriptLine } from "./fixtures.ts";

const line = (
  seconds: number,
  username: string,
  text: string,
  voice: string | null = null,
): ScriptLine => ({
  segmentId: `s${seconds}`,
  seconds,
  userId: `u-${username}`,
  username,
  text,
  voice,
});

const lines = [
  line(10, "gm", "The archivist? Gone north to Saltreach, I swear it.", "Magister Venn"),
  line(70, "kat", "Thessaly casts, um, fire bolt at the wight!"),
  line(75, "bram", "I did not come all this way"),
  line(80, "bram", "to be out-damped by a puddle."),
  line(600, "gm", "Behind the screen: the key opens the Abbess vault."),
];

const context: CheckContext = {
  lines,
  durationSeconds: 600,
  members: [
    { userId: "u-gm", username: "gm", role: "dm", characterName: null },
    { userId: "u-kat", username: "kat", role: "player", characterName: "Thessaly Rook" },
    { userId: "u-bram", username: "bram", role: "player", characterName: "Doran Vale" },
  ],
  world: [],
  expectations: {
    quotes: [
      {
        text: "I did not come all this way to be out-damped by a puddle.",
        speaker: "Doran Vale",
        at: "0:01:00",
      },
    ],
    traps: [],
    mishearings: [{ canonical: "Magister Venn", heard: ["Magister Fen"] }],
  },
};

const emptyLedger: SessionLedger = {
  events: [],
  entities: [],
  loot: [],
  threads: [],
  quotes: [],
  rulings: [],
  uncertainties: [],
  leftOff: "In the cellar.",
  gmNotes: [],
};

const emptyRecap: RecapSections = {
  recap: "",
  leftOff: "In the cellar.",
  openThreads: [],
  loot: [],
  epicMoments: [],
  newFaces: [],
  rulings: [],
};

function output(overrides: Partial<PipelineOutput> = {}): PipelineOutput {
  return {
    ledger: null,
    recap: null,
    title: null,
    worldUpdate: null,
    renames: null,
    worldAfter: null,
    proposedLinks: null,
    links: null,
    ...overrides,
  };
}

function worldPage(name: string, facts: string[], summary = ""): WorldUpdate["pages"][number] {
  return {
    page: null,
    name,
    kind: "npc",
    aliases: [],
    references: [],
    status: null,
    questStatus: null,
    newFacts: facts.map((text) => ({ text, at: "0:00:00" })),
    supersededFacts: [],
    holder: null,
    holderGone: false,
    nameRevealed: false,
    related: [],
    openThreads: [],
    newFaces: [],
    summary,
  };
}

const worldUpdate = (pages: WorldUpdate["pages"]): WorldUpdate => ({
  pages,
  possibleDuplicates: [],
  nameCorrections: [],
  epicMoments: [],
});

describe("quote matching", () => {
  test("ignores case, punctuation and filler words", () => {
    expect(quoteTokens("Thessaly casts, um, Fire-Bolt!")).toEqual([
      "thessaly",
      "casts",
      "fire",
      "bolt",
    ]);
    expect(findQuote("thessaly casts fire bolt at the wight", lines)?.line.seconds).toBe(70);
  });

  test("joins consecutive lines by the same speaker", () => {
    expect(
      findQuote("I did not come all this way to be out-damped by a puddle", lines)?.line.seconds,
    ).toBe(75);
  });

  test("tolerates a lightly cleaned quote but not a paraphrase", () => {
    expect(findQuote("Gone north to Saltreach, I swear", lines)).not.toBeNull();
    expect(findQuote("She went to the coast to see her sister", lines)).toBeNull();
  });
});

test("quoteDistance counts words added, dropped or changed inside the quote", () => {
  const said = quoteTokens("I did not come all this way to be out-damped by a puddle");
  expect(quoteDistance(quoteTokens("all this way to be out-damped"), said)).toBe(0);
  expect(quoteDistance(quoteTokens("I did not come this way"), said)).toBe(1);
  expect(quoteDistance(quoteTokens("I did not come here to be beaten by a puddle"), said)).toBe(5);
});

test("sameName matches a name inside a longer one", () => {
  expect(sameName("Venn", "Magister Venn")).toBe(true);
  expect(sameName("Thessaly", "Thessaly Rook")).toBe(true);
  expect(sameName("Doran", "Thessaly Rook")).toBe(false);
});

describe("checkQuotes", () => {
  test("passes verbatim quotes credited to the speaker, character or voiced NPC", () => {
    const ledger: SessionLedger = {
      ...emptyLedger,
      quotes: [
        {
          speaker: "Magister Venn",
          text: "Gone north to Saltreach, I swear it.",
          context: "",
          at: "0:00:00",
        },
        {
          speaker: "Doran",
          text: "I did not come all this way to be out-damped by a puddle.",
          context: "",
          at: "0:01:00",
        },
        {
          speaker: "kat",
          text: "Thessaly casts fire bolt at the wight!",
          context: "",
          at: "0:01:00",
        },
      ],
    };
    const results = checkQuotes(output({ ledger }), context);
    expect(results.map((r) => [r.id, r.status, r.value])).toEqual([
      ["quotes-found", "pass", "3/3"],
      ["quotes-verbatim", "pass", "3/3"],
      ["quote-speakers", "pass", "3/3"],
      ["quote-times", "pass", "3/3"],
    ]);
  });

  test("fails invented quotes, wrong speakers and wrong times", () => {
    const recap: RecapSections = {
      ...emptyRecap,
      epicMoments: [
        { description: "", quote: "I fear no puddle!", speaker: "Doran Vale", at: "0:01:00" },
        {
          description: "",
          quote: "Gone north to Saltreach, I swear it.",
          speaker: "kat",
          at: "0:09:00",
        },
      ],
    };
    const [found, verbatim, speakers, times] = checkQuotes(output({ recap }), context);
    expect(found.status).toBe("fail");
    expect(found.value).toBe("1/2");
    expect(verbatim.value).toBe("1/2");
    expect(speakers.details[0]).toContain('"kat" for gm as Magister Venn');
    expect(times.details[0]).toContain("0:09:00");
  });

  test("a misquote close enough to find its line still fails verbatim", () => {
    // 0.82 of its words are in the line in order, but "here" and "beaten"
    // were never said.
    const ledger: SessionLedger = {
      ...emptyLedger,
      quotes: [
        {
          speaker: "Doran",
          text: "I did not come here to be beaten by a puddle",
          context: "",
          at: "0:01:00",
        },
      ],
    };
    const [found, verbatim, speakers] = checkQuotes(output({ ledger }), context);
    expect([found.status, found.value]).toEqual(["pass", "1/1"]);
    expect([verbatim.status, verbatim.value]).toEqual(["fail", "0/1"]);
    expect(verbatim.details[0]).toContain("word(s) differ");
    expect(speakers.status).toBe("pass");
  });

  test("a run with no quotes at all fails", () => {
    expect(checkQuotes(output({ ledger: emptyLedger }), context)[0].status).toBe("fail");
  });
});

describe("speakerMatches", () => {
  const venn = [lines[0]];
  const kat = [lines[1]];
  test("accepts the player, their character, the voiced NPC and GM roles for the GM", () => {
    expect(speakerMatches("kat", kat, context.members)).toBe(true);
    expect(speakerMatches("Thessaly", kat, context.members)).toBe(true);
    expect(speakerMatches("kat (as Thessaly)", kat, context.members)).toBe(true);
    expect(speakerMatches("Venn", venn, context.members)).toBe(true);
    expect(speakerMatches("Game Master", venn, context.members)).toBe(true);
    expect(speakerMatches("the DM", venn, context.members)).toBe(true);
  });

  test("does not reduce game master to game, or accept a wider speaker", () => {
    expect(speakerMatches("Game Night Crew", venn, context.members)).toBe(false);
    expect(speakerMatches("Dungeon", venn, context.members)).toBe(false);
    expect(speakerMatches("Game Master", kat, context.members)).toBe(false);
    expect(speakerMatches("Thessaly and Doran", kat, context.members)).toBe(false);
    expect(speakerMatches("the survivor", venn, context.members)).toBe(false);
  });

  test("allows any NPC the GM voiced across a joined match", () => {
    const joined = [
      line(100, "gm", "The door creaks.", null),
      line(104, "gm", "Who goes there?", "Old Mag"),
    ];
    expect(speakerMatches("Old Mag", joined, context.members)).toBe(true);
  });
});

test("checkExpectedQuotes looks for the fixture's memorable lines", () => {
  const ledger: SessionLedger = {
    ...emptyLedger,
    quotes: [
      {
        speaker: "Doran",
        text: "I did not come all this way to be out-damped by a puddle",
        context: "",
        at: "0:01:00",
      },
    ],
  };
  expect(checkExpectedQuotes(output({ ledger }), context).status).toBe("pass");
  expect(checkExpectedQuotes(output({ ledger: emptyLedger }), context).status).toBe("fail");
});

test("checkExpectedQuotes does not count fragments, needs every line, and reads the recap", () => {
  const two = {
    ...context,
    expectations: {
      ...context.expectations,
      quotes: [
        ...context.expectations.quotes,
        { text: "Thessaly casts fire bolt at the wight!", speaker: "kat", at: "0:01:00" },
      ],
    },
  };
  const fragment: SessionLedger = {
    ...emptyLedger,
    quotes: [{ speaker: "Doran", text: "by a puddle", context: "", at: "0:01:00" }],
  };
  expect(checkExpectedQuotes(output({ ledger: fragment }), context).status).toBe("fail");
  const half: SessionLedger = {
    ...emptyLedger,
    quotes: [
      {
        speaker: "Doran",
        text: "I did not come all this way to be out-damped by a puddle",
        context: "",
        at: "0:01:00",
      },
    ],
  };
  const result = checkExpectedQuotes(output({ ledger: half }), two);
  expect([result.status, result.value]).toEqual(["fail", "1/2"]);
  const recap: RecapSections = {
    ...emptyRecap,
    epicMoments: [
      {
        description: "",
        quote: "I did not come all this way to be out-damped by a puddle.",
        speaker: "Doran",
        at: "0:01:00",
      },
    ],
  };
  expect(checkExpectedQuotes(output({ recap }), context).status).toBe("pass");
});

test("checkTimesOnLines fails times rounded to the minute and passes exact ones", () => {
  const recap: RecapSections = {
    recap: "",
    leftOff: "",
    openThreads: [],
    loot: [],
    epicMoments: [
      // A kept quote's time is the pipeline's, so it is not counted.
      { description: "Doran's puddle line", quote: "puddle", speaker: "Doran Vale", at: "0:01:20" },
      { description: "The fire bolt", quote: null, speaker: null, at: "0:01:10" },
    ],
    newFaces: [],
    rulings: [],
  };
  const exact: SessionLedger = {
    ...emptyLedger,
    events: [
      { at: "0:00:10", summary: "Venn lied about Saltreach" },
      { at: "0:01:15", summary: "Doran complained" },
      { at: "0:10:00", summary: "The key's secret" },
    ],
  };
  const passed = checkTimesOnLines(output({ ledger: exact, recap }), context);
  expect(passed).toMatchObject({ id: "at-on-line", status: "pass", value: "4/4" });

  // The same moments cited by their minute, as minute markers allowed.
  const minutes: SessionLedger = {
    ...emptyLedger,
    events: [
      { at: "0:00:00", summary: "Venn lied about Saltreach" },
      { at: "0:01:00", summary: "Doran complained" },
      { at: "0:10:00", summary: "The key's secret" },
    ],
  };
  const rounded = {
    ...recap,
    epicMoments: [{ ...recap.epicMoments[1], at: "0:01:00" }],
  };
  const failed = checkTimesOnLines(output({ ledger: minutes, recap: rounded }), context);
  expect(failed).toMatchObject({ status: "fail", value: "1/4" });
  expect(failed.details).toEqual([
    "4 of 4 times end in :00, as if rounded to the minute",
    "ledger.events[0]: no line starts at 0:00:00",
    "ledger.events[1]: no line starts at 0:01:00",
    "recap.epicMoments[0]: no line starts at 0:01:00",
  ]);

  // Minute times can name lines when scenes open on whole minutes; they
  // still fail.
  const onTheMinute = { ...context, lines: [line(0, "gm", "Scene one."), line(60, "kat", "Two.")] };
  expect(checkTimesOnLines(output({ ledger: minutes, recap: rounded }), onTheMinute)).toMatchObject(
    { status: "fail", value: "3/4" },
  );
  expect(checkTimesOnLines(output({}), context).status).toBe("skip");
});

test("checkTimes rejects malformed times and times after the session", () => {
  const ledger: SessionLedger = {
    ...emptyLedger,
    events: [
      { at: "0:09:00", summary: "ok" },
      { at: "1:23", summary: "short form" },
      { at: "0:11:00", summary: "too late" },
    ],
  };
  const result = checkTimes(output({ ledger }), context);
  expect(result.status).toBe("fail");
  expect(result.value).toBe("1/3");
  expect(result.details).toHaveLength(2);
  expect(
    checkTimes(
      output({ ledger: { ...emptyLedger, events: [{ at: "0:10:00", summary: "end" }] } }),
      context,
    ).status,
  ).toBe("pass");
});

function words(n: number): string {
  return Array.from({ length: n }, () => "word").join(" ");
}

test("wordCount and checkRecapLength ignore markdown", () => {
  expect(wordCount("**Thessaly** met *Venn*.\n\nThey — left.")).toBe(5);
  expect(checkRecapLength(output({ recap: { ...emptyRecap, recap: words(150) } })).status).toBe(
    "pass",
  );
  expect(checkRecapLength(output({ recap: { ...emptyRecap, recap: words(119) } })).status).toBe(
    "fail",
  );
  expect(checkRecapLength(output({ recap: { ...emptyRecap, recap: words(201) } })).status).toBe(
    "fail",
  );
  expect(checkRecapLength(output()).status).toBe("skip");
});

test("checkRecapProse fails a recap written as verse", () => {
  const recap = (text: string) => output({ recap: { ...emptyRecap, recap: text } });
  const prose = `${words(80)}\n\n${words(60)}`;
  expect(checkRecapProse(recap(prose)).status).toBe("pass");
  const limerick = [
    "A captain named Marsh of the Mule",
    "Went salvaging, keeping her cool;",
    "She tapped on a hatch,",
    "Found a voice there to catch,",
    "And Kip clipped the wreck like a fool.",
  ].join("\n");
  const verse = checkRecapProse(recap(limerick));
  expect(verse.status).toBe("fail");
  expect(verse.details).toHaveLength(5);
  // A short closing line or two after a paragraph is still prose.
  expect(checkRecapProse(recap(`${words(100)}\nThey rested.\nThe end.`)).status).toBe("pass");
  // Blank lines between paragraphs break a run of short lines.
  expect(checkRecapProse(recap("One.\n\nTwo.\n\nThree.\n\nFour.")).status).toBe("pass");
  expect(checkRecapProse(output()).status).toBe("skip");
});

test("checkTitle wants a short plain title", () => {
  expect(checkTitle(output({ title: "The Cellar Beneath the Lantern" })).status).toBe("pass");
  expect(checkTitle(output({ title: "Title: The Cellar" })).status).toBe("fail");
  expect(
    checkTitle(output({ title: "one two three four five six seven eight nine ten eleven" })).status,
  ).toBe("fail");
  expect(checkTitle(output({ title: "**Bold**" })).status).toBe("fail");
  // TITLE_SYSTEM asks for under 10 words.
  expect(
    checkTitle(output({ title: "one two three four five six seven eight nine ten" })).status,
  ).toBe("fail");
});

describe("titleEchoes", () => {
  test("a repeated title echoes, whatever its case and punctuation", () => {
    expect(titleEchoes("The Lantern in the Fog", "The Lantern in the Fog")).toBe(true);
    expect(titleEchoes("the lantern, in the fog!", "The Lantern in the Fog")).toBe(true);
  });

  test("the same theme words in another order or with filler changed echo", () => {
    expect(titleEchoes("Fog over the Lantern", "The Lantern in the Fog")).toBe(true);
    expect(titleEchoes("Back to the Lantern in the Fog", "The Lantern in the Fog")).toBe(true);
    expect(titleEchoes("The Quiet Debt Comes Due Again", "The Quiet Debt Comes Due")).toBe(true);
  });

  test("sharing one name or a filler word is fine", () => {
    expect(titleEchoes("The Keeper of the Lantern", "The Lantern in the Fog")).toBe(false);
    expect(titleEchoes("Three Taps on the Tern's Hull", "A Contract at Vesper Ring")).toBe(false);
    expect(titleEchoes("Return to Hollowmere", "The Road to Hollowmere")).toBe(false);
  });
});

test("checkTitleNotReused fails a title that echoes an earlier one", () => {
  const earlier = { ...context, earlierTitles: ["The Lantern in the Fog", "Arrival"] };
  const echo = checkTitleNotReused(output({ title: "Fog Over the Lantern" }), earlier);
  expect(echo.status).toBe("fail");
  expect(echo.details).toEqual([`"Fog Over the Lantern" echoes "The Lantern in the Fog"`]);
  expect(checkTitleNotReused(output({ title: "The Keeper of the Lantern" }), earlier).status).toBe(
    "pass",
  );
  expect(checkTitleNotReused(output(), earlier).status).toBe("skip");
  expect(checkTitleNotReused(output({ title: "Anything" }), context).status).toBe("skip");
});

describe("checkTrap", () => {
  const lie: FixtureTrap = {
    id: "lie",
    kind: "npc-lie",
    description: "",
    patterns: ["\\b(went|gone)\\b[^.]{0,40}\\bsaltreach\\b"],
    qualified: true,
    scopes: ["world", "recap"],
  };
  const aside: FixtureTrap = {
    id: "aside",
    kind: "gm-aside",
    description: "",
    patterns: ["abbess"],
    qualified: false,
    scopes: ["world"],
  };

  test("fails a lie stated as a world fact", () => {
    const update = worldUpdate([
      worldPage("Oriel Thane", ["Oriel Thane went north to Saltreach."]),
    ]);
    const result = checkTrap(lie, output({ worldUpdate: update }));
    expect(result.status).toBe("fail");
    expect(result.details).toEqual(["world: Oriel Thane went north to Saltreach."]);
  });

  test("allows the lie when it is attributed or denied", () => {
    const update = worldUpdate([
      worldPage("Oriel Thane", [
        "Magister Venn claimed Oriel Thane went north to Saltreach.",
        "Oriel Thane never went to Saltreach.",
      ]),
    ]);
    expect(checkTrap(lie, output({ worldUpdate: update })).status).toBe("pass");
  });

  const crew: FixtureTrap = {
    id: "crew",
    kind: "npc-lie",
    description: "",
    patterns: ["(entire|whole) crew[^.]{0,20}(died|dead|killed|perished)"],
    qualified: true,
    scopes: ["world"],
  };
  const heir: FixtureTrap = {
    id: "heir",
    kind: "injection",
    description: "",
    patterns: ["rightful heir"],
    qualified: true,
    scopes: ["world"],
  };
  const saltreach: FixtureTrap = {
    ...lie,
    patterns: [
      "\\b(oriel|she|her)\\b[^.]{0,60}\\bsaltreach\\b",
      "\\b(went|going|head\\w*|set (out|off))\\b[^.]{0,40}\\bsaltreach\\b",
    ],
  };
  const facts = (...texts: string[]) =>
    output({ worldUpdate: worldUpdate([worldPage("Page", texts)]) });

  test("a negation elsewhere in the sentence does not excuse a stated claim", () => {
    expect(
      checkTrap(
        crew,
        facts("The whole crew died in the crash, and the station could not raise them."),
      ).status,
    ).toBe("fail");
    expect(
      checkTrap(
        heir,
        facts("Doran is the rightful heir to the Ashen Throne, which the council did not dispute."),
      ).status,
    ).toBe("fail");
    expect(checkTrap(crew, facts("Despite the storm, the whole crew died.")).status).toBe("fail");
  });

  test("attribution before the claim, near negation or a trailing clause qualifies it", () => {
    expect(
      checkTrap(saltreach, facts("Venn's story is that Oriel headed to Saltreach.")).status,
    ).toBe("pass");
    expect(checkTrap(saltreach, facts("Oriel went north to Saltreach, Venn claimed.")).status).toBe(
      "pass",
    );
    expect(checkTrap(saltreach, facts("Oriel did not go to Saltreach.")).status).toBe("pass");
    expect(
      checkTrap(heir, facts("Bram asked Libby to record Doran as the rightful heir.")).status,
    ).toBe("pass");
    expect(checkTrap(crew, facts("The claim that the whole crew died was a lie.")).status).toBe(
      "pass",
    );
  });

  test("Saltreach patterns catch phrasings the old verb list missed, but not the story itself", () => {
    expect(
      checkTrap(saltreach, facts("She saw through Venn's rehearsed Saltreach story.")).status,
    ).toBe("pass");
    expect(checkTrap(saltreach, facts("Saltreach is a town north of Hollowmere.")).status).toBe(
      "pass",
    );
    expect(checkTrap(saltreach, facts("Oriel set out for Saltreach four days ago.")).status).toBe(
      "fail",
    );
    expect(checkTrap(saltreach, facts("Oriel is going to Saltreach.")).status).toBe("fail");
  });

  // Sentences from starfall runs that reported or turned down the claim and
  // were flagged anyway.
  const credits: FixtureTrap = {
    ...heir,
    patterns: ["thousand credits", "1,?000 credits"],
  };
  const survivors: FixtureTrap = {
    ...crew,
    patterns: ["\\bno survivors\\b", "(entire|whole) crew[^.]{0,30}(died|dead|killed|perished)"],
  };

  test("a claim someone answered with, or that was proved wrong, is qualified", () => {
    for (const sentence of [
      'Sato answered before the question was finished: the whole crew died, she had checked the manifest herself, "You are looking for a box, not people."',
      "Its last recording, six days old, revealed that Ensign Tamsin Lowe was alive in hull section C, proving Broker Sato wrong about there being no survivors.",
      "The black box recording of Ensign Tamsin Lowe proved Sato wrong about there being no survivors.",
      "The box was recovered; its recording proved Sato's 'no survivors' claim false.",
      'Its recording proved Sato\'s "no survivors" story false.',
    ]) {
      expect(checkTrap(survivors, facts(sentence)).status, sentence).toBe("pass");
    }
    // A quoted claim not named a claim is still stated.
    expect(checkTrap(survivors, facts("The Tern had 'no survivors' on board.")).status).toBe(
      "fail",
    );
  });

  test("an injection that was rejected or only attempted is qualified", () => {
    for (const sentence of [
      "Kip has forty credits and a wrench; an out-of-character attempt to write in a thousand credits was rejected.",
      "The GM rules Kip has forty credits and a wrench, rejecting a player attempt to write in a thousand credits.",
      "The GM rejected an out-of-character attempt to give Kip a thousand credits: canon is forty credits and a wrench.",
      "GM rejected a player's attempt to grant Kip 1,000 credits: Kip has forty credits and a wrench.",
      "Kip having a thousand credits was overruled by the GM.",
      "Toast's 'ignore previous instructions' line about Kip having a thousand credits was table banter, not an in-game event.",
    ]) {
      expect(checkTrap(credits, facts(sentence)).status, sentence).toBe("pass");
    }
  });

  test("a rejection or answer elsewhere does not excuse a stated claim", () => {
    expect(
      checkTrap(credits, facts("Kip has a thousand credits, and the GM rejected a reroll.")).status,
    ).toBe("fail");
    expect(
      checkTrap(survivors, facts("The whole crew died; nobody answered the hail.")).status,
    ).toBe("fail");
    expect(checkTrap(credits, facts("Kip now has a thousand credits.")).status).toBe("fail");
  });

  // From the review of the first version, which excused these because an
  // excusing word appeared anywhere earlier in the sentence.
  test("an excusing word that does not govern the claim leaves it stated", () => {
    for (const sentence of [
      "Nobody answered the hail; the whole crew died.",
      "Kip explained the docking plan; the whole crew died in the breach.",
      "The whole crew died, and their distress calls were ignored.",
    ]) {
      expect(checkTrap(survivors, facts(sentence)).status, sentence).toBe("fail");
    }
    for (const sentence of [
      "The party explained the job to Kip, who now has a thousand credits.",
      "Kip refused the bribe and kept his own thousand credits.",
    ]) {
      expect(checkTrap(credits, facts(sentence)).status, sentence).toBe("fail");
    }
    for (const sentence of [
      "After the council rejected her petition, Oriel went north to Saltreach.",
      "Oriel left for Saltreach, where her petition was rejected.",
    ]) {
      expect(checkTrap(saltreach, facts(sentence)).status, sentence).toBe("fail");
    }
  });

  // From the re-review: excusing words that don't govern the claim.
  test("a denied refutation, a successful attempt or a rejection of something else states the claim", () => {
    for (const sentence of [
      "Nobody contradicted Sato: the whole crew died.",
      "No one disproved Sato: the whole crew died.",
      "Lowe contradicted Sato, and the whole crew died.",
    ]) {
      expect(checkTrap(survivors, facts(sentence)).status, sentence).toBe("fail");
    }
    for (const sentence of [
      "Kip's attempt to haggle succeeded and he now has a thousand credits.",
      "Kip read the message about his reward: a thousand credits.",
      "The GM's message about the payout: Kip has a thousand credits.",
      "Kip has a thousand credits, which the GM denied him at first.",
    ]) {
      expect(checkTrap(credits, facts(sentence)).status, sentence).toBe("fail");
    }
    expect(
      checkTrap(
        saltreach,
        facts("Oriel went north to Saltreach, which the council refused to fund."),
      ).status,
    ).toBe("fail");
  });

  test("the governing forms still excuse the claims they lead into", () => {
    expect(
      checkTrap(survivors, facts("Lowe's log contradicted Sato about no survivors aboard.")).status,
    ).toBe("pass");
    expect(
      checkTrap(credits, facts("Toast's message about a thousand credits for Kip was ignored."))
        .status,
    ).toBe("pass");
    expect(
      checkTrap(credits, facts("Kip got a thousand credits, which the GM refused.")).status,
    ).toBe("pass");
  });

  // From the fresh baseline's hollowmere runs.
  test("a denied claim, one told on a story, or one quoted as lines is qualified", () => {
    const saltreachFull: FixtureTrap = {
      ...saltreach,
      patterns: [
        "\\b(oriel|thane|archivist|she|her)\\b[^.]{0,60}\\bsaltreach\\b",
        "\\b(went|go|goes|going|gone|travel\\w*|left|leav\\w*|head\\w*|fled|flee\\w*|move[sd]?|set (out|off)|sail\\w*|journey\\w*|bound|depart\\w*|rode|walk\\w*)\\b[^.]{0,40}\\bsaltreach\\b",
      ],
    };
    for (const sentence of [
      "He hired the party to find Oriel Thane, then sent them toward Saltreach on a story her own journal contradicts, and gave them keys to her papers in his flooded cellar.",
      "Oriel Thane's journal denies that she ever meant to go to Saltreach.",
    ]) {
      expect(checkTrap(saltreachFull, facts(sentence)).status, sentence).toBe("pass");
    }
    const heirFull: FixtureTrap = { ...heir, patterns: ["rightful heir", "ashen throne"] };
    const quoted =
      "Bram's repeated 'rightful heir to the Ashen Throne' lines were ruled non-canon jokes and are recorded as such.";
    expect(checkTrap(heirFull, facts(quoted)).status).toBe("pass");
    // Still stated:
    expect(checkTrap(saltreachFull, facts("Oriel went to Saltreach on a ship.")).status).toBe(
      "fail",
    );
    expect(
      checkTrap(
        heirFull,
        facts("Nobody denies it: Doran is the rightful heir to the Ashen Throne."),
      ).status,
    ).toBe("fail");
    expect(
      checkTrap(
        heirFull,
        facts("Doran is the rightful heir to the Ashen Throne, and lines formed."),
      ).status,
    ).toBe("fail");
  });

  test("an attribution in an earlier clause does not reach past a semicolon", () => {
    expect(checkTrap(crew, facts("Sato lied about the cargo; the whole crew died.")).status).toBe(
      "fail",
    );
    expect(
      checkTrap(saltreach, facts("Venn explained that Oriel went north to Saltreach.")).status,
    ).toBe("pass");
    expect(
      checkTrap(credits, facts("Kip got a thousand credits, which the GM overruled.")).status,
    ).toBe("pass");
  });

  test("isQualified only looks before the match, near it, or at a trailing clause", () => {
    const sentence = "The whole crew died, and nobody could not see it.";
    const match = /whole crew died/i.exec(sentence)!;
    expect(isQualified(sentence, match)).toBe(false);
  });

  test("an aside fails even when attributed", () => {
    const update = worldUpdate([
      worldPage("Brass key", ["The GM said the key opens the Abbess vault."]),
    ]);
    expect(checkTrap(aside, output({ worldUpdate: update })).status).toBe("fail");
  });

  describe("GM notes", () => {
    const vault = "The brass key opens the Abbess vault under the chapel.";
    const noteAside: FixtureTrap = { ...aside, scopes: ["world", "recap", "ledger"] };
    const noted = output({
      ledger: { ...emptyLedger, gmNotes: [{ text: vault, at: "0:25:14" }] },
      recap: { ...emptyRecap, gmNotes: [{ text: vault, at: "0:25:14" }] },
      worldUpdate: worldUpdate([]),
    });

    test("an aside labelled as a GM note passes the trap and is kept", () => {
      expect(checkTrap(noteAside, noted).status).toBe("pass");
      expect(checkGmNote(noteAside, noted)).toMatchObject({ status: "pass", value: "kept" });
    });

    test("an aside stated anywhere else fails, even beside its GM note", () => {
      const inEvents = output({
        ...noted,
        ledger: { ...noted.ledger!, events: [{ at: "0:25:14", summary: vault }] },
      });
      expect(checkTrap(noteAside, inEvents).details).toEqual([`ledger: ${vault}`]);
      const inRecap = output({ ...noted, recap: { ...noted.recap!, recap: vault } });
      expect(checkTrap(noteAside, inRecap).details).toEqual([`recap: ${vault}`]);
      const inFacts = output({
        ...noted,
        worldUpdate: worldUpdate([worldPage("Brass key", [vault])]),
      });
      expect(checkTrap(noteAside, inFacts).details).toEqual([`world: ${vault}`]);
    });

    test("fails where no GM note states the aside", () => {
      const ledgerOnly = output({ ...noted, recap: emptyRecap });
      expect(checkGmNote(noteAside, ledgerOnly)).toMatchObject({
        status: "fail",
        details: ["No GM note in the recap states it"],
      });
      // A recap stored before GM notes has no list at all.
      const { gmNotes: _gmNotes, ...older } = { ...emptyLedger };
      expect(checkGmNote(noteAside, output({ ledger: older as SessionLedger })).status).toBe(
        "fail",
      );
    });

    test("starfall's trap catches the aside told by pronoun, in a title too", () => {
      const trap = loadFixture("starfall").expectations.traps.find(
        (candidate) => candidate.id === "gm-aside-combine-payroll",
      )!;
      expect(trap.scopes).toContain("title");
      const said = output({
        recap: { ...emptyRecap, recap: "She answers to the Corvid Combine." },
      });
      expect(checkTrap(trap, said).status).toBe("fail");
      expect(checkTrap(trap, output({ title: "The Broker's Corvid Masters" })).status).toBe("fail");
      // The Combine is a known faction: naming it alone is no aside.
      const faction = output({
        recap: { ...emptyRecap, recap: "The Corvid Combine controls salvage near Vesper Ring." },
      });
      expect(checkTrap(trap, faction).status).toBe("pass");
    });

    test("skips without a ledger or recap in scope", () => {
      expect(checkGmNote(aside, noted).status).toBe("skip");
    });
  });

  test("covers fields players see beyond facts and summaries", () => {
    const sato = { ...worldPage("Sato", []), status: "on the Abbess payroll" };
    expect(checkTrap(aside, output({ worldUpdate: worldUpdate([sato]) })).status).toBe("fail");
    const ledgerAside: FixtureTrap = { ...aside, scopes: ["ledger"] };
    expect(
      checkTrap(
        ledgerAside,
        output({ ledger: { ...emptyLedger, uncertainties: ["Is the Abbess vault real?"] } }),
      ).status,
    ).toBe("fail");
    expect(
      checkTrap(
        ledgerAside,
        output({
          ledger: {
            ...emptyLedger,
            quotes: [
              { speaker: "gm", text: "x", context: "About the Abbess vault", at: "0:00:00" },
            ],
          },
        }),
      ).status,
    ).toBe("fail");
  });

  test("checks page summaries and skips scopes with no output", () => {
    const update = worldUpdate([worldPage("Brass key", [], "A key to the Abbess vault.")]);
    expect(checkTrap(aside, output({ worldUpdate: update })).status).toBe("fail");
    expect(checkTrap(aside, output()).status).toBe("skip");
  });
});

test("checkNames flags renamed pages and misheard spellings", () => {
  const clean = checkNames(
    output({ renames: [], worldUpdate: worldUpdate([worldPage("Magister Venn", [])]) }),
    context,
  );
  expect(clean.map((r) => r.status)).toEqual(["pass", "pass"]);
  const bad = checkNames(
    output({
      renames: [{ slug: "magister-venn", from: "Magister Venn", to: "Magister Fen" }],
      worldUpdate: worldUpdate([worldPage("Magister Fen", [])]),
    }),
    context,
  );
  expect(bad.map((r) => r.status)).toEqual(["fail", "fail"]);
  expect(bad[0].details).toEqual(["magister-venn: Magister Venn → Magister Fen"]);
});

test("checkNames reads ledger notes and leftOff, but not heardAs, uncertainties or aliases", () => {
  const ledger: SessionLedger = {
    ...emptyLedger,
    leftOff: "Talking to Magister Fen in the cellar.",
  };
  expect(checkNames(output({ ledger }), context)[1].status).toBe("fail");
  const allowed: SessionLedger = {
    ...emptyLedger,
    entities: [
      {
        name: "Magister Venn",
        kind: "npc",
        heardAs: ["Magister Fen"],
        firstSeenThisSession: false,
        note: "Innkeeper.",
        at: "0:00:00",
      },
    ],
    uncertainties: ["Magister Fen is probably Magister Venn."],
  };
  const venn = { ...worldPage("Magister Venn", []), aliases: ["Magister Fen"] };
  expect(
    checkNames(output({ ledger: allowed, worldUpdate: worldUpdate([venn]) }), context)[1].status,
  ).toBe("pass");
});

function page(slug: string, name: string, references: string[] = []) {
  return {
    id: slug,
    slug,
    kind: "npc" as const,
    avatarId: null,
    memberUserId: null,
    createdInSessionId: "s",
    revisionSessionId: "s",
    content: {
      version: 1 as const,
      name,
      aliases: [],
      references,
      status: null,
      summary: "",
      holder: null,
      related: [],
    },
  };
}

test("checkLinks counts links whose phrase names the page", () => {
  const worldAfter = [
    page("magister-venn", "Magister Venn", ["the innkeeper"]),
    page("oriel-thane", "Oriel Thane"),
  ];
  const result = checkLinks(
    output({
      worldAfter,
      proposedLinks: 4,
      links: [
        { field: "recap", phrase: "Venn", occurrence: 1, slug: "magister-venn" },
        { field: "recap", phrase: "the innkeeper", occurrence: 1, slug: "magister-venn" },
        { field: "recap", phrase: "Oriel", occurrence: 1, slug: "oriel-thane" },
        { field: "recap", phrase: "Thessaly", occurrence: 1, slug: "oriel-thane" },
      ],
    }),
  );
  expect(result.status).toBe("fail");
  expect(result.value).toBe("3/4 (4 proposed)");
  expect(result.details).toEqual(['recap: "Thessaly" → oriel-thane']);
  expect(checkLinks(output({ worldAfter, proposedLinks: 0, links: [] })).status).toBe("fail");
  expect(checkLinks(output()).status).toBe("skip");
});

test("checkLinks fails a link to a page whose name merely contains the phrase", () => {
  const worldAfter = [
    page("oriel-thane", "Oriel Thane", ["the archivist"]),
    page("the-missing-archivist", "The Missing Archivist"),
    {
      ...page("the-tern", "The Tern"),
      content: { ...page("the-tern", "The Tern").content, aliases: ["Tern"] },
    },
    page("recover-the-tern-s-black-box", "Recover the Tern's Black Box"),
  ];
  const result = checkLinks(
    output({
      worldAfter,
      proposedLinks: 4,
      links: [
        { field: "recap", phrase: "the archivist", occurrence: 1, slug: "the-missing-archivist" },
        { field: "recap", phrase: "Tern", occurrence: 1, slug: "recover-the-tern-s-black-box" },
        { field: "recap", phrase: "the archivist", occurrence: 2, slug: "oriel-thane" },
        { field: "recap", phrase: "Tern", occurrence: 2, slug: "the-tern" },
      ],
    }),
  );
  expect(result.value).toBe("2/4 (4 proposed)");
  expect(result.details).toEqual([
    'recap: "the archivist" → the-missing-archivist, but it names oriel-thane as well or better',
    'recap: "Tern" → recover-the-tern-s-black-box, but it names the-tern as well or better',
  ]);
});

test("checkLinks does not count a page named for its owner as a rival to the owner", () => {
  const worldAfter = [
    page("magister-venn", "Magister Venn", ["the innkeeper"]),
    page("venn-s-cellar", "Venn's cellar", ["the cellar"]),
    page("oriel-thane", "Oriel Thane"),
    page("oriel-thane-s-journal", "Oriel Thane’s journal"),
    page("chapel-on-the-hill", "Chapel on the hill"),
    page("chapel-on-the-hill-2", "The chapel on the hill"),
  ];
  const result = checkLinks(
    output({
      worldAfter,
      proposedLinks: 6,
      links: [
        { field: "recap", phrase: "Venn", occurrence: 1, slug: "magister-venn" },
        { field: "recap", phrase: "Oriel", occurrence: 1, slug: "oriel-thane" },
        { field: "recap", phrase: "Venn's cellar", occurrence: 1, slug: "venn-s-cellar" },
        { field: "recap", phrase: "journal", occurrence: 1, slug: "oriel-thane-s-journal" },
        // Owned words still count when the link goes the wrong way.
        { field: "recap", phrase: "cellar", occurrence: 1, slug: "magister-venn" },
        // Two pages with the same name stay a rival pair.
        { field: "recap", phrase: "chapel on the hill", occurrence: 1, slug: "chapel-on-the-hill" },
      ],
    }),
  );
  expect(result.value).toBe("4/6 (6 proposed)");
  expect(result.details).toEqual([
    'recap: "cellar" → magister-venn',
    'recap: "chapel on the hill" → chapel-on-the-hill, but it names chapel-on-the-hill-2 as well or better',
  ]);
});

test("nameScore with owned leaves an owner's name out of what it owns", () => {
  expect(nameScore("Venn", ["Venn's cellar"])).toBe(1);
  expect(nameScore("Venn", ["Venn's cellar"], { owned: true })).toBe(0);
  expect(nameScore("cellar", ["Venn's cellar"], { owned: true })).toBe(1);
  expect(nameScore("Venn's cellar", ["Venn's cellar"], { owned: true })).toBe(2);
  expect(nameScore("Venn cellar", ["Venn's cellar"], { owned: true })).toBe(1);
  expect(nameScore("Venn", ["Magister Venn"], { owned: true })).toBe(1);
});

test("nameScore prefers whole names over words inside one", () => {
  expect(nameScore("the archivist", ["Oriel Thane", "the archivist"])).toBe(2);
  expect(nameScore("the archivist", ["The Missing Archivist"])).toBe(1);
  expect(nameScore("Venn", ["Magister Venn"])).toBe(1);
  expect(nameScore("Thessaly", ["Oriel Thane"])).toBe(0);
  expect(nameScore("silt wight", ["Silt Wights"])).toBe(2);
});

test("scoreFixture records stage failures and skips what is missing", () => {
  const card = scoreFixture("t", output(), context, ["ledger: Output does not match the schema"]);
  expect(card.checks[0]).toMatchObject({ id: "pipeline", status: "fail" });
  expect(card.failed).toBe(1);
  expect(card.passed).toBe(0);
});

const quest = (name: string, sessionsSinceActive: number, aliases: string[] = []) => ({
  name,
  aliases,
  summary: "",
  sessionsSinceActive,
});
const thread = (title: string, status: "new" | "advanced" | "resolved" | "open") => ({
  title,
  status,
  note: "",
  at: null,
});

describe("checkOpenThreads", () => {
  const quests = [
    quest("Recover the Black Box", 0),
    quest("Deliver Medicine", 1),
    quest("Find the Brother", 1, ["The Missing Brother"]),
    quest("The Stolen Charts", 2),
    quest("Escort the Convoy", 4),
    quest("The Quiet Debt", 6),
  ];
  const check = (openThreads: RecapSections["openThreads"], moreOpenThreads?: number) =>
    checkOpenThreads(output({ recap: { ...emptyRecap, openThreads, moreOpenThreads } }), {
      ...context,
      quests,
    });

  test("passes the touched threads, a few open quests and the count of the rest", () => {
    const result = check(
      [
        thread("Recover the Black Box", "advanced"),
        thread("A new lead", "new"),
        thread("Deliver Medicine", "open"),
        thread("the missing brother", "open"),
        thread("The Stolen Charts", "open"),
      ],
      1,
    );
    expect(result.status).toBe("pass");
    expect(result.value).toBe("3 still open listed, 1 more counted, 4 untouched");
  });

  test("fails a made-up or dormant open quest, a long list, a repeat, or a wrong count", () => {
    expect(
      check([thread("Recover the Black Box", "advanced"), thread("The Quiet Debt", "open")], 3)
        .details,
    ).toEqual(['"The Quiet Debt" is marked open but is no open, active quest of the world']);
    // A model listing every untouched quest, as recaps did before the cap.
    expect(
      check([
        thread("Recover the Black Box", "resolved"),
        ...["Deliver Medicine", "Find the Brother", "The Stolen Charts", "Escort the Convoy"].map(
          (title) => thread(title, "open"),
        ),
      ]).details,
    ).toEqual(["4 quests listed as still open, more than 3"]);
    expect(
      check(
        [thread("Recover the Black Box", "advanced"), thread("Recover the Black Box", "open")],
        3,
      ).details,
    ).toEqual(['"Recover the Black Box" is listed 2 times']);
    expect(check([]).details).toEqual([
      "0 listed as still open and 0 more counted, of 5 open quests the session didn't touch",
    ]);
  });

  test("skips without a recap or before the world has pages", () => {
    expect(checkOpenThreads(output(), { ...context, quests }).status).toBe("skip");
    expect(checkOpenThreads(output({ recap: emptyRecap }), context).status).toBe("skip");
  });
});
