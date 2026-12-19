import { expect, test } from "vitest";
import {
  planWorldUpdate,
  slugify,
  type WorldPageState,
  type WorldRecap,
  type WorldUpdate,
} from "./world.ts";
import {
  nameKey,
  recapFieldLinker,
  linkPageNames,
  recapLinkFields,
  recapLinkIndex,
  recapLinkSentences,
  summaryLine,
  type RecapLink,
} from "./world-links.ts";
import type { RecapSections } from "./session-notes.ts";

function entry(overrides: Partial<WorldUpdate["pages"][number]>): WorldUpdate["pages"][number] {
  return {
    page: null,
    name: "Someone",
    kind: "npc",
    aliases: [],
    references: [],
    status: null,
    questStatus: null,
    newFacts: [],
    supersededFacts: [],
    holder: null,
    holderGone: false,
    nameRevealed: false,
    related: [],
    summary: "",
    openThreads: [],
    newFaces: [],
    ...overrides,
  };
}

const venn: WorldPageState = {
  id: "p1",
  slug: "magister-venn",
  kind: "npc",
  content: {
    version: 1,
    name: "Magister Venn",
    aliases: ["Magistra Ven"],
    references: [],
    status: "alive",
    summary: "The former archivist of Hollowmere.",
    facts: [
      {
        id: 1,
        text: "Kept the lower archive.",
        sessionId: "s2",
        at: "0:41:10",
        supersededIn: null,
      },
      { id: 2, text: "Thought to have drowned.", sessionId: "s4", at: null, supersededIn: null },
    ],
    holder: null,
    related: [],
  },
};

const abbess: WorldPageState = {
  ...venn,
  id: "p2",
  slug: "glass-abbess",
  content: { ...venn.content, name: "The Glass Abbess", aliases: [], facts: [] },
};

const noRecap: WorldRecap = { epicMoments: [], openThreads: [], newFaces: [] };

const empty: WorldUpdate = {
  pages: [],
  possibleDuplicates: [],
  nameCorrections: [],
  epicMoments: [],
};

test("slugs drop articles and punctuation", () => {
  expect(slugify("The Missing Keeper")).toBe("missing-keeper");
  expect(slugify("Ilsa d'Arrow")).toBe("ilsa-d-arrow");
  expect(slugify("!!!")).toBe("page");
  expect(slugify("Élodie of the Vale")).toBe("elodie-of-the-vale");
});

test("adds facts, supersedes old ones and keeps the input untouched", () => {
  const plan = planWorldUpdate(
    [venn],
    {
      ...empty,
      pages: [
        entry({
          page: "magister-venn",
          name: "Magister Venn",
          newFacts: [{ text: "Sent a letter signed V.", at: "0:55:48" }],
          supersededFacts: [2],
          summary: "The former archivist, alive on the Salt Road.",
        }),
      ],
    },
    "s5",
    noRecap,
  );

  expect(plan.pages).toHaveLength(1);
  const [page] = plan.pages;
  expect(page.created).toBe(false);
  expect(page.content.facts.map((fact) => [fact.id, fact.supersededIn])).toEqual([
    [1, null],
    [2, "s5"],
    [3, null],
  ]);
  expect(page.content.facts[2]).toMatchObject({ sessionId: "s5", at: "0:55:48" });
  expect(page.content.summary).toBe("The former archivist, alive on the Salt Road.");
  expect(venn.content.facts).toHaveLength(2);
});

test("resolves loose references through names and aliases instead of duplicating", () => {
  const plan = planWorldUpdate(
    [venn],
    {
      ...empty,
      pages: [
        entry({ name: "magistra ven", newFacts: [{ text: "Fled to the abbey.", at: null }] }),
      ],
    },
    "s5",
    noRecap,
  );
  expect(plan.pages.map((page) => page.slug)).toEqual(["magister-venn"]);
});

