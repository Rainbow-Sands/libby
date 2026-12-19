import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  ASK_LIBBY_MAX_MESSAGE_BYTES,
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
const CONVERSATION = randomUUID();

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

// Resolves once `count` other connections are waiting on a lock.
async function lockWaiters(count: number): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const [row] = await db.execute<{ waiting: number }>(sql`
      select count(*)::int as waiting from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `);
    if (row!.waiting >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`never saw ${count} connections waiting on a lock`);
}

describe("an Ask Libby conversation", () => {
  it("is empty until something is said", async () => {
    const campaignId = await createCampaign();
    const userId = await createUser();
    expect(await getAskLibbyConversation(campaignId, userId)).toEqual({
      conversationId: null,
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
    await saveAskLibbyConversation(campaignId, userId, CONVERSATION, conversation());
    const longer = [
      ...conversation(),
      { id: "q1", role: "user" as const, parts: [{ type: "text", text: "And Gorm?" }] },
    ];
    await saveAskLibbyConversation(campaignId, userId, CONVERSATION, longer);

    expect((await getAskLibbyConversation(campaignId, userId)).messages).toEqual(longer);
    expect((await getAskLibbyConversation(otherCampaign, userId)).messages).toEqual([]);
    expect((await getAskLibbyConversation(campaignId, otherUser)).messages).toEqual([]);

    const next = randomUUID();
    await clearAskLibbyConversation(campaignId, userId, next);
    expect(await getAskLibbyConversation(campaignId, userId)).toMatchObject({
      conversationId: next,
      messages: [],
    });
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
      CONVERSATION,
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
    await saveAskLibbyConversation(campaignId, userId, CONVERSATION, conversation(applied, stale));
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
    await saveAskLibbyConversation(campaignId, owner, CONVERSATION, conversation());

    expect((await getAskLibbyConversation(campaignId, owner)).messages).toEqual(conversation());
    for (const reader of [dm, player, admin]) {
      expect(await getAskLibbyConversation(campaignId, reader)).toEqual({
        conversationId: null,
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
    await saveAskLibbyConversation(campaignId, outsider, CONVERSATION, conversation());
    await saveAskLibbyConversation(campaignId, admin, CONVERSATION, conversation());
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
      await saveAskLibbyConversation(campaignId, userId, CONVERSATION, conversation());
    }
    await saveAskLibbyConversation(otherCampaign, removed, CONVERSATION, conversation());

    expect(await removeCampaignMember(campaignId, removed)).toBe(true);
    const left = (rows: { campaignId: string; userId: string }[]) =>
      rows
        .map((row) => `${row.campaignId === campaignId ? "here" : "other"}:${row.userId}`)
        .toSorted();
    expect(left(await savedRows())).toEqual([`here:${dm}`, `here:${stays}`, `other:${removed}`]);

    // An answer that was still streaming ends after the removal.
    await saveAskLibbyConversation(campaignId, removed, CONVERSATION, conversation());
    expect(left(await savedRows())).toEqual([`here:${dm}`, `here:${stays}`, `other:${removed}`]);
  });

  it("is kept when removing someone fails, as for the DM", async () => {
    const campaignId = await createCampaign();
    const dm = await createUser("1001");
    await join(campaignId, dm, "dm");
    await saveAskLibbyConversation(campaignId, dm, CONVERSATION, conversation());
    expect(await removeCampaignMember(campaignId, dm)).toBe(false);
    expect(await savedRows()).toEqual([{ campaignId, userId: dm }]);
  });

  it("is deleted with its campaign, leaving other campaigns' conversations", async () => {
    const campaignId = await createCampaign();
    const otherCampaign = await createCampaign();
    const userId = await createUser();
    await join(campaignId, userId);
    await join(otherCampaign, userId);
    await saveAskLibbyConversation(campaignId, userId, CONVERSATION, conversation());
    await saveAskLibbyConversation(otherCampaign, userId, CONVERSATION, conversation());

    await db.delete(campaignMembers).where(eq(campaignMembers.campaignId, campaignId));
    await db.delete(campaigns).where(eq(campaigns.id, campaignId));
    expect(await savedRows()).toEqual([{ campaignId: otherCampaign, userId }]);
  });

  it("is deleted with its owner", async () => {
    const campaignId = await createCampaign();
    const admin = await createUser("1001", true);
    await saveAskLibbyConversation(campaignId, admin, CONVERSATION, conversation());
    await db.delete(users).where(eq(users.id, admin));
    expect(await savedRows()).toEqual([]);
  });
});

async function member() {
  const campaignId = await createCampaign();
  const userId = await createUser();
  await join(campaignId, userId);
  return { campaignId, userId };
}

const question = (id: string): AskLibbyMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text: `Question ${id}` }],
});
const answer = (id: string): AskLibbyMessage => ({
  id,
  role: "assistant",
  parts: [{ type: "text", text: `Answer ${id}` }],
});
// An answer stopped while Libby was reading a session.
const stopped = (id: string): AskLibbyMessage => ({
  id,
  role: "assistant",
  parts: [
    { type: "step-start" },
    { type: "text", text: "Let me check." },
    { type: "tool-readSession", toolCallId: "c1", state: "input-available", input: {} },
  ],
});

