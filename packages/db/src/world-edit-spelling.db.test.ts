import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import {
  sessions,
  users,
  worldPageMoments,
  worldPageRedirects,
  worldPageRevisions,
  worldEdits,
  worldPages,
  worldUpdates,
} from "./schema.ts";
import { renderRecapMarkdown, type RecapSections } from "./session-notes.ts";
import { correctSessionWorldChangesSpelling } from "./spelling.ts";
import { createCampaign } from "./testing/fixtures.ts";
import {
  applyWorldEditProposal,
  getWorldPageHistory,
  listSpellingFixes,
  listWorldCorrections,
  proposeWorldEdit,
  undoWorldEdit,
} from "./world-edit-store.ts";
import type { WorldEdit } from "./world-edits.ts";
import { findWorldRedirect, getSessionWorldChanges } from "./world-store.ts";
import type { WorldPageContent } from "./world.ts";

const USER = "200000000000000001";
const SESSION = "s1-spelling";

const sections: RecapSections = {
  recap: "The party reached Holomere, and Marla Ven named Captain Rusk.",
  leftOff: "Leaving Holomere.",
  openThreads: [],
  loot: [],
  epicMoments: [
    {
      description: "Marla Ven names the party's quarry.",
      quote: "That would be Captain Rusk.",
      speaker: "Marla Ven",
      at: "0:00:00",
    },
  ],
  newFaces: [],
  rulings: [],
};

function content(name: string, summary: string, facts: string[]): WorldPageContent {
  return {
    version: 1,
    name,
    aliases: [],
    references: [],
    status: null,
    summary,
    facts: facts.map((text, i) => ({
      id: i + 1,
      text,
      sessionId: SESSION,
      at: null,
      supersededIn: null,
    })),
    holder: null,
    related: [],
  };
}

async function seed(): Promise<string> {
  const campaignId = await createCampaign();
  await db.insert(users).values({ id: USER, username: "Thorin" });
  await db.insert(sessions).values({
    id: SESSION,
    campaignId,
    title: "Marla Ven's Warning",
    channelId: "1",
    sessionDir: "/media/s1",
    status: "done",
    recapSections: { version: 1, sections, stats: { durationSeconds: 60, speakers: [] } },
    recap: renderRecapMarkdown(sections),
  });
  const pages = await db
    .insert(worldPages)
    .values([
      { campaignId, slug: "marla-ven", kind: "npc", createdInSessionId: SESSION },
      { campaignId, slug: "north-pier", kind: "location", createdInSessionId: SESSION },
      { campaignId, slug: "tidecors", kind: "faction", createdInSessionId: SESSION },
    ])
    .returning({ id: worldPages.id, slug: worldPages.slug });
  const id = (slug: string) => pages.find((p) => p.slug === slug)!.id;
  await db.insert(worldPageRevisions).values([
    {
      pageId: id("marla-ven"),
      sessionId: SESSION,
      content: content("Marla Ven", "Marla Ven keeps the bar in Holomere.", [
        "Marla Ven runs the Drowned Lantern.",
        "Marla Ven warned the party about Captain Rusk.",
      ]),
    },
    {
      pageId: id("north-pier"),
      sessionId: SESSION,
      content: {
        ...content("North Pier", "A pier in Holomere.", [
          "Marla Ven sent the party to the North Pier.",
        ]),
        related: ["marla-ven", "tidecors"],
      },
    },
    {
      pageId: id("tidecors"),
      sessionId: SESSION,
      content: content("Tidecors", "Moneylenders Captain Rusk owes.", []),
    },
  ]);
  // The moment sits on a page whose own text never says the old name.
  await db.insert(worldPageMoments).values([
    { pageId: id("marla-ven"), sessionId: SESSION, position: 0, moment: sections.epicMoments[0] },
    { pageId: id("tidecors"), sessionId: SESSION, position: 0, moment: sections.epicMoments[0] },
  ]);
  await db.insert(worldUpdates).values({
    sessionId: SESSION,
    campaignId,
    status: "done",
    report: {
      possibleDuplicates: [
        { first: "Marla Ven", second: "North Pier", reason: "Both were heard near Holomere." },
      ],
      nameCorrections: [
        { heard: "Marla", canonical: "Marla Ven" },
        { heard: "Hollow Mere", canonical: "Holomere" },
        { heard: "Marla Venn", canonical: "Marla Ven" },
      ],
    },
  });
  return campaignId;
}