test("keeps an established name when a session spells it differently", () => {
  // Whisper heard "Magister Fen"; the model named the existing page with it.
  const plan = planWorldUpdate(
    [venn],
    {
      ...empty,
      pages: [
        entry({
          page: "magister-venn",
          name: "Magister Fen",
          newFacts: [{ text: "Is older than he looks.", at: null }],
        }),
      ],
    },
    "s5",
    noRecap,
  );
  expect(plan.pages[0].content.name).toBe("Magister Venn");
  expect(plan.pages[0].content.aliases).toEqual(["Magistra Ven", "Magister Fen"]);
  expect(plan.report.proposedRenames).toEqual([
    { page: "magister-venn", from: "Magister Venn", to: "Magister Fen" },
  ]);
});

test("renames when the session corrects the old spelling and keeps it as an alias", () => {
  const plan = planWorldUpdate(
    [venn],
    {
      ...empty,
      pages: [
        entry({
          page: "magister-venn",
          name: "Magister Venn the Elder",
          newFacts: [{ text: "Is older than he looks.", at: null }],
        }),
      ],
      nameCorrections: [{ heard: "magister venn", canonical: "Magister Venn the Elder" }],
    },
    "s5",
    noRecap,
  );
  expect(plan.pages[0].content.name).toBe("Magister Venn the Elder");
  expect(plan.pages[0].content.aliases).toEqual(["Magister Venn", "Magistra Ven"]);
  expect(plan.report.proposedRenames).toEqual([]);
});

test("a correction of another name does not rename an established page", () => {
  const plan = planWorldUpdate(
    [venn],
    {
      ...empty,
      pages: [entry({ page: "magister-venn", name: "Magister Fen" })],
      // The correction runs the wrong way: the page's name is the right one.
      nameCorrections: [{ heard: "Magister Fen", canonical: "Magister Venn" }],
    },
    "s5",
    noRecap,
  );
  expect(plan.pages[0].content.name).toBe("Magister Venn");
  expect(plan.pages[0].content.aliases).toContain("Magister Fen");
});

test("never proposes another page's name as a rename", () => {
  const plan = planWorldUpdate(
    [venn, abbess],
    {
      ...empty,
      pages: [
        entry({
          page: "magister-venn",
          name: "The Glass Abbess",
          newFacts: [{ text: "Wore a veil.", at: null }],
        }),
      ],
    },
    "s5",
    noRecap,
  );
  const page = plan.pages.find((planned) => planned.slug === "magister-venn");
  expect(page?.content.name).toBe("Magister Venn");
  expect(page?.content.aliases).toEqual(["Magistra Ven"]);
  expect(plan.report.proposedRenames).toEqual([]);
});

test("a correction onto another page's name renames neither", () => {
  const plan = planWorldUpdate(
    [venn, abbess],
    {
      ...empty,
      pages: [
        entry({
          page: "magister-venn",
          name: "The Glass Abbess",
          newFacts: [{ text: "Wore a veil.", at: null }],
        }),
      ],
      nameCorrections: [{ heard: "Magister Venn", canonical: "The Glass Abbess" }],
    },
    "s5",
    noRecap,
  );
  const page = plan.pages.find((planned) => planned.slug === "magister-venn");
  expect(page?.content.name).toBe("Magister Venn");
  expect(page?.content.aliases).toEqual(["Magistra Ven"]);
});

test("never proposes a name the page already has, or one a person rejected", () => {
  const corrected: WorldPageState = {
    ...venn,
    content: {
      ...venn.content,
      aliases: ["Magistra Ven", "Magister Fen"],
      references: ["the Magister"],
      retired: ["Magister Fen"],
      removed: { names: ["Old Venn"], facts: [] },
    },
  };
  for (const name of ["Magistra Ven", "Magister Fen", "The Magister", "Old Venn"]) {
    const plan = planWorldUpdate(
      [corrected],
      {
        ...empty,
        pages: [
          entry({
            page: "magister-venn",
            name,
            newFacts: [{ text: "Is older than he looks.", at: null }],
          }),
        ],
      },
      "s5",
      noRecap,
    );
    expect(plan.pages[0].content.name).toBe("Magister Venn");
    expect(plan.pages[0].content.aliases).toEqual(["Magistra Ven", "Magister Fen"]);
    expect(plan.pages[0].content.references).toEqual(["the Magister"]);
    expect(plan.report.proposedRenames).toEqual([]);
  }
});

