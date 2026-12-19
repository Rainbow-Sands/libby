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
// Hard limits, whatever the browser sends: one message (after the records
// Libby read are cut, see trimToolOutputs) and the whole row. The newest
// exchange may pass ASK_LIBBY_MAX_BYTES, never these.
export const ASK_LIBBY_MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
export const ASK_LIBBY_HARD_MAX_BYTES = 4 * 1024 * 1024;
// The longest question the chat route accepts. CHAT_REPLIES.questionTooLong
// names it.
export const ASK_LIBBY_MAX_QUESTION_CHARS = 10_000;

// What a record Libby read becomes when its reply is too big to keep whole.
export const ASK_LIBBY_TRIMMED_OUTPUT =
  "This record was too long to keep with the conversation. Read it again if it is needed.";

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

type Part = { type?: unknown; state?: unknown; output?: unknown } | null;

function isToolPart(part: Part): boolean {
  return (
    typeof part?.type === "string" &&
    (part.type.startsWith("tool-") || part.type === "dynamic-tool")
  );
}

// A tool call that never finished: the answer was stopped, or the browser
// went away, while it ran. The model refuses a call with no result, so it is
// never kept.
function isIncompleteToolPart(part: Part): boolean {
  return (
    isToolPart(part) &&
    part?.state !== "output-available" &&
    part?.state !== "output-error" &&
    part?.state !== "output-denied"
  );
}

// An answer that failed before saying anything holds only step markers.
function hasContent(message: AskLibbyMessage): boolean {
  return message.parts.some((part) => (part as Part)?.type !== "step-start");
}

function byteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

// The user and assistant messages, without unfinished tool calls or answers
// left with nothing in them, starting with a question. Stored conversations
// pass through this when read, so one saved before it existed still works.
export function sanitizeAskLibbyMessages(messages: unknown[]): AskLibbyMessage[] {
  const kept = messages
    .filter(isMessage)
    .map((message) =>
      message.parts.some((part) => isIncompleteToolPart(part as Part))
        ? { ...message, parts: message.parts.filter((part) => !isIncompleteToolPart(part as Part)) }
        : message,
    )
    .filter(hasContent);
  const first = kept.findIndex((message) => message.role === "user");
  return first === -1 ? [] : kept.slice(first);
}

// A message over the per-message limit has the records Libby read cut, the
// biggest first, until it fits. Proposal cards keep their output, which
// holds the id the card applies.
function trimToolOutputs(message: AskLibbyMessage): AskLibbyMessage {
  let size = byteSize(message);
  if (size <= ASK_LIBBY_MAX_MESSAGE_BYTES) return message;
  const parts = [...message.parts];
  const readable = parts
    .map((part, index) => ({ part: part as Part, index }))
    .filter(
      ({ part }) =>
        isToolPart(part) &&
        part?.type !== "tool-proposeChanges" &&
        part?.state === "output-available",
    )
    .map(({ part, index }) => ({ index, size: byteSize(part?.output) }))
    .toSorted((a, b) => b.size - a.size);
  for (const { index, size: outputSize } of readable) {
    if (size <= ASK_LIBBY_MAX_MESSAGE_BYTES) break;
    parts[index] = { ...(parts[index] as object), output: ASK_LIBBY_TRIMMED_OUTPUT };
    size -= outputSize - byteSize(ASK_LIBBY_TRIMMED_OUTPUT);
  }
  return { ...message, parts };
}