// Every text a reader sees for the campaign, as stored.
async function stored(campaignId: string): Promise<string> {
  const [revisions, moments, [session]] = await Promise.all([
    db
      .select({ content: worldPageRevisions.content })
      .from(worldPageRevisions)
      .innerJoin(worldPages, eq(worldPages.id, worldPageRevisions.pageId))
      .where(eq(worldPages.campaignId, campaignId)),
    db.select({ moment: worldPageMoments.moment }).from(worldPageMoments),
    db
      .select({ title: sessions.title, recap: sessions.recap, sections: sessions.recapSections })
      .from(sessions)
      .where(eq(sessions.id, SESSION)),
  ]);
  return JSON.stringify({
    // The fix keeps the old spelling as another name and as a retired one.
    // Retired names count rather than show, so the text holds no old
    // spelling, and undo must still take them away.
    pages: revisions.map(({ content: c }) => ({
      ...c,
      aliases: [],
      removed: undefined,
      retired: c.retired?.length,
    })),
    moments,
    session,
  });
}

const edit: WorldEdit = {
  summary: "Correct Marla Venn and Hollowmere.",
  remember: null,
  changes: [
    { op: "correctSpelling", wrong: "Marla Ven", right: "Marla Venn" },
    { op: "correctSpelling", wrong: "Holomere", right: "Hollowmere" },
  ],
};