test("a name two pages share is neither added nor proposed", () => {
  const red = (id: string, slug: string, name: string): WorldPageState => ({
    ...venn,
    id,
    slug,
    content: { ...venn.content, name, aliases: ["Red"], facts: [] },
  });
  const plan = planWorldUpdate(
    [venn, red("p3", "red-hand", "The Red Hand"), red("p4", "red-tide", "The Red Tide")],
    {
      ...empty,
      pages: [
        entry({
          page: "magister-venn",
          name: "Red",
          newFacts: [{ text: "Is older than he looks.", at: null }],
        }),
      ],
    },
    "s5",
    noRecap,
  );
  const page = plan.pages.find((planned) => planned.slug === "magister-venn");
  expect(page?.content.aliases).toEqual(["Magistra Ven"]);
  expect(plan.report.proposedRenames).toEqual([]);
});

test("a revealed name renames the page it was hidden behind", () => {
  const stranger: WorldPageState = {
    id: "p5",
    slug: "stranger",
    kind: "other",
    content: { ...venn.content, name: "Stranger", aliases: [], status: null, facts: [] },
  };
  const reveal = (overrides: Partial<WorldUpdate["pages"][number]>) =>
    planWorldUpdate(
      [stranger, abbess],
      {
        ...empty,
        pages: [
          entry({
            page: "stranger",
            name: "Marla Venn",
            kind: "npc",
            nameRevealed: true,
            newFacts: [{ text: "Gave her name at last.", at: null }],
            ...overrides,
          }),
        ],
      },
      "s5",
      noRecap,
    ).pages.find((planned) => planned.slug === "stranger")!;

  expect(reveal({})).toMatchObject({
    kind: "npc",
    content: { name: "Marla Venn", aliases: ["Stranger"] },
  });
  // A reveal never takes another page's name, nor one a person replaced.
  expect(reveal({ name: "The Glass Abbess" }).content.name).toBe("Stranger");
  const renamedByHand = planWorldUpdate(
    [{ ...stranger, content: { ...stranger.content, retired: ["Marla Venn"] } }],
    { ...empty, pages: [entry({ page: "stranger", name: "Marla Venn", nameRevealed: true })] },
    "s5",
    noRecap,
  );
  expect(renamedByHand.pages[0].content.name).toBe("Stranger");
  expect(renamedByHand.report.proposedRenames).toEqual([]);
});

test("a page corrected before retired names were kept is never renamed back", () => {
  // A fix from Magister Fen to Magister Venn, made before pages kept the
  // names they were respelled away from.
  const legacy: WorldPageState = {
    ...venn,
    content: { ...venn.content, aliases: ["Magistra Ven", "Magister Fen"] },
  };
  const backward = (retired: Parameters<typeof planWorldUpdate>[5]) =>
    planWorldUpdate(
      [legacy],
      {
        ...empty,
        pages: [
          entry({
            page: "magister-venn",
            name: "Magister Fen",
            newFacts: [{ text: "Is older than he looks.", at: null }],
          }),
        ],
        nameCorrections: [{ heard: "Magister Venn", canonical: "Magister Fen" }],
      },
      "s5",
      noRecap,
      [],
      retired,
    );
  expect(backward(undefined).pages[0].content.name).toBe("Magister Fen");
  for (const retired of [
    { everywhere: ["Magister Fen"] },
    { bySlug: new Map([["magister-venn", ["magister fen"]]]) },
  ]) {
    const plan = backward(retired);
    expect(plan.pages[0].content.name).toBe("Magister Venn");
    expect(plan.report.proposedRenames).toEqual([]);
  }
});

