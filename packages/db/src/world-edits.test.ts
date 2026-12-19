import { expect, test } from "vitest";
import {
  WORLD_EDIT_REMEMBER_MAX_LENGTH,
  describeWorldEditPage,
  finalMergeTarget,
  planWorldEdit,
  previewWorldEdit,
  worldEditPageRecords,
  worldPageEditEntries,
  worldPageTimeline,
  worldEditProposalRefusal,
  worldEditSchema,
  type EditPage,
  type EditWorld,
  type WorldEdit,
} from "./world-edits.ts";
import type { RecapSections } from "./session-notes.ts";
import { planWorldUpdate, type WorldPageContent } from "./world.ts";

function content(overrides: Partial<WorldPageContent>): WorldPageContent {
  return {
    version: 1,
    name: "Someone",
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

const wine: EditPage = {
  id: "p1",
  slug: "champagne-de-l-estompe",
  kind: "item",
  createdInSessionId: "s1",
  removed: false,
  mergedInto: null,
  revisions: [
    {
      sessionId: "s1",
      content: content({
        name: "Champagne de l'Estompe",
        aliases: ["Wizard of Wines"],
        facts: [
          {
            id: 1,
            text: "A bottle from the pantry.",
            sessionId: "s1",
            at: null,
            supersededIn: null,
          },
        ],
        holder: "Chief Janus",
      }),
    },
    {
      sessionId: "s5",
      content: content({
        name: "Wizard of Wines",
        aliases: ["Champagne de l'Estompe", "Wizard of Lines"],
        facts: [
          {
            id: 1,
            text: "A bottle from the pantry.",
            sessionId: "s1",
            at: null,
            supersededIn: null,
          },
          {
            id: 2,
            text: "The region's principal winery.",
            sessionId: "s5",
            at: null,
            supersededIn: null,
          },
        ],
        holder: "Chief Janus",
        related: ["kreshk"],
      }),
    },
  ],
};

const world: EditWorld = {
  pages: [wine],
  slugs: new Set(["champagne-de-l-estompe", "kreshk"]),
  sessionOrder: ["s1", "s2", "s3", "s4", "s5", "s6"],
  links: [
    {
      revisionId: "r9",
      pageSlug: "kreshk",
      pageName: "Kreshk",
      related: ["champagne-de-l-estompe"],
    },
  ],
};

test("splitting a page moves facts and names onto a new page from the session they appeared", () => {
  const edit: WorldEdit = {
    summary: "Separate the winery from the wine.",
    remember: "The Wizard of Wines is a winery, not the wine.",
    changes: [
      {
        op: "rename",
        page: "champagne-de-l-estompe",
        name: "Champagne de l'Estompe",
        keepOldName: false,
      },
      { op: "removeAlias", page: "champagne-de-l-estompe", alias: "Wizard of Wines" },
      {
        op: "split",
        page: "champagne-de-l-estompe",
        name: "Wizard of Wines",
        kind: "location",
        facts: [2],
        aliases: ["Wizard of Lines"],
        summary: "The region's principal winery.",
      },
    ],
  };
  const planned = planWorldEdit(world, edit.changes);
  expect(planned.errors).toEqual([]);

  const [kept, created] = planned.pages;
  expect(
    kept.revisions.map((r) => [r.content.name, r.content.aliases, r.content.facts.length]),
  ).toEqual([
    ["Champagne de l'Estompe", [], 1],
    ["Champagne de l'Estompe", [], 1],
  ]);
  expect(created).toMatchObject({
    id: null,
    slug: "wizard-of-wines",
    kind: "location",
    createdInSessionId: "s5",
  });
  expect(created.revisions[0].content).toMatchObject({
    name: "Wizard of Wines",
    aliases: ["Wizard of Lines"],
    facts: [{ id: 1, text: "The region's principal winery." }],
  });
  // The original world is left untouched for the preview's "before".
  expect(world.pages[0].revisions[1].content.name).toBe("Wizard of Wines");

  const preview = previewWorldEdit(world, edit, planned);
  expect(preview.pages.map((p) => [p.name, p.change, p.fromSessionId])).toEqual([
    ["Champagne de l'Estompe", "edited", "s1"],
    ["Wizard of Wines", "new", "s5"],
  ]);
  expect(preview.pages[0].rows.find((row) => row.label === "Name")).toEqual({
    label: "Name",
    removed: ["Wizard of Wines"],
    added: ["Champagne de l'Estompe"],
  });
  expect(preview.fromSessionId).toBe("s1");
  expect(preview.remember).toBe("The Wizard of Wines is a winery, not the wine.");
});

test("merging folds a duplicate's facts and names in and relinks other pages", () => {
  const duplicate: EditPage = {
    id: "p2",
    slug: "the-vintner",
    kind: "location",
    createdInSessionId: "s3",
    removed: false,
    mergedInto: null,
    revisions: [
      {
        sessionId: "s3",
        content: content({
          name: "The Vintner",
          facts: [
            { id: 1, text: "Run by the Martikovs.", sessionId: "s3", at: null, supersededIn: null },
          ],
          related: ["champagne-de-l-estompe"],
        }),
      },
    ],
  };
  const merging: EditWorld = {
    ...world,
    pages: [wine, duplicate],
    links: [
      {
        revisionId: "r9",
        pageSlug: "kreshk",
        pageName: "Kreshk",
        related: ["the-vintner", "abbey"],
      },
    ],
  };
  const planned = planWorldEdit(merging, [
    { op: "merge", page: "The Vintner", into: "champagne-de-l-estompe" },
  ]);
  expect(planned.errors).toEqual([]);
  const into = planned.pages.find((p) => p.slug === "champagne-de-l-estompe")!;
  expect(into.revisions.map((r) => r.sessionId)).toEqual(["s1", "s3", "s5"]);
  expect(into.revisions[1].content.facts.map((f) => [f.id, f.text])).toEqual([
    [1, "A bottle from the pantry."],
    [3, "Run by the Martikovs."],
  ]);
  expect(into.revisions[1].content.aliases).toContain("The Vintner");
  expect(into.revisions[1].content.related).toEqual([]);
  expect(planned.pages.find((p) => p.slug === "the-vintner")).toMatchObject({
    removed: true,
    mergedInto: "champagne-de-l-estompe",
  });
  expect(planned.links.get("r9")).toEqual(["champagne-de-l-estompe", "abbey"]);
});

test("changes that name a missing page or fact are reported instead of applied", () => {
  const planned = planWorldEdit(world, [
    { op: "editFact", page: "champagne-de-l-estompe", fact: 7, text: "x" },
    { op: "setStatus", page: "Nowhere", status: "gone" },
  ]);
  expect(planned.errors).toEqual([
    "Change 1 (editFact): Wizard of Wines has no fact #7.",
    'Change 2 (setStatus): no page is called "Nowhere".',
  ]);
});

test("status, holder and new facts only change the page as it stands now", () => {
  const planned = planWorldEdit(world, [
    { op: "setHolder", page: "Wizard of Wines", holder: "Ronan" },
    { op: "addFact", page: "Wizard of Wines", text: "Drunk at the feast." },
  ]);
  const [first, last] = planned.pages[0].revisions;
  expect(first.content.holder).toBe("Chief Janus");
  expect(last.content.holder).toBe("Ronan");
  expect(last.content.facts.at(-1)).toMatchObject({
    id: 3,
    text: "Drunk at the feast.",
    sessionId: "s5",
  });
});

test("naming a reference makes it a name, and removing one drops it", () => {
  const children: EditPage = {
    id: "p9",
    slug: "theodore-and-myrtle",
    kind: "npc",
    createdInSessionId: "s1",
    removed: false,
    mergedInto: null,
    revisions: [
      {
        sessionId: "s1",
        content: content({
          name: "Theodore and Myrtle",
          references: ["the children", "the twins"],
        }),
      },
    ],
  };
  const planned = planWorldEdit({ ...world, pages: [...world.pages, children] }, [
    { op: "addAlias", page: "theodore-and-myrtle", alias: "the twins" },
    { op: "removeAlias", page: "theodore-and-myrtle", alias: "the children" },
  ]);
  expect(planned.errors).toEqual([]);
  const after = planned.pages.find((p) => p.slug === "theodore-and-myrtle")!.revisions[0].content;
  expect(after.aliases).toEqual(["the twins"]);
  expect(after.references).toEqual([]);
});

test("a quest's status is one of the quest statuses", () => {
  const quest: EditPage = {
    ...wine,
    id: "q1",
    slug: "find-the-children",
    kind: "quest",
    revisions: [{ sessionId: "s1", content: content({ name: "Find the children" }) }],
  };
  const quests: EditWorld = { ...world, pages: [quest], links: [] };
  const set = (status: string) =>
    planWorldEdit(quests, [{ op: "setStatus", page: "find-the-children", status }]);

  expect(set("Resolved").pages[0].revisions[0].content.status).toBe("resolved");
  expect(set("completed").errors).toEqual([
    'Change 1 (setStatus): a quest\'s status is open or resolved, not "completed".',
  ]);
});

test("names and facts a person removed stay out of later sessions", () => {
  const edited = planWorldEdit(world, [
    { op: "removeAlias", page: "Wizard of Wines", alias: "Wizard of Lines" },
    { op: "removeFact", page: "Wizard of Wines", fact: 1 },
    { op: "editFact", page: "Wizard of Wines", fact: 2, text: "The valley's only winery." },
  ]);
  expect(edited.errors).toEqual([]);
  const page = edited.pages[0];
  const now = page.revisions.at(-1)!.content;
  expect(now.removed).toEqual({
    names: ["Wizard of Lines"],
    facts: ["A bottle from the pantry.", "The region's principal winery."],
  });

  const next = planWorldUpdate(
    [{ id: "p1", slug: page.slug, kind: page.kind, content: now }],
    {
      pages: [
        {
          page: page.slug,
          name: "Wizard of Lines",
          kind: "item",
          aliases: ["Wizard of Lines"],
          references: [],
          status: null,
          questStatus: null,
          newFacts: [
            { text: "a bottle from the pantry.", at: null },
            { text: "The region's principal winery.", at: null },
            { text: "Stolen by the druids.", at: null },
          ],
          supersededFacts: [],
          holder: null,
          holderGone: false,
          nameRevealed: false,
          related: [],
          summary: "",
          openThreads: [],
          newFaces: [],
        },
      ],
      epicMoments: [],
      possibleDuplicates: [],
      nameCorrections: [],
    },
    "s6",
    { epicMoments: [], openThreads: [], newFaces: [] },
  ).pages[0].content;
  expect(next.name).toBe("Wizard of Wines");
  expect(next.aliases).toEqual(["Champagne de l'Estompe"]);
  expect(next.facts.map((fact) => fact.text)).toEqual([
    "The valley's only winery.",
    "Stolen by the druids.",
  ]);

  const restored = planWorldEdit(
    { ...world, pages: [{ ...page, revisions: [{ sessionId: "s5", content: now }] }] },
    [{ op: "addAlias", page: "Wizard of Wines", alias: "Wizard of Lines" }],
  );
  expect(restored.pages[0].revisions[0].content.removed?.names).toEqual([]);
});

function recap(sessionId: string, overrides: Partial<RecapSections>) {
  return {
    sessionId,
    sections: {
      recap: "",
      leftOff: "",
      openThreads: [],
      loot: [],
      epicMoments: [],
      newFaces: [],
      rulings: [],
      ...overrides,
    } satisfies RecapSections,
  };
}

test("a recap fix replaces the quoted words in one field", () => {
  const recaps = [
    recap("s2", {
      recap: "When the ghouls rushed the gate, Ismark struck down the first. Ismark then rested.",
      epicMoments: [
        { description: "Ismark fells the ghoul.", quote: null, speaker: null, at: null },
      ],
    }),
  ];
  const edit = (changes: WorldEdit["changes"]) => {
    const planned = planWorldEdit({ ...world, recaps }, changes);
    return {
      planned,
      preview: previewWorldEdit(world, { summary: "", remember: null, changes }, planned),
    };
  };

  const { planned, preview } = edit([
    {
      op: "editRecap",
      session: "2",
      field: "recap",
      find: "Ismark struck",
      replace: "Ireena struck",
    },
    { op: "editRecap", session: "s2", field: "epicMoments.0", find: "Ismark", replace: "Ireena" },
  ]);
  expect(planned.errors).toEqual([]);
  expect(planned.recaps[0].sections.recap).toBe(
    "When the ghouls rushed the gate, Ireena struck down the first. Ismark then rested.",
  );
  expect(planned.recaps[0].sections.epicMoments[0].description).toBe("Ireena fells the ghoul.");
  expect(recaps[0].sections.recap).toContain("Ismark struck");
  expect(preview.recaps).toEqual([
    {
      find: null,
      replace: null,
      sessionIds: ["s2"],
      rows: [
        {
          sessionId: "s2",
          field: "recap",
          label: "Recap",
          before: "When the ghouls rushed the gate, ",
          removed: "Ismark struck",
          added: "Ireena struck",
          after: " down the first. Ismark then rested.",
        },
        {
          sessionId: "s2",
          field: "epicMoments.0",
          label: "Epic moment",
          before: "",
          removed: "Ismark",
          added: "Ireena",
          after: " fells the ghoul.",
        },
      ],
    },
  ]);
  expect(preview.fromSessionId).toBe("s2");

  expect(
    edit([{ op: "editRecap", session: "s2", field: "recap", find: "Ismark", replace: "Ireena" }])
      .planned.errors,
  ).toEqual([
    'Change 1 (editRecap): "Ismark" appears 2 times in recap; quote more of the sentence.',
  ]);
  expect(
    edit([{ op: "editRecap", session: "s2", field: "loot.0", find: "x", replace: "y" }]).planned
      .errors,
  ).toEqual(['Change 1 (editRecap): the recap has no field "loot.0".']);
});

test("a name is replaced as whole words across every recap", () => {
  const recaps = [
    recap("s1", {
      recap: "Roosevelta, the burgomaster's wife, met Rooseveltan guards.",
      newFaces: [{ name: "Roosevelta", kind: "npc" }],
    }),
    recap("s3", {
      openThreads: [{ title: "Find Roosevelta's ring", status: "open", note: "", at: null }],
    }),
    recap("s4", { recap: "Nothing about her." }),
  ];
  const changes: WorldEdit["changes"] = [
    { op: "replaceInRecaps", find: "Roosevelta", replace: "Rosavalda" },
  ];
  const planned = planWorldEdit({ ...world, recaps }, changes);
  expect(planned.errors).toEqual([]);
  expect(planned.recaps.map((r) => r.sessionId)).toEqual(["s1", "s3"]);
  expect(planned.recaps[0].sections.recap).toBe(
    "Rosavalda, the burgomaster's wife, met Rooseveltan guards.",
  );
  expect(planned.recaps[1].sections.openThreads[0].title).toBe("Find Rosavalda's ring");
  const preview = previewWorldEdit(world, { summary: "", remember: null, changes }, planned);
  expect(preview.recaps).toHaveLength(1);
  expect(preview.recaps[0]).toMatchObject({
    find: "Roosevelta",
    replace: "Rosavalda",
    sessionIds: ["s1", "s3"],
  });
  expect(preview.recaps[0].rows.map((row) => row.field)).toEqual([
    "recap",
    "newFaces.0",
    "openThreads.0",
  ]);

  expect(
    planWorldEdit({ ...world, recaps }, [{ op: "replaceInRecaps", find: "Strahd", replace: "S" }])
      .errors,
  ).toEqual(['Change 1 (replaceInRecaps): no recap mentions "Strahd".']);
});

const held = { campaignId: "c1", userId: "u1", applied: false, expired: false };
const asker = { campaignId: "c1", userId: "u1" };

test("a held proposal can be applied by the person it was proposed to", () => {
  expect(worldEditProposalRefusal(held, asker)).toBeNull();
});

test("an unknown proposal is refused as not found", () => {
  expect(worldEditProposalRefusal(undefined, asker)?.status).toBe(404);
});

test("a proposal from another campaign reads as not found", () => {
  expect(worldEditProposalRefusal({ ...held, campaignId: "c2" }, asker)?.status).toBe(404);
});

test("a proposal made to someone else reads as not found", () => {
  expect(worldEditProposalRefusal(held, { ...asker, userId: "u2" })?.status).toBe(404);
});

test("a proposal is applied only once", () => {
  expect(worldEditProposalRefusal({ ...held, applied: true }, asker)?.status).toBe(409);
});

test("an expired proposal is refused", () => {
  expect(worldEditProposalRefusal({ ...held, expired: true }, asker)?.status).toBe(409);
});

const fix: WorldEdit = {
  summary: "Fix a name",
  remember: null,
  changes: [{ op: "replaceInRecaps", find: "Bob", replace: "Rob" }],
};

test("a remember note may be one short sentence", () => {
  const note = "x".repeat(WORLD_EDIT_REMEMBER_MAX_LENGTH);
  expect(worldEditSchema.safeParse({ ...fix, remember: note }).success).toBe(true);
  expect(worldEditSchema.safeParse(fix).success).toBe(true);
});

test("a remember note longer than the cap is refused", () => {
  const note = "x".repeat(WORLD_EDIT_REMEMBER_MAX_LENGTH + 1);
  expect(worldEditSchema.safeParse({ ...fix, remember: note }).success).toBe(false);
});

function applied(target: EditWorld, edit: WorldEdit) {
  const planned = planWorldEdit(target, edit.changes);
  expect(planned.errors).toEqual([]);
  const preview = previewWorldEdit(target, edit, planned);
  const ids = new Map(target.pages.map((page) => [page.slug, page.id!]));
  for (const page of planned.pages) if (page.id === null) ids.set(page.slug, "p-new");
  return worldEditPageRecords(planned, preview, ids);
}

test("an applied edit records what it did to each page it touched", () => {
  const records = applied(world, {
    summary: "Fix the wine's name and facts.",
    remember: null,
    changes: [
      { op: "rename", page: "Wizard of Wines", name: "Wizard of Vines", keepOldName: false },
      { op: "editFact", page: "champagne-de-l-estompe", fact: 1, text: "A dusty bottle." },
      { op: "addFact", page: "champagne-de-l-estompe", text: "Drunk at the feast." },
      { op: "setHolder", page: "champagne-de-l-estompe", holder: null },
    ],
  });
  expect(records.map((record) => record.pageId)).toEqual(["p1"]);
  expect(describeWorldEditPage(records[0], false)).toBe(
    "renamed Wizard of Wines to Wizard of Vines, changed 1 fact, added 1 fact, cleared the holder",
  );
  expect(describeWorldEditPage(records[0], true)).toMatch(/, added a note for Libby to remember$/);
});

test("a merge is recorded on both pages, and a split on the page it creates", () => {
  const duplicate: EditPage = {
    id: "p2",
    slug: "the-vintner",
    kind: "location",
    createdInSessionId: "s3",
    removed: false,
    mergedInto: null,
    revisions: [{ sessionId: "s3", content: content({ name: "The Vintner" }) }],
  };
  const merged = applied(
    { ...world, pages: [wine, duplicate], links: [] },
    {
      summary: "One winery.",
      remember: null,
      changes: [{ op: "merge", page: "The Vintner", into: "champagne-de-l-estompe" }],
    },
  );
  const byPage = new Map(merged.map((record) => [record.pageId, record]));
  expect(describeWorldEditPage(byPage.get("p1")!, false)).toBe("merged The Vintner into this page");
  expect(describeWorldEditPage(byPage.get("p2")!, false)).toBe(
    "merged this page into Wizard of Wines",
  );

  const split = applied(world, {
    summary: "Separate the winery from the wine.",
    remember: null,
    changes: [
      {
        op: "split",
        page: "Wizard of Wines",
        name: "The Wizard's Winery",
        kind: "location",
        facts: [2],
        aliases: [],
        summary: "The region's winery.",
      },
    ],
  });
  const created = split.find((record) => record.pageId === "p-new")!;
  expect(describeWorldEditPage(created, false)).toBe("created this page");
  expect(describeWorldEditPage(split.find((r) => r.pageId === "p1")!, false)).toContain(
    "removed 1 fact",
  );
});

test("applying and undoing an edit each leave a history entry naming who did it", () => {
  const [record] = applied(world, {
    summary: "Fix the wine's name.",
    remember: "It is the Wizard of Vines.",
    changes: [
      { op: "rename", page: "Wizard of Wines", name: "Wizard of Vines", keepOldName: false },
    ],
  });
  const row = {
    editId: "e1",
    createdAt: new Date("2026-12-01T10:00:00Z"),
    appliedBy: "Lyra Player",
    undoneAt: null,
    undoneBy: null,
    remembered: true,
    record,
    mergedAway: null,
  };
  expect(worldPageEditEntries([row])).toEqual([
    {
      editId: "e1",
      pageId: "p1",
      action: "applied",
      at: row.createdAt,
      by: "Lyra Player",
      text: "Lyra Player renamed Wizard of Wines to Wizard of Vines, added a note for Libby to remember",
    },
  ]);

  const undoneAt = new Date("2026-12-02T09:00:00Z");
  const entries = worldPageEditEntries([
    { ...row, undoneAt, undoneBy: "Thorin DM" },
    {
      ...row,
      editId: "e0",
      createdAt: new Date("2026-11-30T10:00:00Z"),
      appliedBy: null,
      remembered: false,
    },
  ]);
  expect(entries.map((entry) => [entry.editId, entry.action, entry.text])).toEqual([
    ["e0", "applied", "A former member renamed Wizard of Wines to Wizard of Vines"],
    [
      "e1",
      "applied",
      "Lyra Player renamed Wizard of Wines to Wizard of Vines, added a note for Libby to remember",
    ],
    [
      "e1",
      "undone",
      "Thorin DM undid the edit that renamed Wizard of Wines to Wizard of Vines, added a note for Libby to remember",
    ],
  ]);
  expect(entries[2].at).toBe(undoneAt);
});

test("edits on a page later merged away show on the page it merged into, naming where they were made", () => {
  const marla: EditPage = {
    id: "p2",
    slug: "marla-ven",
    kind: "character",
    createdInSessionId: "s3",
    removed: false,
    mergedInto: null,
    revisions: [{ sessionId: "s3", content: content({ name: "Marla Ven" }) }],
  };
  const start: EditWorld = { ...world, pages: [wine, marla], links: [] };
  // First an edit on Marla Ven alone, then a merge into the wine's page.
  const [fact] = applied(start, {
    summary: "Marla's facts.",
    remember: null,
    changes: [{ op: "addFact", page: "Marla Ven", text: "Keeps the cellar keys." }],
  });
  expect(fact.pageId).toBe("p2");
  const merge = applied(start, {
    summary: "One page.",
    remember: null,
    changes: [{ op: "merge", page: "Marla Ven", into: "champagne-de-l-estompe" }],
  });
  const byPage = new Map(merge.map((record) => [record.pageId, record]));
  const mergedAway = { name: "Marla Ven", mergedInto: "Wizard of Wines", editId: "e-merge" };
  const base = {
    appliedBy: "Lyra Player",
    undoneAt: null,
    undoneBy: null,
    remembered: false,
  };
  const entries = worldPageEditEntries([
    {
      ...base,
      editId: "e-fact",
      createdAt: new Date("2026-12-01T10:00:00Z"),
      undoneAt: new Date("2026-12-01T11:00:00Z"),
      undoneBy: "Thorin DM",
      record: fact,
      mergedAway,
    },
    {
      ...base,
      editId: "e-merge",
      createdAt: new Date("2026-12-02T10:00:00Z"),
      record: byPage.get("p1")!,
      mergedAway: null,
    },
    // The merge's own record on the merged page is told by the page it kept.
    {
      ...base,
      editId: "e-merge",
      createdAt: new Date("2026-12-02T10:00:00Z"),
      record: byPage.get("p2")!,
      mergedAway,
    },
  ]);
  expect(entries.map((entry) => [entry.editId, entry.pageId, entry.action, entry.text])).toEqual([
    [
      "e-fact",
      "p2",
      "applied",
      "Lyra Player added 1 fact (on Marla Ven, before it merged into Wizard of Wines)",
    ],
    [
      "e-fact",
      "p2",
      "undone",
      "Thorin DM undid the edit that added 1 fact (on Marla Ven, before it merged into Wizard of Wines)",
    ],
    ["e-merge", "p1", "applied", "Lyra Player merged Marla Ven into this page"],
  ]);
});

test("a page merged into one that merged on keeps its edits, and names itself where 'this page' would mislead", () => {
  const created = {
    pageId: "p-a",
    change: "new" as const,
    mergedInto: null,
    merged: [],
    rows: [],
  };
  const [entry] = worldPageEditEntries([
    {
      editId: "e-split",
      createdAt: new Date("2026-12-01T10:00:00Z"),
      appliedBy: "Lyra Player",
      undoneAt: null,
      undoneBy: null,
      remembered: false,
      record: created,
      mergedAway: { name: "The Cellar", mergedInto: "The Winery", editId: "e-later" },
    },
  ]);
  expect(entry.text).toBe(
    "Lyra Player created The Cellar (on The Cellar, before it merged into The Winery)",
  );
  // A merge removed this record's page, and nothing else of that edit is shown.
  const [alone] = worldPageEditEntries([
    {
      editId: "e-merge",
      createdAt: new Date("2026-12-01T10:00:00Z"),
      appliedBy: null,
      undoneAt: null,
      undoneBy: null,
      remembered: false,
      record: { ...created, change: "removed", mergedInto: "The Winery" },
      mergedAway: { name: "The Cellar", mergedInto: "The Winery", editId: "e-merge" },
    },
  ]);
  expect(alone.text).toBe(
    "A former member merged The Cellar into The Winery (on The Cellar, before it merged into The Winery)",
  );
});

// One edit that merges Marla Ven into Ser Ott, then Ser Ott into the wine.
function chainedMerge() {
  const page = (id: string, slug: string, name: string): EditPage => ({
    id,
    slug,
    kind: "character",
    createdInSessionId: "s3",
    removed: false,
    mergedInto: null,
    revisions: [{ sessionId: "s3", content: content({ name }) }],
  });
  const start: EditWorld = {
    ...world,
    pages: [wine, page("p2", "marla-ven", "Marla Ven"), page("p3", "ser-ott", "Ser Ott")],
    links: [],
  };
  const changes: WorldEdit["changes"] = [
    { op: "merge", page: "Marla Ven", into: "Ser Ott" },
    { op: "merge", page: "Ser Ott", into: "champagne-de-l-estompe" },
  ];
  const records = applied(start, { summary: "One page.", remember: null, changes });
  return {
    planned: planWorldEdit(start, changes),
    byPage: new Map(records.map((record) => [record.pageId, record])),
  };
}

test("a page merged into one the same edit merges on ends up on the page kept", () => {
  const { planned } = chainedMerge();
  const bySlug = new Map(planned.pages.map((page) => [page.slug, page]));
  expect(finalMergeTarget(planned.pages, bySlug.get("marla-ven")!)?.slug).toBe(
    "champagne-de-l-estompe",
  );
  expect(finalMergeTarget(planned.pages, bySlug.get("ser-ott")!)?.slug).toBe(
    "champagne-de-l-estompe",
  );
  expect(finalMergeTarget(planned.pages, bySlug.get("champagne-de-l-estompe")!)).toBeNull();
});

test("one edit that merges A into B and B into C still tells that A merged into B", () => {
  const { byPage } = chainedMerge();
  expect(byPage.get("p3")).toMatchObject({ change: "removed", merged: ["Marla Ven"] });
  const row = {
    editId: "e-merge",
    createdAt: new Date("2026-12-02T10:00:00Z"),
    appliedBy: "Lyra Player",
    undoneAt: null,
    undoneBy: null,
    remembered: true,
  };
  // C's page: its own record, and the records of both pages merged into it.
  const onKept = [
    { ...row, record: byPage.get("p1")!, mergedAway: null },
    {
      ...row,
      record: byPage.get("p2")!,
      mergedAway: { name: "Marla Ven", mergedInto: "Ser Ott", editId: "e-merge" },
    },
    {
      ...row,
      record: byPage.get("p3")!,
      mergedAway: { name: "Ser Ott", mergedInto: "Wizard of Wines", editId: "e-merge" },
    },
  ];
  expect(worldPageEditEntries(onKept).map((entry) => [entry.pageId, entry.text])).toEqual([
    ["p3", "Lyra Player merged Marla Ven into Ser Ott"],
    [
      "p1",
      "Lyra Player merged Ser Ott into this page, added Marla Ven as another name, added a note for Libby to remember",
    ],
  ]);

  // C later merges into D in another edit: D's page still tells both merges.
  const later = { name: "Wizard of Wines", mergedInto: "The Winery", editId: "e-later" };
  const onLater = worldPageEditEntries([
    { ...onKept[0], mergedAway: later },
    ...onKept.slice(1),
  ]).map((entry) => entry.text);
  expect(onLater).toEqual([
    "Lyra Player merged Marla Ven into Ser Ott",
    "Lyra Player merged Ser Ott into Wizard of Wines, added Marla Ven as another name, added a note for Libby to remember (on Wizard of Wines, before it merged into The Winery)",
  ]);

  // Undone, B is back, and its own page tells both sides of the edit.
  const [appliedEntry, undoneEntry] = worldPageEditEntries([
    {
      ...row,
      undoneAt: new Date("2026-12-02T11:00:00Z"),
      undoneBy: "Thorin DM",
      remembered: false,
      record: byPage.get("p3")!,
      mergedAway: null,
    },
  ]);
  expect(appliedEntry.text).toBe(
    "Lyra Player merged this page into Wizard of Wines, merged Marla Ven into this page",
  );
  expect(undoneEntry.text).toBe(
    "Thorin DM undid the edit that merged this page into Wizard of Wines, merged Marla Ven into this page",
  );
});

function editEntry(editId: string, at: string, action: "applied" | "undone" = "applied") {
  return { editId, pageId: "p1", action, at: new Date(at), by: "Lyra", text: editId };
}

function revision(sessionId: string, writtenAt: string) {
  return { sessionId, writtenAt: new Date(writtenAt) };
}

const order = (
  items: ReturnType<typeof worldPageTimeline<{ sessionId: string; writtenAt: Date }>>,
) =>
  items.map((item) =>
    item.revision ? item.revision.sessionId : `${item.edit.editId}:${item.edit.action}`,
  );

test("an edit made while a session is still running comes before that session's entry", () => {
  // S2 started at 19:00 and its world update wrote at 23:30; the edit came at 21:00.
  const items = worldPageTimeline(
    [revision("s1", "2026-12-01T23:00:00Z"), revision("s2", "2026-12-08T23:30:00Z")],
    [editEntry("mid-session", "2026-12-08T21:00:00Z"), editEntry("after", "2026-12-09T09:00:00Z")],
  );
  expect(order(items)).toEqual(["s1", "mid-session:applied", "s2", "after:applied"]);
});

test("at the same instant a session's entry comes first, and an undo follows its edit", () => {
  const at = "2026-12-08T23:30:00Z";
  const items = worldPageTimeline(
    [revision("s1", "2026-12-01T23:00:00Z"), revision("s2", at)],
    [editEntry("e1", at), editEntry("e0", "2026-12-08T23:29:59Z")],
  );
  expect(order(items)).toEqual(["s1", "e0:applied", "s2", "e1:applied"]);

  const sorted = worldPageTimeline(
    [revision("s1", at)],
    [editEntry("e1", at), editEntry("e1", "2026-12-08T23:31:00Z", "undone")],
  );
  expect(order(sorted)).toEqual(["s1", "e1:applied", "e1:undone"]);
});

test("sessions stay in session order even when a later one wrote first", () => {
  // Should a later session's update ever write first, S1 is still listed before S2.
  const items = worldPageTimeline(
    [revision("s1", "2026-12-10T00:00:00Z"), revision("s2", "2026-12-09T00:00:00Z")],
    [editEntry("e1", "2026-12-09T12:00:00Z")],
  );
  expect(order(items)).toEqual(["e1:applied", "s1", "s2"]);
});

function sessionAfterFix(now: WorldPageContent) {
  return planWorldUpdate(
    [{ id: "p2", slug: "magister-fen", kind: "npc", content: now }],
    {
      pages: [
        {
          page: "magister-fen",
          name: "Magister Fen",
          kind: "npc",
          aliases: [],
          references: [],
          status: null,
          questStatus: null,
          newFacts: [{ text: "Hid in the chapel.", at: null }],
          supersededFacts: [],
          holder: null,
          holderGone: false,
          nameRevealed: false,
          related: [],
          summary: "",
          openThreads: [],
          newFaces: [],
        },
      ],
      epicMoments: [],
      possibleDuplicates: [],
      // The model claims the person's spelling was the mishearing.
      nameCorrections: [{ heard: "Magister Venn", canonical: "Magister Fen" }],
    },
    "s6",
    { epicMoments: [], openThreads: [], newFaces: [] },
  );
}

test("a person's spelling fix or rename wins over a later session's rename back", () => {
  const fen: EditPage = {
    ...wine,
    id: "p2",
    slug: "magister-fen",
    kind: "npc",
    revisions: [{ sessionId: "s1", content: content({ name: "Magister Fen" }) }],
  };
  for (const change of [
    { op: "correctSpelling", wrong: "Fen", right: "Venn" },
    { op: "rename", page: "magister-fen", name: "Magister Venn", keepOldName: true },
  ] as const) {
    const planned = planWorldEdit({ ...world, pages: [fen] }, [change]);
    expect(planned.errors).toEqual([]);
    const now = planned.pages[0].revisions[0].content;
    expect(now).toMatchObject({
      name: "Magister Venn",
      aliases: ["Magister Fen"],
      retired: ["Magister Fen"],
    });
    const plan = sessionAfterFix(now);
    expect(plan.pages[0].content.name).toBe("Magister Venn");
    // Nor does the page suggest undoing the person's fix.
    expect(plan.report.proposedRenames).toEqual([]);
  }

  // Renaming it back by hand forgets the retired name.
  const back = planWorldEdit({ ...world, pages: [fen] }, [
    { op: "rename", page: "magister-fen", name: "Magister Venn", keepOldName: true },
    { op: "rename", page: "Magister Venn", name: "Magister Fen", keepOldName: true },
  ]);
  expect(back.pages[0].revisions[0].content).toMatchObject({
    name: "Magister Fen",
    retired: ["Magister Venn"],
  });
});