describe("a spelling fix", () => {
  it("corrects every page, moment, recap and title, and undo puts them back", async () => {
    const campaignId = await seed();
    const before = await stored(campaignId);

    const { proposalId, preview } = await proposeWorldEdit(campaignId, USER, edit);
    expect(preview.errors).toEqual([]);
    expect(preview.spelling[0]).toMatchObject({
      pages: 2,
      facts: 3,
      moments: 2,
      titles: 1,
      left: [],
    });

    const applied = await applyWorldEditProposal(campaignId, USER, proposalId!);
    const after = await stored(campaignId);
    expect(after).not.toMatch(/Marla Ven\b|Holomere/);
    expect(after).toContain("Marla Venn's Warning");

    const [page] = await db
      .select({ content: worldPageRevisions.content })
      .from(worldPageRevisions)
      .innerJoin(worldPages, eq(worldPages.id, worldPageRevisions.pageId))
      .where(eq(worldPages.slug, "marla-venn"));
    // The old spelling stays another name, and no later session may give it
    // back to the page as its name.
    expect(page.content).toMatchObject({
      name: "Marla Venn",
      aliases: ["Marla Ven"],
      retired: ["Marla Ven"],
    });

    expect(await listSpellingFixes(campaignId)).toEqual([
      { wrong: "Marla Ven", right: "Marla Venn" },
      { wrong: "Holomere", right: "Hollowmere" },
    ]);
    expect(await listWorldCorrections(campaignId)).toEqual([
      'Spell "Marla Venn", not "Marla Ven"; "Hollowmere", not "Holomere".',
    ]);

    await undoWorldEdit(campaignId, applied.editId, USER);
    expect(await stored(campaignId)).toBe(before);
    expect(await listSpellingFixes(campaignId)).toEqual([]);
    expect(await listWorldCorrections(campaignId)).toEqual([]);
    const [{ count }] = await db.execute<{ count: number }>(
      sql`select count(*)::int as count from world_page_moments`,
    );
    expect(count).toBe(2);
  });

  it("refuses to rename a page onto a page already called the right spelling", async () => {
    const campaignId = await seed();
    const [hollowmere] = await db
      .insert(worldPages)
      .values({ campaignId, slug: "hollowmere", kind: "location", createdInSessionId: SESSION })
      .returning({ id: worldPages.id });
    const [holomere] = await db
      .insert(worldPages)
      .values({ campaignId, slug: "holomere", kind: "location", createdInSessionId: SESSION })
      .returning({ id: worldPages.id });
    await db.insert(worldPageRevisions).values([
      { pageId: hollowmere.id, sessionId: SESSION, content: content("Hollowmere", "", []) },
      { pageId: holomere.id, sessionId: SESSION, content: content("Holomere", "", []) },
    ]);

    const { preview } = await proposeWorldEdit(campaignId, USER, {
      summary: "Correct Hollowmere.",
      remember: null,
      changes: [{ op: "correctSpelling", wrong: "Holomere", right: "Hollowmere" }],
    });
    expect(preview.errors).toEqual([
      'Change 1 (correctSpelling): another page is already called "Hollowmere". Merge "Holomere" into it first, in the same proposal.',
    ]);

    const merged = await proposeWorldEdit(campaignId, USER, {
      summary: "Merge and correct Hollowmere.",
      remember: null,
      changes: [
        { op: "merge", page: "holomere", into: "hollowmere" },
        { op: "correctSpelling", wrong: "Holomere", right: "Hollowmere" },
      ],
    });
    expect(merged.preview.errors).toEqual([]);
  });

  it("counts the title of an older block recap as left", async () => {
    const campaignId = await seed();
    await db.insert(sessions).values({
      id: "s0-spelling",
      campaignId,
      title: "Old Marla Ven",
      channelId: "1",
      sessionDir: "/media/s0",
      status: "done",
      recap: "The party met a barkeep.",
      startedAt: new Date("2020-01-01T00:00:00Z"),
    });
    const { preview } = await proposeWorldEdit(campaignId, USER, edit);
    expect(preview.spelling[0].left).toEqual([{ place: "titles of those older recaps", count: 1 }]);
  });

  it("finds text with a curly apostrophe for a fix written with a straight one", async () => {
    const campaignId = await seed();
    const pages = await db
      .insert(worldPages)
      .values([
        { campaignId, slug: "captain-o-rusk", kind: "npc", createdInSessionId: SESSION },
        { campaignId, slug: "south-dock", kind: "location", createdInSessionId: SESSION },
      ])
      .returning({ id: worldPages.id, slug: worldPages.slug });
    const id = (slug: string) => pages.find((p) => p.slug === slug)!.id;
    await db.insert(worldPageRevisions).values([
      {
        pageId: id("captain-o-rusk"),
        sessionId: SESSION,
        content: content("Captain O'Rusk", "", []),
      },
      {
        pageId: id("south-dock"),
        sessionId: SESSION,
        content: content("South Dock", "Captain O\u2019Rusk docks here.", []),
      },
    ]);
    const { proposalId, preview } = await proposeWorldEdit(campaignId, USER, {
      summary: "Correct Captain O'Ruske.",
      remember: null,
      changes: [{ op: "correctSpelling", wrong: "O'Rusk", right: "O'Ruske" }],
    });
    expect(preview.errors).toEqual([]);
    expect(preview.spelling[0]).toMatchObject({ pages: 1, summaries: 1, left: [] });
    await applyWorldEditProposal(campaignId, USER, proposalId!);
    const [dock] = await db
      .select({ content: worldPageRevisions.content })
      .from(worldPageRevisions)
      .where(eq(worldPageRevisions.pageId, id("south-dock")));
    expect(dock.content.summary).toBe("Captain O\u2019Ruske docks here.");
  });

  it("shows the session's World changes, name corrections included, in the right spelling", async () => {
    const campaignId = await seed();
    const shown = async () =>
      correctSessionWorldChangesSpelling(
        await getSessionWorldChanges(SESSION),
        await listSpellingFixes(campaignId),
      );
    expect((await shown()).report).toEqual({
      possibleDuplicates: [
        { first: "Marla Ven", second: "North Pier", reason: "Both were heard near Holomere." },
      ],
      nameCorrections: [
        { heard: "Marla", canonical: "Marla Ven" },
        { heard: "Hollow Mere", canonical: "Holomere" },
        { heard: "Marla Venn", canonical: "Marla Ven" },
      ],
    });

    const { proposalId } = await proposeWorldEdit(campaignId, USER, edit);
    const applied = await applyWorldEditProposal(campaignId, USER, proposalId!);
    const after = await shown();
    // What was heard stays as heard; a correction the fix makes say nothing goes.
    expect(after.report).toEqual({
      possibleDuplicates: [
        { first: "Marla Venn", second: "North Pier", reason: "Both were heard near Hollowmere." },
      ],
      nameCorrections: [
        { heard: "Marla", canonical: "Marla Venn" },
        { heard: "Hollow Mere", canonical: "Hollowmere" },
      ],
    });
    expect(JSON.stringify(after.pages)).not.toMatch(/Marla Ven\b|Holomere/);
    const [kept] = await db
      .select({ report: worldUpdates.report })
      .from(worldUpdates)
      .where(eq(worldUpdates.sessionId, SESSION));
    expect(kept.report?.nameCorrections[0]).toEqual({ heard: "Marla", canonical: "Marla Ven" });

    await undoWorldEdit(campaignId, applied.editId, USER);
    expect((await shown()).report?.nameCorrections).toEqual([
      { heard: "Marla", canonical: "Marla Ven" },
      { heard: "Hollow Mere", canonical: "Holomere" },
      { heard: "Marla Venn", canonical: "Marla Ven" },
    ]);
  });
});