// Each pair is a page's name and the name a session says it revealed.
const reveals: [string, string][] = [
  // A name that extends the old one, titles dropped or not.
  ["Marla", "Marla Venn"],
  ["Lord Kaine", "Lord Kaine Ashford"],
  ["Mister Grey", "Grey Hallow"],
  // A description or a title.
  ["Stranger", "Marla Venn"],
  ["Captain", "Captain Rusk"],
  ["the Captain", "Captain Rusk"],
  ["the Captain", "Captain Marla Venn"],
  ["hooded figure", "Marla"],
  ["hooded figure", "Hooded Marla"],
  ["Hooded Woman", "Vess the Hooded"],
  ["Kid", "Kai"],
  ["Boy", "Bo"],
  ["Elf", "Eli"],
  // Names that share nothing.
  ["Grimble", "Marla Venn"],
];
const respellings: [string, string][] = [
  ["Magister Venn", "Magister Fen"],
  ["Magister Venn", "Magistr Venn"],
  ["Magister Venn", "Magister Vennick"],
  ["Magister Venn", "Magistor Ven"],
  ["Xyra", "Zaira"],
  ["Siobhan", "Shivon"],
  ["Venn", "Fen"],
  ["the Captan", "The Captain"],
  // A shorter form, or a title swapped, is no reveal either.
  ["Marla Venn", "Marla"],
  ["Lord Kaine", "Kaine"],
  ["Lord Kaine", "Lady Kaine"],
];

test.each([
  ...reveals.map(([from, to]) => [from, to, true] as const),
  // The other way round, a respelling of as many words still sounds alike.
  ...respellings.flatMap(([from, to]) => [
    [from, to, false] as const,
    ...(nameKey(to).split(" ").length === nameKey(from).split(" ").length
      ? [[to, from, false] as const]
      : []),
  ]),
])("a reveal from %s to %s renames the page: %s", (from, to, renamed) => {
  const page: WorldPageState = {
    ...venn,
    slug: "page",
    content: { ...venn.content, name: from, aliases: [] },
  };
  const plan = planWorldUpdate(
    [page],
    {
      ...empty,
      pages: [
        entry({
          page: "page",
          name: to,
          nameRevealed: true,
          newFacts: [{ text: "Gave her name at last.", at: null }],
        }),
      ],
    },
    "s5",
    noRecap,
  );
  expect(plan.pages[0].content.name).toBe(renamed ? to : from);
  // A refused reveal waits for a person.
  expect(plan.report.proposedRenames).toEqual(renamed ? [] : [{ page: "page", from, to }]);
});

test("a reveal never makes one of the page's references its name", () => {
  const stranger: WorldPageState = {
    id: "p5",
    slug: "stranger",
    kind: "other",
    content: {
      ...venn.content,
      name: "Stranger",
      aliases: [],
      references: ["the Captain"],
      facts: [],
    },
  };
  for (const references of [[], ["the captain"]]) {
    const plan = planWorldUpdate(
      [stranger],
      {
        ...empty,
        pages: [
          entry({
            page: "stranger",
            name: "The Captain",
            nameRevealed: true,
            references,
            newFacts: [{ text: "Commands the ship.", at: null }],
          }),
        ],
      },
      "s5",
      noRecap,
    );
    expect(plan.pages[0].content).toMatchObject({
      name: "Stranger",
      aliases: [],
      references: ["the Captain"],
    });
    expect(plan.report.proposedRenames).toEqual([]);
  }
});

test("a page that only appeared writes no revision", () => {
  const plan = planWorldUpdate(
    [venn],
    {
      ...empty,
      pages: [entry({ page: "magister-venn", name: "The magister venn", summary: "Reworded." })],
    },
    "s5",
    noRecap,
  );
  expect(plan.pages).toEqual([]);
});

