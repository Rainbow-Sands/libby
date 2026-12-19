import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "./client.ts";
import {
  askLibbyConversations,
  campaignMembers,
  users,
  worldEditProposals,
  worldEdits,
} from "./schema.ts";
import { WORLD_EDIT_PROPOSAL_TTL_SECONDS } from "./world-edits.ts";

// One message of an Ask Libby conversation, in the AI SDK's UI message shape.
// The database package does not depend on the SDK, so parts stay opaque here.
export interface AskLibbyMessage {
  id: string;
  role: "user" | "assistant";
  parts: unknown[];
  metadata?: unknown;
}

// How much of a conversation is kept. Every kept message is sent back to the
// model with the next question, and a transcript Libby read is stored with the
// reply that read it, so the cap bounds both the row and the prompt.
export const ASK_LIBBY_MAX_MESSAGES = 40;
export const ASK_LIBBY_MAX_BYTES = 512 * 1024;

function isMessage(value: unknown): value is AskLibbyMessage {
  const message = value as Partial<AskLibbyMessage> | null;
  return (
    typeof message === "object" &&
    message !== null &&
    typeof message.id === "string" &&
    (message.role === "user" || message.role === "assistant") &&
    Array.isArray(message.parts)
  );
}

// An answer that failed before saying anything holds only step markers.
function hasContent(message: AskLibbyMessage): boolean {
  return message.parts.some((part) => (part as { type?: unknown } | null)?.type !== "step-start");
}

// The newest messages that fit the caps, starting with a question, so a
// restored conversation never opens on half an exchange. The newest exchange
// is kept even when it alone is over the byte cap. Anything that is not a
// user or assistant message, and an answer with nothing in it, is dropped.
export function capAskLibbyConversation(messages: unknown[]): AskLibbyMessage[] {
  let kept = messages.filter(isMessage).filter(hasContent).slice(-ASK_LIBBY_MAX_MESSAGES);
  const sizes = kept.map((message) => Buffer.byteLength(JSON.stringify(message)));
  let total = sizes.reduce((sum, size) => sum + size, 0);
  let start = 0;
  const lastQuestion = kept.findLastIndex((message) => message.role === "user");
  while (total > ASK_LIBBY_MAX_BYTES && start < lastQuestion) total -= sizes[start++]!;
  kept = kept.slice(start);
  const first = kept.findIndex((message) => message.role === "user");
  return first === -1 ? [] : kept.slice(first);
}

