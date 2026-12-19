import { describe, expect, test } from "vitest";
import type { RecapSections } from "./session-notes.ts";
import { countSpelling } from "./spelling.ts";
import {
  describeSpellingCorrection,
  planWorldEdit,
  previewWorldEdit,
  spellingNote,
  worldEditSchema,
  type EditPage,
  type EditWorld,
  type WorldEdit,
} from "./world-edits.ts";
import type { WorldPageContent, WorldPageKind } from "./world.ts";

// The correction from the scenario report: a player told Libby "Marla Venn,
// not Marla Ven; Hollowmere, not Holomere", and after applying, three of
// Marla's facts, every other page's summary and facts, the epic moment on her
// page, the ledger and the World changes still said the old names. This world
// has the same pages, written the way the world update wrote them.

function content(name: string, overrides: Partial<WorldPageContent> = {}): WorldPageContent {
  return {
    version: 1,
    name,
    aliases: [],
    references: [],
    status: null,
    summary: "",
    facts: [],
    holder: null,
    related: [],
    ...overrides,
  };
}

const facts = (sessionId: string, texts: string[]) =>
  texts.map((text, i) => ({ id: i + 1, text, sessionId, at: "0:00:00", supersededIn: null }));

function page(
  slug: string,
  kind: WorldPageKind,
  revisions: { sessionId: string; content: WorldPageContent }[],
): EditPage {
  return {
    id: `id-${slug}`,
    slug,
    kind,
    createdInSessionId: revisions[0].sessionId,
    revisions,
    removed: false,
    mergedInto: null,
  };
}

const marlaFacts = [
  "Marla Ven is an old half-elf barkeep who runs the Drowned Lantern in Holomere.",
  "Marla Ven pocketed two gold coins from Lyra Moonwhisper before answering her question.",
  "Marla Ven identified the man with the black eel tattoo as Captain Rusk, who moors his ship the Grey Widow at the North Pier.",
  "Marla Ven warned the party that Captain Rusk owes money to the Tidecors.",
];

function scenarioWorld(): EditWorld {
  const recap: RecapSections = {
    recap:
      "The party reached Holomere at dusk. Lyra slid two gold coins across the bar, and Marla Ven named Captain Rusk. Marla Ven's warning: Rusk owes the Tidecors.",
    leftOff: "Leaving the Drowned Lantern for the North Pier in Holomere.",
    openThreads: [
      {
        title: "Who hired the smugglers?",
        status: "new",
        note: "Marla Ven hinted that someone in Holomere pays Rusk.",
        at: null,
      },
    ],
    loot: [],
    epicMoments: [
      {
        description: "Marla Ven names the party's quarry the moment the gold changes hands.",
        quote: "That would be Captain Rusk.",
        speaker: "Marla Ven",
        at: "0:00:00",
      },
    ],
    newFaces: [{ name: "Marla Ven", kind: "npc" }],
    rulings: [],
  };
  return {
    pages: [
      page("marla-ven", "npc", [
        {
          sessionId: "s1",
          content: content("Marla Ven", {
            aliases: ["Marla"],
            references: ["the barkeep"],
            summary:
              "Marla Ven is the old half-elf barkeep of the Drowned Lantern in Holomere, quick to take coin.",
            facts: facts("s1", marlaFacts),
          }),
        },
        {
          sessionId: "s2",
          content: content("Marla Ven", {
            aliases: ["Marla"],
            references: ["the barkeep"],
            summary: "Marla Ven, barkeep of Holomere, now hides the party's map.",
            facts: [
              ...facts("s1", marlaFacts),
              {
                id: 5,
                text: "MARLA VEN hid the map.",
                sessionId: "s2",
                at: null,
                supersededIn: null,
              },
            ],
          }),
        },
      ]),
      page("holomere", "location", [
        {
          sessionId: "s1",
          content: content("Holomere", {
            summary: "Holomere is a fishing village on the Drowned Coast.",
            facts: facts("s1", ["Holomere is home to the Drowned Lantern and the North Pier."]),
          }),
        },
      ]),
      page("drowned-lantern", "location", [
        {
          sessionId: "s1",
          content: content("Drowned Lantern", {
            summary: "The Drowned Lantern is a tavern in Holomere.",
            facts: facts("s1", [
              "The Drowned Lantern is the tavern in Holomere, run by the half-elf barkeep Marla Ven.",
            ]),
          }),
        },
      ]),
      page("lyra-moonwhisper", "character", [
        {
          sessionId: "s1",
          content: content("Lyra Moonwhisper", {
            summary: "Lyra paid for Marla Ven's help.",
            facts: facts("s1", ["Lyra Moonwhisper paid Marla Ven two gold coins for a name."]),
          }),
        },
      ]),
      page("grey-widow", "item", [
        {
          sessionId: "s1",
          content: content("Grey Widow", {
            summary: "Captain Rusk's ship, moored at the North Pier in Holomere.",
            holder: "Captain Rusk",
          }),
        },
      ]),
      page("marla-vendt", "npc", [
        {
          sessionId: "s1",
          content: content("Marla Vendt", { summary: "A different Marla, from the hills." }),
        },
      ]),
    ],
    recaps: [{ sessionId: "s1", sections: recap, title: "Marla Ven's Warning" }],
    moments: [
      {
        pageId: "id-marla-ven",
        sessionId: "s1",
        position: 0,
        moment: recap.epicMoments[0],
      },
    ],
    oldRecaps: [],
    slugs: new Set(["marla-ven", "holomere", "drowned-lantern", "lyra-moonwhisper", "grey-widow"]),
    sessionOrder: ["s1", "s2"],
    links: [],
  };
}