test("creates new pages with unique slugs and links related pages and moments", () => {
  const plan = planWorldUpdate(
    [venn],
    {
      pages: [
        entry({
          name: "The Glass Abbess",
          newFacts: [{ text: "Bought the lantern.", at: "2:31:40" }],
          related: ["Venn", "Magister Venn"],
          summary: "A buyer of stolen relics.",
        }),
        entry({
          name: "Magister-Venn",
          kind: "location",
          newFacts: [{ text: "A tower.", at: null }],
        }),
      ],
      possibleDuplicates: [{ first: "Magistra Ven", second: "Glass Abbess", reason: "Both fled." }],
      nameCorrections: [
        { heard: "Glass Abyss", canonical: "The Glass Abbess" },
        { heard: "The glass abbess", canonical: "The Glass Abbess" },
      ],
      epicMoments: [
        { moment: 0, pages: ["Glass Abbess", "Nobody"] },
        { moment: 5, pages: ["Magister Venn"] },
      ],
    },
    "s7",
    {
      ...noRecap,
      epicMoments: [
        { description: "The Abbess paid in gold.", quote: null, speaker: null, at: null },
      ],
    },
  );

  const created = plan.pages.find((page) => page.slug === "glass-abbess");
  expect(created).toMatchObject({ created: true, kind: "npc" });
  expect(created?.content.related).toEqual(["magister-venn"]);
  // The second entry's name collides with Venn's key, but a place is never a
  // person, so it gets its own page.
  expect(plan.pages.map((page) => page.slug).toSorted()).toEqual([
    "glass-abbess",
    "magister-venn-2",
  ]);
  expect(plan.moments).toEqual([
    {
      slug: "glass-abbess",
      position: 0,
      moment: { description: "The Abbess paid in gold.", quote: null, speaker: null, at: null },
    },
  ]);
  expect(plan.report.possibleDuplicates).toEqual([
    { first: "Magister Venn", second: "The Glass Abbess", reason: "Both fled." },
  ]);
  expect(plan.report.nameCorrections).toEqual([
    { heard: "Glass Abyss", canonical: "The Glass Abbess" },
  ]);
});

test("summary line takes the first sentence", () => {
  expect(summaryLine("Former archivist. Sold the lantern.")).toBe("Former archivist.");
  expect(summaryLine("No full stop")).toBe("No full stop");
});

test("links the first mention of each page, longest name first", () => {
  const targets = [
    { slug: "glass-abbess", names: ["The Glass Abbess"] },
    { slug: "hollowmere", names: ["Hollowmere"] },
    { slug: "venn", names: ["Magister Venn", "Venn"] },
  ];
  expect(
    linkPageNames(
      "Under Hollowmere, Venn's logbook named the Glass Abbess. Hollowmere slept.",
      targets,
    ),
  ).toEqual([
    { text: "Under " },
    { text: "Hollowmere", slug: "hollowmere" },
    { text: ", " },
    { text: "Venn", slug: "venn" },
    { text: "'s logbook named " },
    { text: "the Glass Abbess", slug: "glass-abbess" },
    { text: ". Hollowmere slept." },
  ]);
  expect(linkPageNames("Hollowmeres and Vennish", targets)).toEqual([
    { text: "Hollowmeres and Vennish" },
  ]);
});

test("only links proper names, matching their capitals, that one page owns", () => {
  const targets = [
    { slug: "children", names: ["Theodore and Myrtle", "the children"] },
    { slug: "mother", names: ["Mother"] },
    { slug: "vargas", names: ["Vargas", "the Burgomaster"] },
    { slug: "wachter", names: ["Lady Wachter", "the Burgomaster"] },
  ];
  expect(
    linkPageNames(
      "Her children vanished, her mother said, and the Burgomaster shrugged at Mother.",
      targets,
    ),
  ).toEqual([
    { text: "Her children vanished, her mother said, and the Burgomaster shrugged at " },
    { text: "Mother", slug: "mother" },
    { text: "." },
  ]);
});

