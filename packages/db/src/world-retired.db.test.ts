import { sql } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { db } from "./client.ts";
import { getWorldState } from "./world-store.ts";
import {
  applyEdit,
  campaign,
  noRecap,
  page,
  record,
  session,
  update,
} from "./testing/world-fixtures.ts";
import type { WorldUpdate } from "./world.ts";

// Pages a person respelled or renamed before pages kept the names they moved
// away from (`retired`) have none stored. The world update reads those names
// from the edits themselves, so a later session still can't name the page
// back.

// Makes the campaign's edits look as they did before this change: no
// `retired` on any revision, and, when asked, no page records on the edits
// (edits made before page history kept them).
async function forgetRetired(campaignId: string, records: "kept" | "dropped") {
  await db.execute(sql`
    update world_page_revisions r set content = r.content - 'retired'
    from world_pages p where p.id = r.page_id and p.campaign_id = ${campaignId}`);
  if (records === "dropped") {
    await db.execute(sql`update world_edits set pages = null where campaign_id = ${campaignId}`);
  }
  const state = await getWorldState(campaignId);
  expect(state.every((each) => each.content.retired === undefined)).toBe(true);
}

async function backward(
  campaignId: string,
  slug: string,
  now: string,
  earlier: string,
): Promise<string> {
  const later = await session(campaignId, 1);
  const entry = page(earlier, "npc", slug, ["Was seen at the docks."], "Seen at the docks.");
  const correction: WorldUpdate = {
    ...update([entry]),
    nameCorrections: [{ heard: now, canonical: earlier }],
  };
  expect(await record(campaignId, later, correction, noRecap)).toBe("recorded");
  const state = await getWorldState(campaignId);
  return state.find((each) => each.content.facts.some((fact) => fact.sessionId === later))!.content
    .name;
}

describe("a page corrected before retired names were kept", () => {
  for (const records of ["kept", "dropped"] as const) {
    test(`keeps a spelling fix's name (page records ${records})`, async () => {
      const campaignId = await campaign();
      const first = await session(campaignId, 3);
      await record(
        campaignId,
        first,
        update([page("Magister Fen", "npc", null, ["Keeps the archive."], "An archivist.")]),
        noRecap,
      );
      await applyEdit(campaignId, {
        summary: "Spell Magister Venn.",
        remember: null,
        changes: [{ op: "correctSpelling", wrong: "Magister Fen", right: "Magister Venn" }],
      });
      await forgetRetired(campaignId, records);

      expect(await backward(campaignId, "magister-venn", "Magister Venn", "Magister Fen")).toBe(
        "Magister Venn",
      );
    });

    test(`keeps a rename that kept the old name (page records ${records})`, async () => {
      const campaignId = await campaign();
      const first = await session(campaignId, 3);
      await record(
        campaignId,
        first,
        update([page("Hooded Figure", "npc", null, ["Watched the party."], "A watcher.")]),
        noRecap,
      );
      await applyEdit(campaignId, {
        summary: "Name the figure.",
        remember: null,
        changes: [{ op: "rename", page: "Hooded Figure", name: "Marla Venn", keepOldName: true }],
      });
      await forgetRetired(campaignId, records);

      expect(await backward(campaignId, "marla-venn", "Marla Venn", "Hooded Figure")).toBe(
        "Marla Venn",
      );
    });
  }

  test("a later fix the other way wins", async () => {
    const campaignId = await campaign();
    const first = await session(campaignId, 3);
    await record(
      campaignId,
      first,
      update([page("Magister Fen", "npc", null, ["Keeps the archive."], "An archivist.")]),
      noRecap,
    );
    await applyEdit(campaignId, {
      summary: "Spell Magister Venn.",
      remember: null,
      changes: [{ op: "correctSpelling", wrong: "Magister Fen", right: "Magister Venn" }],
    });
    // A later fix back to the first spelling retires the second one.
    await applyEdit(campaignId, {
      summary: "Spell Magister Fen after all.",
      remember: null,
      changes: [{ op: "correctSpelling", wrong: "Magister Venn", right: "Magister Fen" }],
    });
    await forgetRetired(campaignId, "kept");

    expect(await backward(campaignId, "magister-fen", "Magister Fen", "Magister Venn")).toBe(
      "Magister Fen",
    );
  });
});