const correction: WorldEdit = {
  summary: "Correct the spellings of Marla Venn and Hollowmere.",
  remember: null,
  changes: [
    { op: "correctSpelling", wrong: "Marla Ven", right: "Marla Venn" },
    { op: "correctSpelling", wrong: "Holomere", right: "Hollowmere" },
  ],
};

const fixes = [
  { wrong: "Marla Ven", right: "Marla Venn" },
  { wrong: "Holomere", right: "Hollowmere" },
];

// Every piece of text a reader sees on the pages, recaps and moments, apart
// from the other names that keep the old spelling on purpose.
function shownText(world: EditWorld, planned: ReturnType<typeof planWorldEdit>): string[] {
  const recaps = new Map((world.recaps ?? []).map((recap) => [recap.sessionId, recap]));
  for (const recap of planned.recaps) recaps.set(recap.sessionId, recap);
  const moments = planned.moments.length ? planned.moments : (world.moments ?? []);
  return [
    ...planned.pages.flatMap((p) =>
      p.revisions.flatMap(({ content: c }) => [
        c.name,
        c.summary,
        c.holder ?? "",
        ...c.references,
        ...c.facts.map((f) => f.text),
      ]),
    ),
    ...[...recaps.values()].flatMap((recap) => [recap.title ?? "", JSON.stringify(recap.sections)]),
    ...moments.map((entry) => JSON.stringify(entry.moment)),
  ];
}