test("linking can continue across several texts", () => {
  const targets = [{ slug: "venn", names: ["Venn"] }];
  const linked = new Set<string>();
  expect(linkPageNames("Venn left.", targets, linked)).toHaveLength(2);
  expect(linkPageNames("Venn returned.", targets, linked)).toEqual([{ text: "Venn returned." }]);
});

const sections: RecapSections = {
  recap: "Lady **Wachter** said her children vanished. The children, **Theodore** and Myrtle, hid.",
  leftOff: "The children wait at the mill.",
  openThreads: [
    { title: "Lasting Strength damage", status: "open", note: "Untouched.", at: null },
    { title: "Find the children", status: "new", note: "They hid.", at: null },
  ],
  loot: [{ item: "Silver key", holder: "Myrtle", note: "", at: null }],
  epicMoments: [],
  newFaces: [{ name: "Theodore and Myrtle", kind: "npc" }],
  rulings: [],
};

test("recap fields list every linkable part in reading order", () => {
  expect(recapLinkFields(sections).map((field) => field.field)).toEqual([
    "recap",
    "leftOff",
    "openThreads.0",
    "openThreads.1",
    "loot.0.item",
    "loot.0.holder",
    "newFaces.0",
  ]);
});

test("a link must name an occurrence the field really has", () => {
  expect(recapLinkIndex(sections.recap, "children", 1)).toBe(26);
  expect(recapLinkIndex(sections.recap, "children", 2)).toBe(49);
  expect(recapLinkIndex(sections.recap, "children", 3)).toBe(-1);
  expect(recapLinkIndex(sections.recap, "The children", 1)).toBe(45);
  expect(recapLinkIndex(sections.recap, "Wachter", 1)).toBe(7);
  expect(recapLinkIndex(sections.recap, "Theo", 1)).toBe(-1);
  expect(recapLinkIndex(sections.recap, "children", 0)).toBe(-1);
});

test("links only the occurrences the model chose, counting across pieces", () => {
  const links: RecapLink[] = [
    { field: "recap", phrase: "Theodore", occurrence: 1, slug: "children" },
    { field: "recap", phrase: "The children", occurrence: 1, slug: "children" },
  ];
  const link = recapFieldLinker(links, new Set());
  // Markdown hands bold text over separately.
  expect(link("Lady ")).toEqual([{ text: "Lady " }]);
  expect(link("Wachter")).toEqual([{ text: "Wachter" }]);
  expect(link(" said her children vanished. The children, ")).toEqual([
    { text: " said her children vanished. " },
    { text: "The children", slug: "children" },
    { text: ", " },
  ]);
  // The page is already linked, so its second mention stays plain.
  expect(link("Theodore")).toEqual([{ text: "Theodore" }]);

  const second = recapFieldLinker([
    { field: "recap", phrase: "children", occurrence: 2, slug: "children" },
  ]);
  expect(second("her children and the children")).toEqual([
    { text: "her children and the " },
    { text: "children", slug: "children" },
  ]);
});

test("mention sentences quote the sentence, drop formatting and skip carried threads", () => {
  const links: RecapLink[] = [
    { field: "recap", phrase: "The children", occurrence: 1, slug: "children" },
    { field: "recap", phrase: "Theodore", occurrence: 1, slug: "children" },
    { field: "recap", phrase: "Wachter", occurrence: 1, slug: "wachter" },
    { field: "openThreads.0", phrase: "Lasting Strength", occurrence: 1, slug: "strength" },
    { field: "openThreads.1", phrase: "the children", occurrence: 1, slug: "children" },
    { field: "loot.0.holder", phrase: "Myrtle", occurrence: 1, slug: "children" },
  ];
  const [children, theodore, wachter, carried, thread, holder] = recapLinkSentences(
    sections,
    links,
  );
  expect(children).toEqual([
    { text: "The children", mention: true },
    { text: ", ", mention: false },
    { text: "Theodore", mention: true },
    { text: " and Myrtle, hid.", mention: false },
  ]);
  expect(theodore).toEqual(children);
  expect(wachter).toEqual([
    { text: "Lady ", mention: false },
    { text: "Wachter", mention: true },
    { text: " said her children vanished.", mention: false },
  ]);
  expect(carried).toBeNull();
  expect(thread).toEqual([
    { text: "Find ", mention: false },
    { text: "the children", mention: true },
  ]);
  expect(holder).toBeNull();
});

