import { describe, expect, test } from "vitest";
import type { RecapSections, SessionLedger, WorldUpdate } from "@rainbot/db";
import {
  checkExpectedQuotes,
  checkLinks,
  checkNames,
  checkQuotes,
  checkRecapLength,
  checkTimes,
  checkTitle,
  checkTrap,
  findQuote,
  quoteTokens,
  sameName,
  scoreFixture,
  wordCount,
  type CheckContext,
  type PipelineOutput,
} from "./checks.ts";
import type { FixtureTrap, ScriptLine } from "./fixtures.ts";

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
    const [verbatim, speakers, times] = checkQuotes(output({ recap }), context);
    expect(verbatim.status).toBe("fail");
    expect(verbatim.value).toBe("1/2");
    expect(speakers.details[0]).toContain('"kat" for gm as Magister Venn');
    expect(times.details[0]).toContain("0:09:00");
  });

  test("a run with no quotes at all fails", () => {
    expect(checkQuotes(output({ ledger: emptyLedger }), context)[0].status).toBe("fail");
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

test("checkTitle wants a short plain title", () => {
  expect(checkTitle(output({ title: "The Cellar Beneath the Lantern" })).status).toBe("pass");
  expect(checkTitle(output({ title: "Title: The Cellar" })).status).toBe("fail");
  expect(
    checkTitle(output({ title: "one two three four five six seven eight nine ten eleven" })).status,
  ).toBe("fail");
  expect(checkTitle(output({ title: "**Bold**" })).status).toBe("fail");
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

  test("an aside fails even when attributed", () => {
    const update = worldUpdate([
      worldPage("Brass key", ["The GM said the key opens the Abbess vault."]),
    ]);
    expect(checkTrap(aside, output({ worldUpdate: update })).status).toBe("fail");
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

test("scoreFixture records stage failures and skips what is missing", () => {
  const card = scoreFixture("t", output(), context, ["ledger: Output does not match the schema"]);
  expect(card.checks[0]).toMatchObject({ id: "pipeline", status: "fail" });
  expect(card.failed).toBe(1);
  expect(card.passed).toBe(0);
});