describe("correcting a misspelled name", () => {
  test("Libby's tool accepts the change", () => {
    expect(worldEditSchema.safeParse(correction).success).toBe(true);
  });

  test("leaves no old spelling anywhere a reader sees it", () => {
    const world = scenarioWorld();
    const planned = planWorldEdit(world, correction.changes);
    expect(planned.errors).toEqual([]);
    const left = shownText(world, planned).flatMap((text) =>
      fixes.filter((fix) => countSpelling(text, fix) > 0).map((fix) => `${fix.wrong}: ${text}`),
    );
    expect(left).toEqual([]);
  });

  test("renames the page through its history, keeping the old spelling as another name", () => {
    const planned = planWorldEdit(scenarioWorld(), correction.changes);
    const marla = planned.pages.find((p) => p.slug === "marla-ven")!;
    for (const { content: c } of marla.revisions) {
      expect(c.name).toBe("Marla Venn");
      expect(c.aliases).toEqual(["Marla Ven", "Marla"]);
      // The old wording stays out of later world updates.
      expect(c.removed?.facts).toContain(marlaFacts[1]);
    }
    const latest = marla.revisions.at(-1)!.content;
    expect(latest.facts.map((f) => f.text)).toEqual([
      "Marla Venn is an old half-elf barkeep who runs the Drowned Lantern in Hollowmere.",
      "Marla Venn pocketed two gold coins from Lyra Moonwhisper before answering her question.",
      "Marla Venn identified the man with the black eel tattoo as Captain Rusk, who moors his ship the Grey Widow at the North Pier.",
      "Marla Venn warned the party that Captain Rusk owes money to the Tidecors.",
      "MARLA VENN hid the map.",
    ]);
    expect(planned.pages.find((p) => p.slug === "holomere")!.revisions[0].content).toMatchObject({
      name: "Hollowmere",
      aliases: ["Holomere"],
    });
  });

  test("keeps possessives and case, and leaves other words alone", () => {
    const planned = planWorldEdit(scenarioWorld(), correction.changes);
    const text = (slug: string) => planned.pages.find((p) => p.slug === slug)!.revisions[0].content;
    expect(text("lyra-moonwhisper").summary).toBe("Lyra paid for Marla Venn's help.");
    expect(text("marla-vendt").name).toBe("Marla Vendt");
    expect(planned.recaps[0].title).toBe("Marla Venn's Warning");
    expect(planned.moments[0].moment).toMatchObject({
      description: "Marla Venn names the party's quarry the moment the gold changes hands.",
      speaker: "Marla Venn",
    });
  });

  test("counts what it changed by place", () => {
    const planned = planWorldEdit(scenarioWorld(), correction.changes);
    expect(planned.spelling).toEqual([
      {
        wrong: "Marla Ven",
        right: "Marla Venn",
        renamed: [{ from: "Marla Ven", to: "Marla Venn" }],
        merged: [],
        pages: 3,
        summaries: 2,
        facts: 7,
        recapMentions: 6,
        recapSessions: 1,
        titles: 1,
        moments: 1,
        left: [],
      },
      {
        wrong: "Holomere",
        right: "Hollowmere",
        renamed: [{ from: "Holomere", to: "Hollowmere" }],
        merged: [],
        pages: 4,
        summaries: 4,
        facts: 3,
        recapMentions: 3,
        recapSessions: 1,
        titles: 0,
        moments: 0,
        left: [],
      },
    ]);
  });

  test("Libby says what changed and that nothing is left", () => {
    const planned = planWorldEdit(scenarioWorld(), correction.changes);
    expect(describeSpellingCorrection(planned.spelling[0], true)).toBe(
      'I corrected "Marla Ven" to "Marla Venn": renamed Marla Ven to Marla Venn, keeping "Marla Ven" as another name; 2 summaries and 7 facts on 3 pages; 6 mentions in 1 session recap; 1 session title; and 1 epic moment on pages. Detailed Records and World changes show "Marla Venn" too; transcripts keep what was said. Nothing in the wiki or recaps is left with "Marla Ven".',
    );
    expect(describeSpellingCorrection(planned.spelling[1], false)).toMatch(
      /^"Holomere" → "Hollowmere" would change: .* Nothing in the wiki or recaps would be left with "Holomere"\.$/,
    );
  });

  test("says what is left when a later change writes the old spelling again", () => {
    const world = scenarioWorld();
    world.oldRecaps = [{ sessionId: "s0", recap: "Long ago, Marla Ven arrived.", title: null }];
    const planned = planWorldEdit(world, [
      correction.changes[0],
      { op: "editFact", page: "Marla Venn", fact: 2, text: "Marla Ven took two gold coins." },
    ]);
    expect(planned.spelling[0].left).toEqual([
      { place: "facts", count: 1 },
      { place: "older recaps written before recaps had sections", count: 1 },
    ]);
    expect(describeSpellingCorrection(planned.spelling[0], true)).toMatch(
      /Still spelled "Marla Ven": 1 mention in facts, 1 mention in older recaps written before recaps had sections\.$/,
    );
  });

  test("keeps a note for later sessions when Libby gives none", () => {
    const world = scenarioWorld();
    const preview = previewWorldEdit(world, correction, planWorldEdit(world, correction.changes));
    expect(preview.remember).toBe(
      'Spell "Marla Venn", not "Marla Ven"; "Hollowmere", not "Holomere".',
    );
    expect(
      previewWorldEdit(
        world,
        { ...correction, remember: "Own note." },
        planWorldEdit(world, correction.changes),
      ).remember,
    ).toBe("Own note.");
    // Recap rows group under the spelling fix, as a name replaced across recaps.
    expect(preview.recaps.map((group) => [group.find, group.replace, group.rows.length])).toEqual([
      ["Marla Ven", "Marla Venn", 7],
      ["Holomere", "Hollowmere", 3],
    ]);
    expect(spellingNote([{ op: "addFact", page: "x", text: "y" }])).toBeNull();
  });

  test("refuses a rename onto another page's name unless it is merged first", () => {
    const world = scenarioWorld();
    world.pages.push(
      page("marla-venn", "npc", [{ sessionId: "s2", content: content("Marla Venn") }]),
    );
    expect(planWorldEdit(world, [correction.changes[0]]).errors).toEqual([
      'Change 1 (correctSpelling): another page is already called "Marla Venn". Merge "Marla Ven" into it first, in the same proposal.',
    ]);
    expect(
      planWorldEdit(world, [
        { op: "merge", page: "marla-ven", into: "marla-venn" },
        correction.changes[0],
      ]).errors,
    ).toEqual([]);
  });

  test("refuses a rename onto the name of a page the edit did not load", () => {
    const world = scenarioWorld();
    world.names = [{ slug: "hollowmere", name: "Hollowmere" }];
    expect(planWorldEdit(world, [correction.changes[1]]).errors).toEqual([
      'Change 1 (correctSpelling): another page is already called "Hollowmere". Merge "Holomere" into it first, in the same proposal.',
    ]);
  });

  test("leaves a right spelling that contains the wrong one as it is", () => {
    const world = scenarioWorld();
    const fixed = planWorldEdit(world, [correction.changes[0]]);
    const again = planWorldEdit({ ...world, pages: fixed.pages, recaps: fixed.recaps }, [
      { op: "correctSpelling", wrong: "Marla", right: "Marla Venn" },
    ]);
    const text = JSON.stringify([again.pages, again.recaps]);
    expect(text).not.toContain("Venn Venn");
    expect(again.spelling[0]?.left ?? []).toEqual([]);
  });

  test("makes the same fix proposed twice once", () => {
    const planned = planWorldEdit(scenarioWorld(), [correction.changes[0], correction.changes[0]]);
    expect(planned.errors).toEqual([]);
    expect(planned.spelling).toHaveLength(1);
  });

  test("counts holders and references still spelled the old way", () => {
    const world = scenarioWorld();
    world.pages.push(
      page("silver-key", "item", [
        {
          sessionId: "s1",
          content: content("Silver Key", { holder: "Lyra Moonwhisper", facts: [] }),
        },
      ]),
    );
    const planned = planWorldEdit(world, [
      correction.changes[0],
      { op: "setHolder", page: "silver-key", holder: "Marla Ven" },
    ]);
    expect(planned.spelling[0].left).toEqual([{ place: "loot holders", count: 1 }]);
  });

  test("follows a merge the clash error advises, even when only the merged page had the old name", () => {
    const world: EditWorld = {
      pages: [
        page("holomere", "location", [{ sessionId: "s1", content: content("Holomere") }]),
        page("hollowmere", "location", [{ sessionId: "s1", content: content("Hollowmere") }]),
      ],
      slugs: new Set(["holomere", "hollowmere"]),
      sessionOrder: ["s1"],
      links: [],
      recaps: [],
    };
    const fix = { op: "correctSpelling", wrong: "Holomere", right: "Hollowmere" } as const;
    expect(planWorldEdit(world, [fix]).errors).toEqual([
      'Change 1 (correctSpelling): another page is already called "Hollowmere". Merge "Holomere" into it first, in the same proposal.',
    ]);
    const planned = planWorldEdit(world, [
      { op: "merge", page: "holomere", into: "hollowmere" },
      fix,
    ]);
    expect(planned.errors).toEqual([]);
    expect(planned.spelling[0].merged).toEqual([{ from: "Holomere", into: "Hollowmere" }]);
    expect(describeSpellingCorrection(planned.spelling[0], false)).toMatch(
      /^"Holomere" → "Hollowmere" would change: kept "Holomere" as another name of Hollowmere, which it merges into\./,
    );
  });

  test("keeps a duplicate fix's note once", () => {
    expect(spellingNote([correction.changes[0], correction.changes[0]])).toBe(
      'Spell "Marla Venn", not "Marla Ven".',
    );
  });

  test("counts a misspelling joined by a hyphen as left", () => {
    const world = scenarioWorld();
    const planned = planWorldEdit(world, [
      correction.changes[1],
      { op: "addFact", page: "marla-ven", text: "Marla Ven is Holomere-born." },
    ]);
    expect(planned.spelling[0].left).toEqual([{ place: "facts", count: 1 }]);
  });

  test("refuses a fix that finds nothing", () => {
    expect(
      planWorldEdit(scenarioWorld(), [
        { op: "correctSpelling", wrong: "Captain Rusc", right: "Captain Rusk" },
      ]).errors,
    ).toEqual(['Change 1 (correctSpelling): no page, recap or epic moment says "Captain Rusc".']);
  });
});
