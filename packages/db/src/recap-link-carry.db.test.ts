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
const OTHER = "s2-carry";
const EARLIER = "s0-carry";

// Until another connection is waiting for a row lock in this database.
async function waitForLockWait() {
  for (let tries = 0; tries < 250; tries++) {
    const [row] = await db.execute<{ waiting: number }>(sql`
      select count(*)::int as waiting from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`);
    if (row!.waiting > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("nothing waited for the session lock");
}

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
      ["recap", "Marla Venn", 1, "marla-venn"],
      ["recap", "Hollowmere", 1, "hollowmere"],
      ["recap", "Marla Venn", 2, "marla-venn"],
      ["recap", "Captain Rusk", 1, "captain-rusk"],
      ["leftOff", "Hollowmere", 1, "hollowmere"],
      ["newFaces.0", "Marla Venn", 1, "marla-venn"],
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

  it("carries a late run's links onto a correction that landed while it ran", async () => {
    const { campaignId, links, id } = await seed();
    // The recap was never linked: the run starts on the old text, and the fix
    // lands before it finishes. A page it linked was removed meanwhile.
    const linking = await step(campaignId);
    await correct(campaignId);
    await db.delete(worldPageRevisions).where(eq(worldPageRevisions.pageId, id("captain-rusk")));
    await db.delete(worldPages).where(eq(worldPages.id, id("captain-rusk")));

    const outcome = await recordRecapLinks(
      campaignId,
      SESSION,
      linking.recapHash,
      linking.recapSections,
      links,
    );

    expect(await phrases()).toEqual([
      ["recap", "Marla Venn", 1, "marla-venn"],
      ["recap", "Hollowmere", 1, "hollowmere"],
      ["recap", "Marla Venn", 2, "marla-venn"],
      ["leftOff", "Hollowmere", 1, "hollowmere"],
      ["newFaces.0", "Marla Venn", 1, "marla-venn"],
    ]);
    expect(outcome).toBe("carried");
    // The links are exact, so the model has nothing left to do.
    expect((await nextRecapLinkStep(campaignId)).kind).toBe("finished");
  });

  it("keeps only a late run's links that still hold in a rewritten recap", async () => {
    const { campaignId, links } = await seed();
    const linking = await step(campaignId);
    // The recap is rewritten another way while the run is out: Holomere is
    // gone, and "Marla Ven" now appears three times, so the second of them
    // may be someone else's mention.
    const rewritten: RecapSections = {
      ...sections,
      recap:
        "Marla Ven met the party. Marla Ven, they learned, was not Marla Ven at all. She named Captain Rusk.",
      leftOff: "Leaving the docks.",
    };
    await db
      .update(sessions)
      .set({
        recapSections: {
          version: 1,
          sections: rewritten,
          stats: { durationSeconds: 60, speakers: [] },
        },
      })
      .where(eq(sessions.id, SESSION));

    const outcome = await recordRecapLinks(
      campaignId,
      SESSION,
      linking.recapHash,
      linking.recapSections,
      links,
    );

    expect(await phrases()).toEqual([
      ["recap", "Captain Rusk", 1, "captain-rusk"],
      ["newFaces.0", "Marla Ven", 1, "marla-ven"],
    ]);
    expect(outcome).toBe("rebased");
    // The current text is still linked by the model next.
    const next = await step(campaignId);
    expect(next.recapHash).not.toBe(linking.recapHash);
  });

  it("waits for a linking run that is committing, then carries its links", async () => {
    const { campaignId, links } = await seed();
    // The pages were last revised in an earlier session, so the correction
    // writes nothing that refers to this session before its recap.
    await db.insert(sessions).values({
      id: EARLIER,
      campaignId,
      title: "Before",
      channelId: "1",
      sessionDir: "/media/s0",
      status: "done",
      startedAt: new Date("2020-01-01T00:00:00Z"),
    });
    await db
      .update(worldPageRevisions)
      .set({ sessionId: EARLIER })
      .where(eq(worldPageRevisions.sessionId, SESSION));
    const { proposalId } = await proposeWorldEdit(campaignId, USER, fix);
    const linking = await step(campaignId);

    // A worker's recordRecapLinks holds the session while it writes; the
    // correction starts before it commits.
    let applying: Promise<unknown> | undefined;
    await db.transaction(async (tx) => {
      await tx.execute(sql`select id from sessions where id = ${SESSION} for update`);
      for (const [position, link] of links.entries()) {
        await tx.execute(sql`
          insert into world_recap_links (session_id, page_id, field, phrase, occurrence, position)
          values (${SESSION}, ${link.pageId}, ${link.field}, ${link.phrase}, ${link.occurrence}, ${position})`);
      }
      await tx.execute(sql`
        insert into world_recap_link_runs (session_id, campaign_id, recap_hash, status)
        values (${SESSION}, ${campaignId}, ${linking.recapHash}, 'done')`);
      applying = applyWorldEditProposal(campaignId, USER, proposalId!);
      await waitForLockWait();
    });
    await applying;

    expect(await phrases()).toEqual([
      ["recap", "Marla Venn", 1, "marla-venn"],
      ["recap", "Hollowmere", 1, "hollowmere"],
      ["recap", "Marla Venn", 2, "marla-venn"],
      ["recap", "Captain Rusk", 1, "captain-rusk"],
      ["leftOff", "Hollowmere", 1, "hollowmere"],
      ["newFaces.0", "Marla Venn", 1, "marla-venn"],
    ]);
  });

  it("carries the links of every recap a correction rewrites", async () => {
    const { campaignId, links, id } = await seed();
    const linking = await step(campaignId);
    await recordRecapLinks(campaignId, SESSION, linking.recapHash, linking.recapSections, links);
    const other: RecapSections = {
      ...sections,
      recap: "Back in Holomere.",
      leftOff: "",
      newFaces: [],
    };
    await db.insert(sessions).values({
      id: OTHER,
      campaignId,
      title: "Back again",
      channelId: "1",
      sessionDir: "/media/s2",
      status: "done",
      recapSections: { version: 1, sections: other, stats: { durationSeconds: 60, speakers: [] } },
      recap: renderRecapMarkdown(other),
    });
    await db.insert(worldUpdates).values({ sessionId: OTHER, campaignId, status: "done" });
    const second = await step(campaignId);
    expect(second.sessionId).toBe(OTHER);
    await recordRecapLinks(campaignId, OTHER, second.recapHash, second.recapSections, [
      {
        field: "recap",
        phrase: "Holomere",
        occurrence: 1,
        slug: "holomere",
        pageId: id("holomere"),
      },
    ]);

    await correct(campaignId);

    expect(await phrases()).toHaveLength(6);
    expect((await getSessionRecapLinks(OTHER)).map((link) => link.phrase)).toEqual(["Hollowmere"]);
    expect((await nextRecapLinkStep(campaignId)).kind).toBe("finished");
  });

  it("keeps links shown under a failed run, and links the corrected text again", async () => {
    const { campaignId, links } = await seed();
    const linking = await step(campaignId);
    await recordRecapLinks(campaignId, SESSION, linking.recapHash, linking.recapSections, links);
    // A later run of the same text failed; the links it had stay shown.
    await recordRecapLinkFailure(campaignId, SESSION, linking.recapHash, "model failed");
    expect(await phrases()).toHaveLength(6);

    await correct(campaignId);

    expect((await phrases()).map(([, phrase]) => phrase)).toContain("Marla Venn");
    expect(await phrases()).toHaveLength(6);
    expect((await step(campaignId)).sessionId).toBe(SESSION);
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
