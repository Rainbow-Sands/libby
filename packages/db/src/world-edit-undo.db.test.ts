import { beforeEach, describe, expect, test } from "vitest";
import { db } from "./client.ts";
import { sessions, users } from "./schema.ts";
import { createCampaign } from "./testing/fixtures.ts";
import {
  applyWorldEditProposal,
  getUndoableWorldEditId,
  proposeWorldEdit,
  undoWorldEdit,
  WorldEditError,
} from "./world-edit-store.ts";
import type { WorldEdit } from "./world-edits.ts";
import {
  findWorldRedirect,
  getWorldPage,
  getWorldSummary,
  recordWorldUpdate,
  worldVersion,
} from "./world-store.ts";
import type { WorldUpdate } from "./world.ts";

// Page history offers Undo on getUndoableWorldEditId's edit, and undoes it
// through undoWorldEdit like the Ask Libby card, so the two must agree.

let campaignId: string;

beforeEach(async () => {
  campaignId = await createCampaign();
  await db.insert(users).values([
    { id: "u-lyra", username: "Lyra Player" },
    { id: "u-thorin", username: "Thorin DM" },
  ]);
  await db.insert(sessions).values(
    ["s1", "s2"].map((id, index) => ({
      id,
      campaignId,
      channelId: "channel-1",
      sessionDir: `/media/${id}`,
      status: "done" as const,
      startedAt: new Date(Date.now() - (2 - index) * 60 * 60 * 1000),
    })),
  );
});

async function recordSession(sessionId: string, ...names: string[]) {
  const update: WorldUpdate = {
    pages: names.map((name) => ({
      page: null,
      name,
      kind: "npc" as const,
      aliases: [],
      references: [],
      status: null,
      questStatus: null,
      newFacts: [{ text: `${name} was there.`, at: null }],
      supersededFacts: [],
      holder: null,
      holderGone: false,
      nameRevealed: false,
      related: [],
      openThreads: [],
      newFaces: [],
      summary: `${name} drinks at the inn in Holomere.`,
    })),
    possibleDuplicates: [],
    nameCorrections: [],
    epicMoments: [],
  };
  const recap = { epicMoments: [], openThreads: [], newFaces: [] };
  const version = await worldVersion(db, campaignId);
  expect(await recordWorldUpdate(campaignId, sessionId, update, recap, [], version)).toBe(
    "recorded",
  );
}

async function applyEdit(edit: WorldEdit, userId = "u-lyra"): Promise<string> {
  const { proposalId, preview } = await proposeWorldEdit(campaignId, userId, edit);
  expect(preview.errors).toEqual([]);
  return (await applyWorldEditProposal(campaignId, userId, proposalId!)).editId;
}

const addFact = (text: string): WorldEdit => ({
  summary: text,
  remember: null,
  changes: [{ op: "addFact", page: "Marla Ven", text }],
});

describe("the edit page history can undo", () => {
  test("is none before any edit", async () => {
    await recordSession("s1", "Marla Ven");
    expect(await getUndoableWorldEditId(campaignId)).toBeNull();
  });

  test("is the newest edit that still stands, and each undo hands it to the one before", async () => {
    await recordSession("s1", "Marla Ven");
    const first = await applyEdit(addFact("Keeps the cellar keys."));
    expect(await getUndoableWorldEditId(campaignId)).toBe(first);
    const second = await applyEdit(addFact("Owes Rusk money."), "u-thorin");
    expect(await getUndoableWorldEditId(campaignId)).toBe(second);

    // Anyone in the campaign may undo it, not only the person who applied it.
    await undoWorldEdit(campaignId, second, "u-lyra");
    expect(await getUndoableWorldEditId(campaignId)).toBe(first);
    await undoWorldEdit(campaignId, first, "u-lyra");
    expect(await getUndoableWorldEditId(campaignId)).toBeNull();
  });

  test("is none once a world update has written since, which undo refuses too", async () => {
    await recordSession("s1", "Marla Ven");
    const editId = await applyEdit(addFact("Keeps the cellar keys."));
    await recordSession("s2", "Captain Rusk");

    expect(await getUndoableWorldEditId(campaignId)).toBeNull();
    await expect(undoWorldEdit(campaignId, editId, "u-lyra")).rejects.toBeInstanceOf(
      WorldEditError,
    );
  });

  test("includes a spelling fix, which undo puts back exactly", async () => {
    await recordSession("s1", "Marla Ven");
    const before = await getWorldSummary(campaignId);
    const editId = await applyEdit({
      summary: "Correct the spelling.",
      remember: null,
      changes: [
        { op: "correctSpelling", wrong: "Marla Ven", right: "Marla Venn" },
        { op: "correctSpelling", wrong: "Holomere", right: "Hollowmere" },
      ],
    });
    const fixed = await getWorldSummary(campaignId);
    expect(fixed.map((page) => page.content.name)).toEqual(["Marla Venn"]);

    expect(await getUndoableWorldEditId(campaignId)).toBe(editId);
    await undoWorldEdit(campaignId, editId, "u-thorin");
    expect(await getWorldSummary(campaignId)).toEqual(before);
    expect(await getUndoableWorldEditId(campaignId)).toBeNull();
  });

  test("is only ever this campaign's", async () => {
    await recordSession("s1", "Marla Ven");
    await applyEdit(addFact("Keeps the cellar keys."));
    expect(await getUndoableWorldEditId(await createCampaign())).toBeNull();
  });

  test("names a split's new page, which undo deletes, and the page it came from", async () => {
    await recordSession("s1", "Marla Ven");
    const split: WorldEdit = {
      summary: "Gorm is his own person.",
      remember: null,
      changes: [
        {
          op: "split",
          page: "Marla Ven",
          name: "Gorm",
          kind: "npc",
          facts: [],
          aliases: [],
          summary: "Gorm.",
        },
      ],
    };
    const editId = await applyEdit(split);
    expect(await undoWorldEdit(campaignId, editId, "u-thorin")).toEqual({
      removedPages: [{ slug: "gorm", source: "marla-ven" }],
    });
    expect(await getWorldPage(campaignId, "gorm", null)).toBeNull();
    expect(await findWorldRedirect(campaignId, "gorm")).toBeNull();
  });

  test("names no page when the edit created none", async () => {
    await recordSession("s1", "Marla Ven");
    const editId = await applyEdit(addFact("Keeps the cellar keys."));
    expect(await undoWorldEdit(campaignId, editId, "u-lyra")).toEqual({ removedPages: [] });
  });
});