// The newest messages that fit the caps, starting with a question, so a
// restored conversation never opens on half an exchange. The newest exchange
// is kept even when it alone is over ASK_LIBBY_MAX_BYTES, but a message over
// ASK_LIBBY_MAX_MESSAGE_BYTES (once its records are cut) is dropped, and
// nothing is kept past ASK_LIBBY_HARD_MAX_BYTES.
export function capAskLibbyConversation(messages: unknown[]): AskLibbyMessage[] {
  let kept = sanitizeAskLibbyMessages(messages)
    .map(trimToolOutputs)
    .filter((message) => byteSize(message) <= ASK_LIBBY_MAX_MESSAGE_BYTES)
    .slice(-ASK_LIBBY_MAX_MESSAGES);
  const sizes = kept.map(byteSize);
  let total = sizes.reduce((sum, size) => sum + size, 0);
  let start = 0;
  const lastQuestion = kept.findLastIndex((message) => message.role === "user");
  while (total > ASK_LIBBY_MAX_BYTES && start < lastQuestion) total -= sizes[start++]!;
  while (total > ASK_LIBBY_HARD_MAX_BYTES && start < kept.length) total -= sizes[start++]!;
  kept = kept.slice(start);
  const first = kept.findIndex((message) => message.role === "user");
  return first === -1 ? [] : kept.slice(first);
}

// The stored conversation with what a tab sends. The tab's messages win, and
// stored ones it does not have are kept: an answer saved when another tab, or
// this one before a reload, went away, or an exchange made in another tab. So
// no tab's save loses another's. Each answer stays with its own question: the
// two are merged as exchanges (a question and the answers after it), an
// exchange the tab lacks goes after the stored exchange before it, and an
// answer the tab lacks goes after the stored answer before it in its exchange.
// So a question saved after a reload never comes between an earlier question
// and the stopped answer to it that is saved later.
export function mergeAskLibbyConversation(
  stored: AskLibbyMessage[],
  incoming: AskLibbyMessage[],
): AskLibbyMessage[] {
  const sent = new Set(incoming.map((message) => message.id));
  return mergeInOrder(
    exchangesOf(stored),
    exchangesOf(incoming),
    (exchange) => exchange.key,
    (kept, extra) => ({
      key: kept.key,
      question: kept.question,
      answers: mergeInOrder(
        extra.answers,
        kept.answers,
        (answer) => answer.id,
        (answer) => answer,
        sent,
      ),
    }),
  ).flatMap((exchange) =>
    exchange.question ? [exchange.question, ...exchange.answers] : exchange.answers,
  );
}

interface Exchange {
  // The question's id, or "" for answers before any question.
  key: string;
  question: AskLibbyMessage | null;
  answers: AskLibbyMessage[];
}

function exchangesOf(messages: AskLibbyMessage[]): Exchange[] {
  const exchanges: Exchange[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      exchanges.push({ key: message.id, question: message, answers: [] });
    } else {
      if (exchanges.length === 0) exchanges.push({ key: "", question: null, answers: [] });
      exchanges.at(-1)!.answers.push(message);
    }
  }
  return exchanges;
}