// The slug of every page in the campaign, by id, and where each old slug leads.
async function addresses(campaignId: string) {
  const [pages, redirects] = await Promise.all([
    db
      .select({ slug: worldPages.slug })
      .from(worldPages)
      .where(eq(worldPages.campaignId, campaignId))
      .orderBy(worldPages.slug),
    db
      .select({ slug: worldPageRedirects.slug, to: worldPages.slug })
      .from(worldPageRedirects)
      .innerJoin(worldPages, eq(worldPages.id, worldPageRedirects.pageId))
      .where(eq(worldPageRedirects.campaignId, campaignId))
      .orderBy(worldPageRedirects.slug),
  ]);
  return {
    pages: pages.map((page) => page.slug),
    redirects: Object.fromEntries(redirects.map((redirect) => [redirect.slug, redirect.to])),
  };
}

async function relatedOf(campaignId: string, slug: string): Promise<string[]> {
  const [row] = await db
    .select({ related: sql<string[]>`${worldPageRevisions.content}->'related'` })
    .from(worldPageRevisions)
    .innerJoin(worldPages, eq(worldPages.id, worldPageRevisions.pageId))
    .where(and(eq(worldPages.campaignId, campaignId), eq(worldPages.slug, slug)));
  return row.related;
}

async function apply(campaignId: string, change: WorldEdit) {
  const { proposalId, preview } = await proposeWorldEdit(campaignId, USER, change);
  expect(preview.errors).toEqual([]);
  const applied = await applyWorldEditProposal(campaignId, USER, proposalId!);
  return { ...applied, proposed: preview };
}

const rename = (page: string, name: string): WorldEdit => ({
  summary: `Rename ${page} to ${name}.`,
  remember: null,
  changes: [{ op: "rename", page, name, keepOldName: true }],
});