test("references never match a page and never become names", () => {
  const children: WorldPageState = {
    ...venn,
    id: "p4",
    slug: "theodore-and-myrtle",
    content: {
      ...venn.content,
      name: "Theodore and Myrtle",
      aliases: [],
      references: ["the children"],
    },
  };
  const plan = planWorldUpdate(
    [children],
    {
      ...empty,
      pages: [
        entry({
          name: "the children",
          newFacts: [{ text: "Lady Wachter's children vanished.", at: null }],
        }),
        entry({
          page: "theodore-and-myrtle",
          name: "Theodore and Myrtle",
          aliases: ["the children", "Theo and Myrtle"],
          newFacts: [{ text: "Hid in the mill.", at: null }],
        }),
      ],
    },
    "s12",
    noRecap,
  );
  expect(
    plan.pages.map((page) => [page.slug, page.content.aliases, page.content.references]),
  ).toEqual([
    ["children", [], []],
    ["theodore-and-myrtle", ["Theo and Myrtle"], ["the children"]],
  ]);
  expect(plan.report.possibleDuplicates).toEqual([
    {
      first: "the children",
      second: "Theodore and Myrtle",
      reason: 'Theodore and Myrtle is also referred to as "the children".',
    },
  ]);
});

test("a name two pages share matches neither", () => {
  const captain = (slug: string, name: string): WorldPageState => ({
    ...venn,
    id: slug,
    slug,
    content: { ...venn.content, name, aliases: ["Captain"], references: [] },
  });
  const plan = planWorldUpdate(
    [captain("hale", "Captain Hale"), captain("morrow", "Captain Morrow")],
    {
      ...empty,
      pages: [entry({ name: "Captain", newFacts: [{ text: "Sank.", at: null }] })],
    },
    "s13",
    noRecap,
  );
  expect(plan.pages.map((page) => [page.slug, page.created])).toEqual([["captain", true]]);
});

test("recap threads become names of their quests, and new faces find their pages", () => {
  const plan = planWorldUpdate(
    [],
    {
      ...empty,
      pages: [
        entry({ name: "Missing gear and amnesia", kind: "quest", openThreads: [0, 5] }),
        entry({ name: "Madam Eva", newFaces: [0] }),
      ],
    },
    "s8",
    {
      epicMoments: [],
      openThreads: [
        { title: "Missing gear and Xerxes's memory gap", status: "new", note: "", at: null },
      ],
      newFaces: [{ name: "Madame Eva the seer", kind: "npc" }],
    },
  );

  expect(plan.pages.map((page) => [page.content.name, page.content.aliases])).toEqual([
    ["Missing gear and amnesia", ["Missing gear and Xerxes's memory gap"]],
    ["Madam Eva", []],
  ]);
});

test("a quest named after a character never takes over the character's page", () => {
  const xerxes: WorldPageState = {
    ...venn,
    id: "p2",
    slug: "xerxes",
    kind: "character",
    content: { ...venn.content, name: "Xerxes", aliases: ["Xerces"], status: "alive" },
  };
  const plan = planWorldUpdate(
    [xerxes],
    {
      ...empty,
      pages: [
        entry({
          page: "xerxes",
          name: "Xerxes's missing past",
          kind: "quest",
          aliases: ["Xerxes"],
          status: "open",
          openThreads: [0],
        }),
      ],
    },
    "s9",
    {
      ...noRecap,
      openThreads: [{ title: "Xerxes's memory gap", status: "new", note: "", at: null }],
    },
  );

  expect(
    plan.pages.map((page) => [page.slug, page.kind, page.content.name, page.content.aliases]),
  ).toEqual([["xerxes-s-missing-past", "quest", "Xerxes's missing past", ["Xerxes's memory gap"]]]);
});