// The tab's items in its order, each joined with the stored item of the same
// key, and stored items it lacks after the stored item before them. Items
// whose key is in `elsewhere` are already kept in another place.
function mergeInOrder<Item>(
  stored: Item[],
  incoming: Item[],
  keyOf: (item: Item) => string,
  join: (kept: Item, extra: Item) => Item,
  elsewhere: Set<string> = new Set(),
): Item[] {
  const merged = [...incoming];
  let after = -1;
  for (const item of stored) {
    const at = merged.findIndex((kept) => keyOf(kept) === keyOf(item));
    if (at !== -1) {
      merged[at] = join(merged[at]!, item);
      after = at;
    } else if (!elsewhere.has(keyOf(item))) {
      merged.splice(after + 1, 0, item);
      after += 1;
    }
  }
  return merged;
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
  // Which conversation this is. A new one gets a new id, and saves made for
  // an older one are refused (saveAskLibbyConversation). Null until the
  // person first asks.
  conversationId: string | null;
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
      conversationId: askLibbyConversations.conversationId,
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
  if (!row) return { conversationId: null, messages: [], proposals: {}, updatedAt: null };

  // A conversation saved before unfinished tool calls were dropped on save
  // still opens, and can still be added to.
  const messages = sanitizeAskLibbyMessages(row.messages);
  const proposals = await getAskLibbyProposalStatuses(
    campaignId,
    userId,
    askLibbyProposalIds(messages),
  );
  return { conversationId: row.conversationId, messages, proposals, updatedAt: row.updatedAt };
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

// Whether the pane sent a conversation id the database can hold.
export function isAskLibbyConversationId(value: unknown): value is string {
  return typeof value === "string" && isUuid(value);
}

// Saves what a tab sends of the person's conversation, merged with what is
// stored (mergeAskLibbyConversation) and capped, and returns what was kept.
// Returns null, saving nothing, when the stored conversation is another one
// (the person started a new conversation since this tab's began, here or in
// another tab, or another tab's first question started one just before this
// tab's), or when they can no longer open the campaign. The membership
// row is locked first, so a removal in progress either waits for this save
// and then deletes it, or has already happened; the conversation row is
// locked so two saves merge one after the other.
export async function saveAskLibbyConversation(
  campaignId: string,
  userId: string,
  conversationId: string,
  messages: unknown[],
): Promise<AskLibbyMessage[] | null> {
  if (!isUuid(conversationId)) return null;
  return db.transaction(async (tx) => {
    const [state] = await tx.execute<{
      member: boolean;
      admin: boolean;
      conversation_id: string | null;
      messages: AskLibbyMessage[] | null;
    }>(sql`
      with member as (
        select 1 from ${campaignMembers}
        where ${campaignMembers.campaignId} = ${campaignId}
          and ${campaignMembers.userId} = ${userId}
        for share
      ),
      saved as (
        select conversation_id, messages from ${askLibbyConversations}
        where ${askLibbyConversations.campaignId} = ${campaignId}
          and ${askLibbyConversations.userId} = ${userId}
        for update
      )
      select
        exists (select 1 from member) as member,
        exists (select 1 from ${users} where ${users.id} = ${userId} and ${users.isAdmin}) as admin,
        (select conversation_id from saved) as conversation_id,
        (select messages from saved) as messages
    `);
    if (!state || (!state.member && !state.admin)) return null;
    if (state.conversation_id !== null && state.conversation_id !== conversationId) return null;
    const kept = capAskLibbyConversation(
      mergeAskLibbyConversation(
        sanitizeAskLibbyMessages(state.messages ?? []),
        messages.filter(isMessage),
      ),
    );
    // The id is checked again here: when no row was stored yet, another
    // tab's first save may have made one since (it had picked another id),
    // and that is another conversation, so nothing is saved over it.
    const written = await tx
      .insert(askLibbyConversations)
      .values({ campaignId, userId, conversationId, messages: kept })
      .onConflictDoUpdate({
        target: [askLibbyConversations.campaignId, askLibbyConversations.userId],
        set: { messages: kept, updatedAt: sql`now()` },
        setWhere: sql`${askLibbyConversations.conversationId} = excluded.conversation_id`,
      })
      .returning({ conversationId: askLibbyConversations.conversationId });
    return written.length ? kept : null;
  });
}

// Starts a new conversation with the id the pane chose for it. The old one's
// messages are gone, and a save still on its way for it (an answer stopped by
// starting over) is refused, since its id no longer matches. Only someone who
// can open the campaign gets a row. Proposals already made stay held until
// they expire, as they would if the pane were simply closed.
export async function clearAskLibbyConversation(
  campaignId: string,
  userId: string,
  conversationId: string,
): Promise<void> {
  if (!isUuid(conversationId)) throw new Error("A conversation id must be a UUID.");
  await db.execute(sql`
    with member as (
      select 1 from ${campaignMembers}
      where ${campaignMembers.campaignId} = ${campaignId}
        and ${campaignMembers.userId} = ${userId}
      for share
    )
    insert into ${askLibbyConversations} (campaign_id, user_id, conversation_id, messages)
    select ${campaignId}::uuid, ${userId}, ${conversationId}::uuid, '[]'::jsonb
    where exists (select 1 from member)
      or exists (select 1 from ${users} where ${users.id} = ${userId} and ${users.isAdmin})
    on conflict (campaign_id, user_id)
    do update set
      conversation_id = excluded.conversation_id,
      messages = '[]'::jsonb,
      updated_at = now()
  `);
}
