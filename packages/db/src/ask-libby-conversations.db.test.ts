import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  clearAskLibbyConversation,
  getAskLibbyConversation,
  saveAskLibbyConversation,
  type AskLibbyMessage,
} from "./ask-libby-conversations.ts";
import { removeCampaignMember } from "./campaigns.ts";
import { db } from "./client.ts";
import {
  askLibbyConversations,
  campaignMembers,
  campaigns,
  users,
  worldEditProposals,
  worldEdits,
} from "./schema.ts";
import { createCampaign } from "./testing/fixtures.ts";
import { cancelWorldEditProposal, purgeExpiredWorldEditProposals } from "./world-edit-store.ts";
import type { WorldEdit } from "./world-edits.ts";

const EDIT: WorldEdit = { summary: "Spell Bramble right", remember: null, changes: [] };

async function createUser(id = "1001", isAdmin = false): Promise<string> {
  await db.insert(users).values({ id, username: `user-${id}`, isAdmin });
  return id;
}

async function join(campaignId: string, userId: string, role: "dm" | "player" = "player") {
  await db
    .insert(campaignMembers)
    .values({ campaignId, userId, role, characterName: role === "dm" ? null : "Bramble" });
}

async function savedRows() {
  return db
    .select({ campaignId: askLibbyConversations.campaignId, userId: askLibbyConversations.userId })
    .from(askLibbyConversations);
}

async function hold(campaignId: string, userId: string, ageHours = 0): Promise<string> {
  const [row] = await db
    .insert(worldEditProposals)
    .values({
      campaignId,
      userId,
      edit: EDIT,
      createdAt: sql`now() - make_interval(hours => ${ageHours})`,
    })
    .returning({ id: worldEditProposals.id });
  return row!.id;
}

async function apply(campaignId: string, userId: string, proposalId: string, undone = false) {
  const [edit] = await db
    .insert(worldEdits)
    .values({
      campaignId,
      userId,
      summary: EDIT.summary,
      changes: [],
      snapshot: {
        pages: [],
        revisions: [],
        moments: [],
        avatars: [],
        links: [],
        createdPageIds: [],
        worldUpdatedAt: null,
      },
      ...(undone ? { undoneAt: new Date(), undoneByUserId: userId } : {}),
    })
    .returning({ id: worldEdits.id });
  await db
    .update(worldEditProposals)
    .set({ appliedEditId: edit!.id, appliedAt: sql`now()` })
    .where(eq(worldEditProposals.id, proposalId));
  return edit!.id;
}

function card(proposalId: string) {
  return {
    type: "tool-proposeChanges",
    toolCallId: randomUUID(),
    state: "output-available",
    input: EDIT,
    output: { proposalId },
  };
}

function conversation(...proposalIds: string[]): AskLibbyMessage[] {
  return [
    { id: "q0", role: "user", parts: [{ type: "text", text: "Bramble is spelled wrong" }] },
    {
      id: "a0",
      role: "assistant",
      parts: [{ type: "text", text: "Here is what I would change." }, ...proposalIds.map(card)],
    },
  ];
}

describe("an Ask Libby conversation", () => {
  it("is empty until something is said", async () => {
    const campaignId = await createCampaign();
    const userId = await createUser();
    expect(await getAskLibbyConversation(campaignId, userId)).toEqual({
      messages: [],
      proposals: {},
      updatedAt: null,
    });
  });

  it("is kept per person and campaign, replaced on each save, and cleared", async () => {
    const campaignId = await createCampaign();
    const otherCampaign = await createCampaign();
    const userId = await createUser();
    const otherUser = await createUser("1002");
    await join(campaignId, userId);
    await join(otherCampaign, userId);
    await join(campaignId, otherUser);
    await saveAskLibbyConversation(campaignId, userId, conversation());
    const longer = [
      ...conversation(),
      { id: "q1", role: "user" as const, parts: [{ type: "text", text: "And Gorm?" }] },
    ];
    await saveAskLibbyConversation(campaignId, userId, longer);

    expect((await getAskLibbyConversation(campaignId, userId)).messages).toEqual(longer);
    expect((await getAskLibbyConversation(otherCampaign, userId)).messages).toEqual([]);
    expect((await getAskLibbyConversation(campaignId, otherUser)).messages).toEqual([]);

    await clearAskLibbyConversation(campaignId, userId);
    expect((await getAskLibbyConversation(campaignId, userId)).messages).toEqual([]);
    expect(await db.select().from(askLibbyConversations)).toEqual([]);
  });

  it("reports where each restored proposal card stands", async () => {
    const campaignId = await createCampaign();
    const userId = await createUser();
    const otherUser = await createUser("1002");
    const open = await hold(campaignId, userId);
    const applied = await hold(campaignId, userId);
    const appliedEdit = await apply(campaignId, userId, applied);
    const undone = await hold(campaignId, userId);
    const undoneEdit = await apply(campaignId, userId, undone, true);
    const expired = await hold(campaignId, userId, 25);
    const cancelled = await hold(campaignId, userId);
    await cancelWorldEditProposal(campaignId, userId, cancelled);
    const someoneElses = await hold(campaignId, otherUser);
    await join(campaignId, userId);

    await saveAskLibbyConversation(
      campaignId,
      userId,
      conversation(open, applied, undone, expired, cancelled, someoneElses, "not-a-uuid"),
    );
    expect((await getAskLibbyConversation(campaignId, userId)).proposals).toEqual({
      [open]: { state: "open" },
      [applied]: { state: "applied", editId: appliedEdit, undone: false },
      [undone]: { state: "applied", editId: undoneEdit, undone: true },
      [expired]: { state: "closed" },
      [cancelled]: { state: "closed" },
      [someoneElses]: { state: "closed" },
      "not-a-uuid": { state: "closed" },
    });
  });

  it("still shows an applied proposal as applied after unapplied ones are purged", async () => {
    const campaignId = await createCampaign();
    const userId = await createUser();
    const applied = await hold(campaignId, userId, 48);
    const editId = await apply(campaignId, userId, applied);
    const stale = await hold(campaignId, userId, 48);
    await purgeExpiredWorldEditProposals(db);

    const left = await db.select({ id: worldEditProposals.id }).from(worldEditProposals);
    expect(left).toEqual([{ id: applied }]);
    await join(campaignId, userId);
    await saveAskLibbyConversation(campaignId, userId, conversation(applied, stale));
    expect((await getAskLibbyConversation(campaignId, userId)).proposals).toEqual({
      [applied]: { state: "applied", editId, undone: false },
      [stale]: { state: "closed" },
    });
  });
});