// The held proposals a conversation's cards show, by the id the card applies.
// Messages come from the browser too, so anything else is skipped.
export function askLibbyProposalIds(messages: unknown[]): string[] {
  const ids = new Set<string>();
  for (const message of messages.filter(isMessage)) {
    for (const part of message.parts) {
      const id = proposalIdOf(part);
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

function proposalIdOf(part: unknown): string | null {
  const tool = part as {
    type?: unknown;
    state?: unknown;
    output?: { proposalId?: unknown };
  } | null;
  return tool?.type === "tool-proposeChanges" &&
    tool.state === "output-available" &&
    typeof tool.output?.proposalId === "string"
    ? tool.output.proposalId
    : null;
}

// A copy of the messages with each proposal card's output carrying where its
// proposal stands now, so the model is told what was applied since, rather
// than that every earlier proposal still awaits review.
export function withAskLibbyProposalStatuses<Message>(
  messages: Message[],
  statuses: Record<string, AskLibbyProposalStatus>,
): Message[] {
  return messages.map((message) => {
    if (!isMessage(message)) return message;
    let changed = false;
    const parts = message.parts.map((part) => {
      const id = proposalIdOf(part);
      const status = id ? statuses[id] : undefined;
      if (!status) return part;
      changed = true;
      const tool = part as { output: Record<string, unknown> };
      return { ...tool, output: { ...tool.output, status } };
    });
    return changed ? { ...message, parts } : message;
  });
}

// Where a restored proposal card stands: still open to apply, applied (with
// the edit to undo, unless it was undone), or closed because it expired, was
// cancelled or was never this person's to apply.
export type AskLibbyProposalStatus =
  | { state: "open" }
  | { state: "applied"; editId: string | null; undone: boolean }
  | { state: "closed" };

export interface AskLibbyConversation {
  messages: AskLibbyMessage[];
  proposals: Record<string, AskLibbyProposalStatus>;
  updatedAt: Date | null;
}

export async function getAskLibbyConversation(
  campaignId: string,
  userId: string,
): Promise<AskLibbyConversation> {
  const [row] = await db
    .select({
      messages: askLibbyConversations.messages,
      updatedAt: askLibbyConversations.updatedAt,
    })
    .from(askLibbyConversations)
    .where(
      and(
        eq(askLibbyConversations.campaignId, campaignId),
        eq(askLibbyConversations.userId, userId),
      ),
    );
  if (!row) return { messages: [], proposals: {}, updatedAt: null };

  const proposals = await getAskLibbyProposalStatuses(
    campaignId,
    userId,
    askLibbyProposalIds(row.messages),
  );
  return { messages: row.messages, proposals, updatedAt: row.updatedAt };
}

// Where each of these proposals stands for this person in this campaign.
export async function getAskLibbyProposalStatuses(
  campaignId: string,
  userId: string,
  ids: string[],
): Promise<Record<string, AskLibbyProposalStatus>> {
  const uuids = ids.filter(isUuid);
  // Scoped to the person and campaign, so a stored card can only ever report
  // on proposals made to them.
  const held = uuids.length
    ? await db
        .select({
          id: worldEditProposals.id,
          applied: sql<boolean>`${worldEditProposals.appliedAt} is not null`,
          expired: sql<boolean>`${worldEditProposals.createdAt} <= now() - make_interval(secs => ${WORLD_EDIT_PROPOSAL_TTL_SECONDS})`,
          editId: worldEditProposals.appliedEditId,
          undone: sql<boolean>`${worldEdits.undoneAt} is not null`,
        })
        .from(worldEditProposals)
        .leftJoin(worldEdits, eq(worldEdits.id, worldEditProposals.appliedEditId))
        .where(
          and(
            inArray(worldEditProposals.id, uuids),
            eq(worldEditProposals.campaignId, campaignId),
            eq(worldEditProposals.userId, userId),
          ),
        )
    : [];
  const byId = new Map(held.map((proposal) => [proposal.id, proposal]));
  return Object.fromEntries(
    ids.map((id): [string, AskLibbyProposalStatus] => {
      const proposal = byId.get(id);
      if (proposal?.applied) {
        return [id, { state: "applied", editId: proposal.editId, undone: proposal.undone }];
      }
      return [id, proposal && !proposal.expired ? { state: "open" } : { state: "closed" }];
    }),
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value: string): boolean {
  return UUID.test(value);
}

// Replaces the person's conversation with the newest messages that fit, while
// they can still open the campaign. An answer still streaming when the DM
// removes them is not saved: the membership row is locked, so the removal
// either waits for this save and then deletes it, or has already happened.
export async function saveAskLibbyConversation(
  campaignId: string,
  userId: string,
  messages: unknown[],
): Promise<void> {
  const kept = capAskLibbyConversation(messages);
  if (!kept.length) return clearAskLibbyConversation(campaignId, userId);
  // One statement: the membership row is locked FOR SHARE, so a removal in
  // progress is waited for and then seen as gone.
  await db.execute(sql`
    with member as (
      select 1 from ${campaignMembers}
      where ${campaignMembers.campaignId} = ${campaignId}
        and ${campaignMembers.userId} = ${userId}
      for share
    )
    insert into ${askLibbyConversations} (campaign_id, user_id, messages)
    select ${campaignId}::uuid, ${userId}, ${JSON.stringify(kept)}::jsonb
    where exists (select 1 from member)
      or exists (select 1 from ${users} where ${users.id} = ${userId} and ${users.isAdmin})
    on conflict (campaign_id, user_id)
    do update set messages = excluded.messages, updated_at = now()
  `);
}

// Starts a new conversation. Proposals already made stay held until they
// expire, as they would if the pane were simply closed.
export async function clearAskLibbyConversation(campaignId: string, userId: string): Promise<void> {
  await db
    .delete(askLibbyConversations)
    .where(
      and(
        eq(askLibbyConversations.campaignId, campaignId),
        eq(askLibbyConversations.userId, userId),
      ),
    );
}