describe("saving an Ask Libby conversation", () => {
  it("never keeps a tool call that didn't finish, and a row saved with one still opens", async () => {
    const { campaignId, userId } = await member();
    const saved = await saveAskLibbyConversation(campaignId, userId, CONVERSATION, [
      question("q0"),
      stopped("a0"),
    ]);
    expect(saved![1]!.parts).toEqual([
      { type: "step-start" },
      { type: "text", text: "Let me check." },
    ]);

    // A row saved before this fix, holding the unfinished call.
    await db
      .update(askLibbyConversations)
      .set({ messages: [question("q0"), stopped("a0")] })
      .where(eq(askLibbyConversations.userId, userId));
    const restored = await getAskLibbyConversation(campaignId, userId);
    expect(JSON.stringify(restored.messages)).not.toContain("input-available");

    // The pane sends back what it was given, and the stored row is fixed.
    const next = await saveAskLibbyConversation(campaignId, userId, CONVERSATION, [
      ...restored.messages,
      question("q1"),
    ]);
    expect(next!.map((message) => message.id)).toEqual(["q0", "a0", "q1"]);
    const [row] = await db.select().from(askLibbyConversations);
    expect(JSON.stringify(row!.messages)).not.toContain("input-available");
  });

  it("refuses a save for a conversation started over since, so clearing wins", async () => {
    const { campaignId, userId } = await member();
    await saveAskLibbyConversation(campaignId, userId, CONVERSATION, [question("q0")]);
    const next = randomUUID();
    await clearAskLibbyConversation(campaignId, userId, next);

    // The stopped answer's save arrives after the clear.
    expect(
      await saveAskLibbyConversation(campaignId, userId, CONVERSATION, [
        question("q0"),
        answer("a0"),
      ]),
    ).toBeNull();
    expect(await getAskLibbyConversation(campaignId, userId)).toMatchObject({
      conversationId: next,
      messages: [],
    });

    await saveAskLibbyConversation(campaignId, userId, next, [question("q1")]);
    expect((await getAskLibbyConversation(campaignId, userId)).messages).toEqual([question("q1")]);
  });

  it("clears before any save, so a save already on its way can't create the old one", async () => {
    const { campaignId, userId } = await member();
    const next = randomUUID();
    await clearAskLibbyConversation(campaignId, userId, next);
    expect(
      await saveAskLibbyConversation(campaignId, userId, CONVERSATION, [question("q0")]),
    ).toBeNull();
  });

  it("gives no row to someone who can't open the campaign when they clear", async () => {
    const campaignId = await createCampaign();
    const outsider = await createUser();
    await clearAskLibbyConversation(campaignId, outsider, randomUUID());
    expect(await savedRows()).toEqual([]);
  });

  it("keeps an exchange from another tab when an older tab saves", async () => {
    const { campaignId, userId } = await member();
    // Both tabs opened on [q0, a0]; tab A asks q1, then tab B asks q2.
    await saveAskLibbyConversation(campaignId, userId, CONVERSATION, [
      question("q0"),
      answer("a0"),
    ]);
    await saveAskLibbyConversation(campaignId, userId, CONVERSATION, [
      question("q0"),
      answer("a0"),
      question("q1"),
      answer("a1"),
    ]);
    const kept = await saveAskLibbyConversation(campaignId, userId, CONVERSATION, [
      question("q0"),
      answer("a0"),
      question("q2"),
    ]);
    expect(kept!.map((message) => message.id)).toEqual(["q0", "a0", "q1", "a1", "q2"]);
  });

  it("keeps an answer saved as the page reloaded when the reloaded page asks again", async () => {
    const { campaignId, userId } = await member();
    await saveAskLibbyConversation(campaignId, userId, CONVERSATION, [question("q0")]);
    // The reloaded page read [q0] before the cancelled answer's save landed.
    await saveAskLibbyConversation(campaignId, userId, CONVERSATION, [
      question("q0"),
      answer("a0"),
    ]);
    const kept = await saveAskLibbyConversation(campaignId, userId, CONVERSATION, [
      question("q0"),
      question("q1"),
    ]);
    expect(kept!.map((message) => message.id)).toEqual(["q0", "a0", "q1"]);
  });

  it("refuses a tab's first save when another tab's first save got in first", async () => {
    const { campaignId, userId } = await member();
    const [first, second] = [randomUUID(), randomUUID()];
    // Both tabs opened before anything was saved, so each picked its own id.
    // Tab A's first question is being saved when tab B's arrives.
    const { save } = await db.transaction(async (tx) => {
      await tx
        .insert(askLibbyConversations)
        .values({ campaignId, userId, conversationId: first, messages: [question("qA")] });
      const saving = saveAskLibbyConversation(campaignId, userId, second, [question("qB")]);
      await lockWaiters(1);
      // Wrapped, so the transaction commits before the save is awaited.
      return { save: saving };
    });
    expect(await save).toBeNull();
    expect(await getAskLibbyConversation(campaignId, userId)).toMatchObject({
      conversationId: first,
      messages: [question("qA")],
    });

    // Tab A's answer is still saved.
    await saveAskLibbyConversation(campaignId, userId, first, [question("qA"), answer("aA")]);
    expect((await getAskLibbyConversation(campaignId, userId)).messages).toEqual([
      question("qA"),
      answer("aA"),
    ]);
  });

  it("keeps a stopped answer with its question when the reloaded page asked first", async () => {
    const { campaignId, userId } = await member();
    await saveAskLibbyConversation(campaignId, userId, CONVERSATION, [question("q0")]);
    // The page reloaded mid-answer, and its next question was saved before the
    // stopped answer's save.
    await saveAskLibbyConversation(campaignId, userId, CONVERSATION, [
      question("q0"),
      question("q1"),
    ]);
    const kept = await saveAskLibbyConversation(campaignId, userId, CONVERSATION, [
      question("q0"),
      stopped("a0"),
    ]);
    expect(kept!.map((message) => message.id)).toEqual(["q0", "a0", "q1"]);
  });

  it("never stores a message past the hard limit", async () => {
    const { campaignId, userId } = await member();
    const huge: AskLibbyMessage = {
      id: "q0",
      role: "user",
      parts: [{ type: "text", text: "x".repeat(ASK_LIBBY_MAX_MESSAGE_BYTES + 1) }],
    };
    expect(await saveAskLibbyConversation(campaignId, userId, CONVERSATION, [huge])).toEqual([]);
    const [row] = await db.select().from(askLibbyConversations);
    expect(row!.messages).toEqual([]);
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
