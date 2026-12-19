// Pure rules for answering questions in Discord, kept apart from discord.js so
// they can be tested without a gateway connection.

export interface TriggerMessage {
  authorId: string;
  authorIsBot: boolean;
  // Raw content, with mentions still in <@id> form.
  content: string;
  // The message this one replies to with Discord's reply feature, if any.
  repliedTo: RepliedMessage | null;
}

export interface RepliedMessage {
  authorId: string;
  // Whether that message is itself a Discord reply. Libby sends her Ask Libby
  // answers, and nothing else, as replies: reminders, session links, voice
  // notices and slash command responses are plain messages. So a bot message
  // that is a reply is one of her answers, and that holds across restarts
  // without keeping any record of them.
  isReply: boolean;
}

export type AskTrigger = "mention" | "reply";

function mentionPattern(botId: string): RegExp {
  return new RegExp(`<@!?${botId}>`, "g");
}

// Libby answers only when someone means to talk to her: an explicit mention of
// the bot user, or a reply to one of her Ask Libby answers. A reply to her
// other messages ("can't make it" to a reminder, "thanks!" to a recap link)
// isn't a question. @everyone, @here, role mentions and her name in plain text
// don't count, and bots (her included) are never answered.
export function askTrigger(message: TriggerMessage, botId: string): AskTrigger | null {
  if (message.authorIsBot || message.authorId === botId) return null;
  if (mentionPattern(botId).test(message.content)) return "mention";
  if (message.repliedTo?.authorId === botId && message.repliedTo.isReply) return "reply";
  return null;
}

// The question without the mention that asked for Libby.
export function stripBotMention(content: string, botId: string): string {
  return content
    .replace(mentionPattern(botId), " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export interface ChainMessage {
  authorId: string;
  authorName: string;
  // The text, with the bot mention removed and other mentions made readable.
  text: string;
}

export interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
}

// A reply chain, oldest first, as a model conversation. Libby's messages are
// her turns; everyone else's are named, since several people may join in.
// Consecutive messages from one side are merged, so a long answer sent in
// parts reads as one turn.
export function chainToConversation(chain: ChainMessage[], botId: string): ConversationMessage[] {
  const conversation: ConversationMessage[] = [];
  for (const message of chain) {
    if (!message.text) continue;
    const role = message.authorId === botId ? "assistant" : "user";
    const content = role === "user" ? `${message.authorName}: ${message.text}` : message.text;
    const last = conversation.at(-1);
    if (last?.role === role) {
      last.content += role === "assistant" ? `\n\n${content}` : `\n${content}`;
    } else {
      conversation.push({ role, content });
    }
  }
  // A conversation must start with the person; drop leading answers whose
  // question is out of reach.
  while (conversation[0]?.role === "assistant") conversation.shift();
  return conversation;
}

export interface CampaignChoice {
  id: string;
  name: string;
  reminderChannelId: string | null;
  canAccess: boolean;
}

export type CampaignPick<T extends CampaignChoice> =
  | { kind: "none" }
  | { kind: "campaign"; campaign: T }
  | { kind: "ambiguous"; campaigns: T[] };

// Which linked campaign a question in a channel is about. A server usually has
// one. With several, the campaign whose reminders post in this channel (or the
// thread's parent) wins, then the only one the asker belongs to.
export function pickCampaign<T extends CampaignChoice>(
  campaigns: T[],
  channelIds: (string | null)[],
): CampaignPick<T> {
  if (campaigns.length === 0) return { kind: "none" };
  if (campaigns.length === 1) return { kind: "campaign", campaign: campaigns[0]! };
  const here = campaigns.filter(
    (campaign) => campaign.reminderChannelId && channelIds.includes(campaign.reminderChannelId),
  );
  if (here.length === 1) return { kind: "campaign", campaign: here[0]! };
  const candidates = here.length ? here : campaigns;
  const theirs = candidates.filter((campaign) => campaign.canAccess);
  if (theirs.length === 1) return { kind: "campaign", campaign: theirs[0]! };
  return { kind: "ambiguous", campaigns: theirs.length ? theirs : candidates };
}

export const DISCORD_MESSAGE_LIMIT = 2000;
const MAX_PARTS = 4;
const TRIMMED_NOTE =
  "\n\n*…that's all that fits on this page. Find me in Ask Libby on the web for the rest.*";

// Splits an answer into messages within Discord's limit, at paragraph, line,
// then word breaks. A code block split across messages is closed and reopened.
// Past a few messages the answer is cut short with a note.
export function splitReply(text: string, limit = DISCORD_MESSAGE_LIMIT): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  // Room to close and reopen a code fence.
  const room = limit - 8;
  while (rest.length > 0) {
    if (parts.length === MAX_PARTS - 1 && rest.length > limit) {
      const keep = limit - TRIMMED_NOTE.length - 8;
      const cut = breakAt(rest, keep);
      let part = rest.slice(0, cut).trimEnd();
      if (openFence(part)) part += "\n```";
      parts.push(part + TRIMMED_NOTE);
      return parts;
    }
    if (rest.length <= limit) {
      parts.push(rest);
      break;
    }
    const cut = breakAt(rest, room);
    let part = rest.slice(0, cut).trimEnd();
    rest = rest.slice(cut).trimStart();
    const fence = openFence(part);
    if (fence !== null) {
      part += "\n```";
      rest = `\`\`\`${fence}\n${rest}`;
    }
    parts.push(part);
  }
  return parts;
}

function breakAt(text: string, max: number): number {
  const window = text.slice(0, max);
  for (const separator of ["\n\n", "\n", " "]) {
    const index = window.lastIndexOf(separator);
    if (index > max / 2) return index + separator.length;
  }
  return max;
}

// The language of a code fence left open at the end of text, or null.
function openFence(text: string): string | null {
  let open: string | null = null;
  for (const match of text.matchAll(/^```(\S*)/gm)) {
    open = open === null ? (match[1] ?? "") : null;
  }
  return open;
}