describe("who can see and keep an Ask Libby conversation", () => {
  it("is read only by its owner: not the DM, another player or a site admin", async () => {
    const campaignId = await createCampaign();
    const owner = await createUser("1001");
    const dm = await createUser("1002");
    const player = await createUser("1003");
    const admin = await createUser("1004", true);
    await join(campaignId, dm, "dm");
    await join(campaignId, owner);
    await join(campaignId, player);
    await saveAskLibbyConversation(campaignId, owner, conversation());

    expect((await getAskLibbyConversation(campaignId, owner)).messages).toEqual(conversation());
    for (const reader of [dm, player, admin]) {
      expect(await getAskLibbyConversation(campaignId, reader)).toEqual({
        messages: [],
        proposals: {},
        updatedAt: null,
      });
    }
  });

  it("is kept for a site admin outside the campaign, but not for anyone else outside it", async () => {
    const campaignId = await createCampaign();
    const outsider = await createUser("1001");
    const admin = await createUser("1002", true);
    await saveAskLibbyConversation(campaignId, outsider, conversation());
    await saveAskLibbyConversation(campaignId, admin, conversation());
    expect(await savedRows()).toEqual([{ campaignId, userId: admin }]);
  });

  it("is deleted when the player is removed, and not saved again by a late answer", async () => {
    const campaignId = await createCampaign();
    const otherCampaign = await createCampaign();
    const dm = await createUser("1001");
    const removed = await createUser("1002");
    const stays = await createUser("1003");
    await join(campaignId, dm, "dm");
    await join(campaignId, removed);
    await join(campaignId, stays);
    await join(otherCampaign, removed);
    for (const userId of [dm, removed, stays]) {
      await saveAskLibbyConversation(campaignId, userId, conversation());
    }
    await saveAskLibbyConversation(otherCampaign, removed, conversation());

    expect(await removeCampaignMember(campaignId, removed)).toBe(true);
    const left = (rows: { campaignId: string; userId: string }[]) =>
      rows
        .map((row) => `${row.campaignId === campaignId ? "here" : "other"}:${row.userId}`)
        .toSorted();
    expect(left(await savedRows())).toEqual([`here:${dm}`, `here:${stays}`, `other:${removed}`]);

    // An answer that was still streaming ends after the removal.
    await saveAskLibbyConversation(campaignId, removed, conversation());
    expect(left(await savedRows())).toEqual([`here:${dm}`, `here:${stays}`, `other:${removed}`]);
  });

  it("is kept when removing someone fails, as for the DM", async () => {
    const campaignId = await createCampaign();
    const dm = await createUser("1001");
    await join(campaignId, dm, "dm");
    await saveAskLibbyConversation(campaignId, dm, conversation());
    expect(await removeCampaignMember(campaignId, dm)).toBe(false);
    expect(await savedRows()).toEqual([{ campaignId, userId: dm }]);
  });

  it("is deleted with its campaign, leaving other campaigns' conversations", async () => {
    const campaignId = await createCampaign();
    const otherCampaign = await createCampaign();
    const userId = await createUser();
    await join(campaignId, userId);
    await join(otherCampaign, userId);
    await saveAskLibbyConversation(campaignId, userId, conversation());
    await saveAskLibbyConversation(otherCampaign, userId, conversation());

    await db.delete(campaignMembers).where(eq(campaignMembers.campaignId, campaignId));
    await db.delete(campaigns).where(eq(campaigns.id, campaignId));
    expect(await savedRows()).toEqual([{ campaignId: otherCampaign, userId }]);
  });

  it("is deleted with its owner", async () => {
    const campaignId = await createCampaign();
    const admin = await createUser("1001", true);
    await saveAskLibbyConversation(campaignId, admin, conversation());
    await db.delete(users).where(eq(users.id, admin));
    expect(await savedRows()).toEqual([]);
  });
});

describe("cancelling a proposal", () => {
  it("only removes the person's own unapplied proposal", async () => {
    const campaignId = await createCampaign();
    const userId = await createUser();
    const otherUser = await createUser("1002");
    const applied = await hold(campaignId, userId);
    await apply(campaignId, userId, applied);
    const theirs = await hold(campaignId, otherUser);
    await cancelWorldEditProposal(campaignId, userId, applied);
    await cancelWorldEditProposal(campaignId, userId, theirs);
    const left = await db.select({ id: worldEditProposals.id }).from(worldEditProposals);
    expect(left.map((row) => row.id).toSorted()).toEqual([applied, theirs].toSorted());
  });
});
