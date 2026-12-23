import { cleanContent, type Message } from "discord.js";
import {
  getCampaignDmState,
  getGuildChatCampaigns,
  isAskAnswer,
  recordAskAnswers,
} from "@rainbot/db";
import { answerCampaignQuestion } from "@rainbot/worker/chat";
import { WEB_URL } from "../env.ts";
import {
  askTrigger,
  chainToConversation,
  pickCampaign,
  splitReply,
  stripBotMention,
  type ChainMessage,
} from "./rules.ts";

// How many earlier messages of a reply chain Libby reads.
const CHAIN_DEPTH = 10;
// Discord shows "typing…" for about 10 seconds per call.
const TYPING_INTERVAL_MS = 8000;

export const CLOSED_REPLY = `My reference desk is closed right now, so I can't look that up. I can still record your sessions, and every page is on the shelf at ${WEB_URL}.`;

// Answers a message that mentions Libby or replies to one of her answers, the way the web
// app's Ask Libby pane does: same model, prompt and campaign material, but
// without proposing wiki fixes.
//
// While `closed`, because something it needs isn't set up, she only says so.
export async function handleAskMessage(
  message: Message,
  { closed = false }: { closed?: boolean } = {},
): Promise<void> {
  const bot = message.client.user;
  if (!message.inGuild() || !bot) return;
  const repliedToId = message.reference?.messageId;
  const repliedToAuthorId = message.mentions.repliedUser?.id;
  const trigger = await askTrigger(
    {
      authorId: message.author.id,
      authorIsBot: message.author.bot || message.system || Boolean(message.webhookId),
      content: message.content,
      repliedTo:
        repliedToId && repliedToAuthorId
          ? { messageId: repliedToId, authorId: repliedToAuthorId }
          : null,
    },
    bot.id,
    isAskAnswer,
  ).catch((error: unknown) => {
    console.error("[ask] couldn't tell whether a message asks Libby:", error);
    return null;
  });
  if (!trigger || !message.channel.isSendable()) return;
  const channel = message.channel;

  if (closed) {
    await reply(message, CLOSED_REPLY).catch((error: unknown) =>
      console.error("[ask] could not say that Ask Libby is off:", error),
    );
    return;
  }

  let typing: NodeJS.Timeout | undefined;
  try {
    const campaigns = await getGuildChatCampaigns(message.guildId, message.author.id);
    const pick = pickCampaign(campaigns, [
      message.channelId,
      channel.isThread() ? channel.parentId : null,
    ]);
    if (pick.kind === "none") {
      await reply(
        message,
        `No campaign's shelf is linked to this server yet, so I don't know whose tales to look through. Its DM can link one with \`/link-campaign\` after creating it at ${WEB_URL}.`,
      );
      return;
    }
    if (pick.kind === "ambiguous") {
      const names = pick.campaigns.map((campaign) => `**${campaign.name}**`).join(", ");
      await reply(
        message,
        `Several campaigns share this server (${names}), and I can't tell which shelf you mean. Ask me in a campaign's reminder channel (its DM sets one with \`/reminder\`), or find me in Ask Libby at ${WEB_URL}.`,
      );
      return;
    }
    const { campaign } = pick;
    if (!campaign.canAccess) {
      await reply(
        message,
        `I keep the records of **${campaign.name}** for its members only. Ask its DM for the invite link, then sign in at ${WEB_URL} and I'll gladly help.`,
      );
      return;
    }

    // Without active billing the campaign stays readable and still records, but
    // answers cost AI time the DM's subscription pays for.
    const dmState = await getCampaignDmState(campaign.id);
    if (!dmState.canRun) {
      await reply(
        message,
        `My reference desk for **${campaign.name}** is closed until this campaign has an active subscription. I can still record your sessions, and every page is on the shelf at ${WEB_URL}/campaigns/${campaign.id}.`,
      );
      return;
    }

    const chain = await readChain(message, bot.id);
    const conversation = chainToConversation(chain, bot.id);
    if (conversation.at(-1)?.role !== "user" || !chain.at(-1)?.text) {
      // An invitation to ask, so a reply to it is the question.
      const prompt = await reply(
        message,
        `Yes? Ask me anything about **${campaign.name}** and I'll look it up in the stacks.`,
      );
      await rememberAnswers([prompt]);
      return;
    }

    void channel.sendTyping().catch(() => {});
    typing = setInterval(() => void channel.sendTyping().catch(() => {}), TYPING_INTERVAL_MS);
    const answer = await answerCampaignQuestion({
      campaignId: campaign.id,
      userId: message.author.id,
      messages: conversation,
    });
    clearInterval(typing);
    typing = undefined;

    // Only a real answer invites a follow-up; a reply to a refusal (no model,
    // too many questions) isn't a new question.
    const sent: Message[] = [];
    let previous: Message = message;
    for (const part of splitReply(answer.ok ? answer.text : answer.message)) {
      previous = await reply(previous, part, previous === message);
      sent.push(previous);
    }
    if (answer.ok) await rememberAnswers(sent);
  } catch (error) {
    console.error("[ask] failed to answer a message:", error);
    await reply(
      message,
      "Something slipped through the mirrors while I was looking that up. Try again shortly.",
    )
      // The channel may be gone or closed to the bot; nothing more to do.
      .catch(() => {});
  } finally {
    if (typing) clearInterval(typing);
  }
}

// Records sent answers so replies to them are follow-up questions, even after
// a restart. The answer is already out, so a failure only costs follow-ups.
async function rememberAnswers(messages: Message[]): Promise<void> {
  await recordAskAnswers(messages.map((sent) => sent.id)).catch((error: unknown) => {
    console.error("[ask] couldn't record an answer for follow-up replies:", error);
  });
}

// Replies never ping anyone but, for the first part, the asker.
function reply(to: Message, content: string, pingAuthor = true): Promise<Message> {
  return to.reply({ content, allowedMentions: { parse: [], repliedUser: pingAuthor } });
}

// The message and the messages it replies to, oldest first.
async function readChain(message: Message<true>, botId: string): Promise<ChainMessage[]> {
  const chain: ChainMessage[] = [];
  let current: Message | null = message;
  while (current && chain.length <= CHAIN_DEPTH) {
    chain.unshift(chainMessage(current, botId));
    if (!current.reference?.messageId) break;
    current = await current.fetchReference().catch(() => null);
  }
  return chain;
}

function chainMessage(message: Message, botId: string): ChainMessage {
  const text = stripBotMention(message.content, botId);
  return {
    authorId: message.author.id,
    authorName: message.member?.displayName ?? message.author.displayName,
    text: text ? cleanContent(text, message.channel) : "",
  };
}