describe("a renamed page's address", () => {
  it("moves to the corrected spelling, the old one redirects, and undo moves it back", async () => {
    const campaignId = await seed();

    const { editId, proposed } = await apply(campaignId, edit);
    expect(proposed.pages.find((page) => page.name === "Marla Venn")).toMatchObject({
      slug: "marla-ven",
      newSlug: "marla-venn",
      rows: expect.arrayContaining([
        { label: "Address", removed: ["/world/marla-ven"], added: ["/world/marla-venn"] },
      ]),
    });
    expect(await addresses(campaignId)).toEqual({
      pages: ["marla-venn", "north-pier", "tidecors"],
      redirects: { "marla-ven": "marla-venn" },
    });
    expect(await findWorldRedirect(campaignId, "marla-ven")).toBe("marla-venn");
    // Links from other pages follow the page to its new address.
    expect(await relatedOf(campaignId, "north-pier")).toEqual(["marla-venn", "tidecors"]);
    expect((await getWorldPageHistory(campaignId, "marla-ven"))?.slug).toBe("marla-venn");

    await undoWorldEdit(campaignId, editId, USER);
    // The old address is the page's again, and the corrected one, which may
    // have been shared meanwhile, leads back to it.
    expect(await addresses(campaignId)).toEqual({
      pages: ["marla-ven", "north-pier", "tidecors"],
      redirects: { "marla-venn": "marla-ven" },
    });
    expect(await relatedOf(campaignId, "north-pier")).toEqual(["marla-ven", "tidecors"]);

    // Fixed again, the page takes the corrected address back from its own
    // redirect rather than a numbered one.
    await apply(campaignId, edit);
    expect(await addresses(campaignId)).toEqual({
      pages: ["marla-venn", "north-pier", "tidecors"],
      redirects: { "marla-ven": "marla-venn" },
    });
  });

  it("never takes another page's slug, or an old slug leading to another page", async () => {
    const campaignId = await seed();
    const [estate] = await db
      .insert(worldPages)
      .values({ campaignId, slug: "marla-venn", kind: "location", createdInSessionId: SESSION })
      .returning({ id: worldPages.id });
    await db.insert(worldPageRevisions).values({
      pageId: estate.id,
      sessionId: SESSION,
      content: content("The Venn Estate", "A manor.", []),
    });
    const tidecors = await db
      .select({ id: worldPages.id })
      .from(worldPages)
      .where(and(eq(worldPages.campaignId, campaignId), eq(worldPages.slug, "tidecors")));
    await db
      .insert(worldPageRedirects)
      .values({ campaignId, slug: "marla-venn-2", pageId: tidecors[0].id });

    const { proposed } = await apply(campaignId, edit);
    expect(proposed.pages.find((page) => page.name === "Marla Venn")).toMatchObject({
      newSlug: "marla-venn-3",
      slugTaken: "marla-venn",
    });
    expect(await addresses(campaignId)).toEqual({
      pages: ["marla-venn", "marla-venn-3", "north-pier", "tidecors"],
      redirects: { "marla-ven": "marla-venn-3", "marla-venn-2": "tidecors" },
    });
  });

  it("keeps every old slug leading to the page through later renames", async () => {
    const campaignId = await seed();
    await apply(campaignId, edit);
    const second = await apply(campaignId, rename("Marla Venn", "Marla Vennick"));
    expect(await addresses(campaignId)).toEqual({
      pages: ["marla-vennick", "north-pier", "tidecors"],
      redirects: { "marla-ven": "marla-vennick", "marla-venn": "marla-vennick" },
    });
    expect(await relatedOf(campaignId, "north-pier")).toEqual(["marla-vennick", "tidecors"]);

    await undoWorldEdit(campaignId, second.editId, USER);
    expect(await addresses(campaignId)).toEqual({
      pages: ["marla-venn", "north-pier", "tidecors"],
      redirects: { "marla-ven": "marla-venn", "marla-vennick": "marla-venn" },
    });

    // Renamed back to its first name, the page takes its first address back.
    await apply(campaignId, rename("Marla Venn", "Marla Ven"));
    expect(await addresses(campaignId)).toEqual({
      pages: ["marla-ven", "north-pier", "tidecors"],
      redirects: { "marla-venn": "marla-ven", "marla-vennick": "marla-ven" },
    });
  });

  it("keeps a merge's redirects on the page kept when a rename moves it", async () => {
    const campaignId = await seed();
    await apply(campaignId, {
      summary: "Merge the Tidecors into Marla Ven.",
      remember: null,
      changes: [{ op: "merge", page: "Tidecors", into: "Marla Ven" }],
    });
    await apply(campaignId, edit);
    expect(await addresses(campaignId)).toEqual({
      pages: ["marla-venn", "north-pier"],
      redirects: { "marla-ven": "marla-venn", tidecors: "marla-venn" },
    });
  });

  it("takes the slug of a duplicate the same edit merges in, and undo brings both back", async () => {
    const campaignId = await seed();
    const [duplicate] = await db
      .insert(worldPages)
      .values({ campaignId, slug: "marla-venn", kind: "npc", createdInSessionId: SESSION })
      .returning({ id: worldPages.id });
    await db.insert(worldPageRevisions).values({
      pageId: duplicate.id,
      sessionId: SESSION,
      content: content("Marla Venn", "The barkeep.", ["Marla Venn pours a fair drink."]),
    });
    const before = await addresses(campaignId);

    const { editId, proposed } = await apply(campaignId, {
      ...edit,
      changes: [{ op: "merge", page: "marla-venn", into: "marla-ven" }, edit.changes[0]],
    });
    const renamed = proposed.pages.find((page) => page.slug === "marla-ven");
    expect(renamed).toMatchObject({ newSlug: "marla-venn" });
    expect(renamed?.slugTaken).toBeUndefined();
    expect(await addresses(campaignId)).toEqual({
      pages: ["marla-venn", "north-pier", "tidecors"],
      redirects: { "marla-ven": "marla-venn" },
    });
    // The merge's own redirect, which the move replaced, is neither undone
    // nor put back.
    const [{ snapshot }] = await db
      .select({ snapshot: worldEdits.snapshot })
      .from(worldEdits)
      .where(eq(worldEdits.id, editId));
    const removed = (snapshot.removedRedirects ?? []).map((redirect) => redirect.id);
    expect(removed).toEqual([]);
    expect(snapshot.createdRedirectIds).toHaveLength(1);

    await undoWorldEdit(campaignId, editId, USER);
    expect(await addresses(campaignId)).toEqual(before);
  });

  it("takes a merged page's slug when renamed to its name in the same edit", async () => {
    const campaignId = await seed();
    await apply(campaignId, {
      summary: "Fold the Tidecors into Marla Ven and call her that.",
      remember: null,
      changes: [
        { op: "merge", page: "Tidecors", into: "Marla Ven" },
        { op: "rename", page: "Marla Ven", name: "Tidecors", keepOldName: true },
      ],
    });
    expect(await addresses(campaignId)).toEqual({
      pages: ["north-pier", "tidecors"],
      redirects: { "marla-ven": "tidecors" },
    });
  });

  it("lets a page left at a numbered slug take its name's slug once it is free", async () => {
    const campaignId = await seed();
    await db
      .update(worldPages)
      .set({ slug: "tidecors-2" })
      .where(and(eq(worldPages.campaignId, campaignId), eq(worldPages.slug, "tidecors")));
    await apply(campaignId, rename("Tidecors", "Tidecors"));
    expect(await addresses(campaignId)).toEqual({
      pages: ["marla-ven", "north-pier", "tidecors"],
      redirects: { "tidecors-2": "tidecors" },
    });
  });

  it("is scoped to its campaign", async () => {
    const campaignId = await seed();
    const other = await createCampaign();
    await db
      .insert(worldPages)
      .values([
        { campaignId: other, slug: "marla-venn", kind: "npc", createdInSessionId: SESSION },
      ]);

    await apply(campaignId, edit);
    expect((await addresses(campaignId)).pages).toContain("marla-venn");
    expect(await findWorldRedirect(other, "marla-ven")).toBeNull();
    expect(await addresses(other)).toEqual({ pages: ["marla-venn"], redirects: {} });
  });
});