test("a place never takes over an item that was named after it", () => {
  const wine: WorldPageState = {
    ...venn,
    id: "p3",
    slug: "champagne-de-l-estompe",
    kind: "item",
    content: { ...venn.content, name: "Champagne de l'Estompe", aliases: ["Wizard of Wines"] },
  };
  const plan = planWorldUpdate(
    [wine],
    {
      ...empty,
      pages: [
        entry({
          page: "champagne-de-l-estompe",
          name: "Wizard of Wines",
          kind: "location",
          newFacts: [{ text: "The region's principal winery.", at: null }],
        }),
      ],
    },
    "s10",
    noRecap,
  );

  expect(plan.pages.map((page) => [page.slug, page.kind, page.content.name])).toEqual([
    ["wizard-of-wines", "location", "Wizard of Wines"],
  ]);
});

test("an NPC who turns out to be a player character keeps their page", () => {
  const plan = planWorldUpdate(
    [venn],
    {
      ...empty,
      pages: [
        entry({
          page: "magister-venn",
          name: "Magister Venn",
          kind: "character",
          newFacts: [{ text: "Joined the party.", at: null }],
        }),
      ],
    },
    "s11",
    noRecap,
  );
  expect(plan.pages.map((page) => page.slug)).toEqual(["magister-venn"]);
});

test("a quest takes its status from questStatus, and other pages from status", () => {
  const plan = planWorldUpdate(
    [],
    {
      ...empty,
      pages: [
        entry({
          name: "Find the children",
          kind: "quest",
          status: "completed",
          questStatus: "resolved",
        }),
        entry({ name: "Doru", status: "Undead", questStatus: "resolved" }),
      ],
    },
    "s5",
    noRecap,
  );
  expect(plan.pages.map((page) => page.content.status)).toEqual(["resolved", "undead"]);
});

test("an item's holder changes, stays when not given, and clears when nobody carries it", () => {
  const lantern: WorldPageState = {
    id: "p9",
    slug: "silver-lantern",
    kind: "item",
    content: {
      version: 1,
      name: "Silver lantern",
      aliases: [],
      references: [],
      status: null,
      summary: "",
      facts: [],
      holder: "Ismark",
      related: [],
    },
  };
  const holder = (overrides: Partial<WorldUpdate["pages"][number]>) =>
    planWorldUpdate(
      [lantern],
      {
        ...empty,
        pages: [
          entry({
            page: "silver-lantern",
            name: "Silver lantern",
            kind: "item",
            newFacts: [{ text: "Changed hands.", at: null }],
            ...overrides,
          }),
        ],
      },
      "s5",
      noRecap,
    ).pages[0].content.holder;

  expect(holder({ holder: "Ireena" })).toBe("Ireena");
  expect(holder({})).toBe("Ismark");
  expect(holder({ holderGone: true })).toBeNull();
});

test('a page first seen as "other" takes a later specific kind, and specific kinds stay', () => {
  const stranger: WorldPageState = { ...venn, id: "p10", slug: "the-stranger", kind: "other" };
  const kindAfter = (page: WorldPageState, kind: WorldPageState["kind"]) =>
    planWorldUpdate(
      [page],
      {
        ...empty,
        pages: [
          entry({
            page: page.slug,
            name: page.content.name,
            kind,
            newFacts: [{ text: "Came back.", at: null }],
          }),
        ],
      },
      "s5",
      noRecap,
    ).pages.map((planned) => planned.kind);

  expect(kindAfter(stranger, "npc")).toEqual(["npc"]);
  expect(kindAfter(stranger, "other")).toEqual(["other"]);
  expect(kindAfter(venn, "other")).toEqual(["npc"]);
  expect(kindAfter(venn, "character")).toEqual(["npc"]);
});
