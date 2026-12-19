import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import {
  getSessionRecapLinks,
  nextRecapLinkStep,
  recordRecapLinkFailure,
  recordRecapLinks,
  type StoredRecapLink,
} from "./recap-link-store.ts";
import { sessions, users, worldPageRevisions, worldPages, worldUpdates } from "./schema.ts";
import { renderRecapMarkdown, type RecapSections } from "./session-notes.ts";
import { createCampaign } from "./testing/fixtures.ts";
import { applyWorldEditProposal, proposeWorldEdit, undoWorldEdit } from "./world-edit-store.ts";
import type { WorldEdit } from "./world-edits.ts";
import type { WorldPageContent } from "./world.ts";

// Recap links through a spelling fix: the fix carries them over at once, undo
// puts them back, and a linking run that finishes after the recap changed
// keeps the links that still hold instead of being thrown away.

const USER = "200000000000000002";
const SESSION = "s1-carry";

const sections: RecapSections = {
  recap: "Marla Ven met the party in Holomere. Marla Ven named Captain Rusk.",
  leftOff: "Leaving Holomere for good.",
  openThreads: [],
  loot: [],
  epicMoments: [],
  newFaces: [{ name: "Marla Ven", kind: "npc" }],
  rulings: [],
};

function content(name: string): WorldPageContent {
  return {
    version: 1,
    name,
    aliases: [],
    references: [],
    status: null,
    summary: `${name}.`,
    facts: [],
    holder: null,
    related: [],
  };
}

async function seed() {
  const campaignId = await createCampaign();
  await db.insert(users).values({ id: USER, username: "Lyra" });
  await db.insert(sessions).values({
    id: SESSION,
    campaignId,
    title: "At the docks",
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
      { campaignId, slug: "holomere", kind: "location", createdInSessionId: SESSION },
      { campaignId, slug: "captain-rusk", kind: "npc", createdInSessionId: SESSION },
    ])
    .returning({ id: worldPages.id, slug: worldPages.slug });
  const id = (slug: string) => pages.find((p) => p.slug === slug)!.id;
  await db.insert(worldPageRevisions).values([
    { pageId: id("marla-ven"), sessionId: SESSION, content: content("Marla Ven") },
    { pageId: id("holomere"), sessionId: SESSION, content: content("Holomere") },
    { pageId: id("captain-rusk"), sessionId: SESSION, content: content("Captain Rusk") },
  ]);
  await db.insert(worldUpdates).values({ sessionId: SESSION, campaignId, status: "done" });
  const link = (slug: string, field: string, phrase: string, occurrence = 1): StoredRecapLink => ({
    field,
    phrase,
    occurrence,
    slug,
    pageId: id(slug),
  });
  const links = [
    link("marla-ven", "recap", "Marla Ven"),
    link("holomere", "recap", "Holomere"),
    link("marla-ven", "recap", "Marla Ven", 2),
    link("captain-rusk", "recap", "Captain Rusk"),
    link("holomere", "leftOff", "Holomere"),
    link("marla-ven", "newFaces.0", "Marla Ven"),
  ];
  return { campaignId, links, id };
}

async function step(campaignId: string) {
  const next = await nextRecapLinkStep(campaignId);
  if (next.kind !== "next") throw new Error("expected a recap to link");
  return next;
}

const fix: WorldEdit = {
  summary: "Correct Marla Venn and Hollowmere.",
  remember: null,
  changes: [
    { op: "correctSpelling", wrong: "Marla Ven", right: "Marla Venn" },
    { op: "correctSpelling", wrong: "Holomere", right: "Hollowmere" },
  ],
};

async function correct(campaignId: string) {
  const { proposalId, preview } = await proposeWorldEdit(campaignId, USER, fix);
  expect(preview.errors).toEqual([]);
  return applyWorldEditProposal(campaignId, USER, proposalId!);
}

const phrases = async () =>
  (await getSessionRecapLinks(SESSION)).map((link) => [
    link.field,
    link.phrase,
    link.occurrence,
    link.slug,
  ]);

describe("recap links and a spelling fix", () => {
  it("carry over to the new spelling at once, and undo puts them back", async () => {
    const { campaignId, links } = await seed();
    const linking = await step(campaignId);
    await recordRecapLinks(campaignId, SESSION, linking.recapHash, linking.recapSections, links);
    const before = await phrases();
    expect(before).toHaveLength(6);

    const applied = await correct(campaignId);

    expect(await phrases()).toEqual([
      ["recap", "Marla Venn", 1, "marla-ven"],
      ["recap", "Hollowmere", 1, "holomere"],
      ["recap", "Marla Venn", 2, "marla-ven"],
      ["recap", "Captain Rusk", 1, "captain-rusk"],
      ["leftOff", "Hollowmere", 1, "holomere"],
      ["newFaces.0", "Marla Venn", 1, "marla-ven"],
    ]);
    // The mention sentences read the new spelling too.
    const sentences = await db.execute<{ sentence: unknown }>(
      sql`select sentence from world_recap_links where session_id = ${SESSION} order by position`,
    );
    expect(JSON.stringify([...sentences])).not.toMatch(/Marla Ven\b|Holomere/);
    // Nothing is left for the linking model to do.
    expect((await nextRecapLinkStep(campaignId)).kind).toBe("finished");

    await undoWorldEdit(campaignId, applied.editId, USER);
    expect(await phrases()).toEqual(before);
    expect((await nextRecapLinkStep(campaignId)).kind).toBe("finished");
  });

  it("keeps a late run's links that still hold in the corrected recap", async () => {
    const { campaignId, links, id } = await seed();
    // The run starts on the old text, and the fix lands before it finishes.
    const linking = await step(campaignId);
    await correct(campaignId);
    await db.delete(worldPageRevisions).where(eq(worldPageRevisions.pageId, id("captain-rusk")));
    await db.delete(worldPages).where(eq(worldPages.id, id("captain-rusk")));

    const outcome = await recordRecapLinks(
      campaignId,
      SESSION,
      linking.recapHash,
      linking.recapSections,
      [
        ...links,
        {
          field: "recap",
          phrase: "party",
          occurrence: 1,
          slug: "holomere",
          pageId: id("holomere"),
        },
      ],
    );

    // "Marla Ven" and "Holomere" are gone from the text, and Captain Rusk's
    // page was removed; "party" still occurs once.
    expect(await phrases()).toEqual([["recap", "party", 1, "holomere"]]);
    expect(outcome).toBe("rebased");
    // The current text is still linked by the model next.
    const next = await step(campaignId);
    expect(next.recapHash).not.toBe(linking.recapHash);
    expect(next.recapSections.recap).toContain("Marla Venn");
  });

  it("leaves carried links alone when a late run or failure finishes after the fix", async () => {
    const { campaignId, links } = await seed();
    const first = await step(campaignId);
    await recordRecapLinks(campaignId, SESSION, first.recapHash, first.recapSections, links);
    // Another run of the same text was still going when the fix landed.
    await correct(campaignId);
    const carried = await phrases();

    expect(carried).toHaveLength(6);

    const outcome = await recordRecapLinks(
      campaignId,
      SESSION,
      first.recapHash,
      first.recapSections,
      [],
    );
    await recordRecapLinkFailure(campaignId, SESSION, first.recapHash, "late failure");
    expect(await phrases()).toEqual(carried);
    expect(outcome).toBe("kept");
  });
});
