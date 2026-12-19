import { cleanContent, MessageType, type Message } from "discord.js";
import { getGuildChatCampaigns } from "@rainbot/db";
import { answerCampaignQuestion } from "@rainbot/worker/chat";
import { WEB_URL } from "../env.ts";
import {
  askTrigger,
  chainToConversation,
  pickCampaign,
  splitReply,
  stripBotMention,
  type ChainMessage,
  type RepliedMessage,
} from "./rules.ts";

// How many earlier messages of a reply chain Libby reads.
const CHAIN_DEPTH = 10;
// Discord shows "typing…" for about 10 seconds per call.
const TYPING_INTERVAL_MS = 8000;

// Answers a message that mentions Libby or replies to one of her answers, the way the web
// app's Ask Libby pane does: same model, prompt and campaign material, but
// without proposing wiki fixes.
export async function handleAskMessage(message: Message): Promise<void> {
  const bot = message.client.user;
  if (!message.inGuild() || !bot) return;
  const trigger = askTrigger(
    {
      authorId: message.author.id,
      authorIsBot: message.author.bot || message.system || Boolean(message.webhookId),
      content: message.content,
      repliedTo: await repliedMessage(message, bot.id),
    },
    bot.id,
  );
  if (!trigger || !message.channel.isSendable()) return;
  const channel = message.channel;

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

    const chain = await readChain(message, bot.id);
    const conversation = chainToConversation(chain, bot.id);
    if (conversation.at(-1)?.role !== "user" || !chain.at(-1)?.text) {
      await reply(
        message,
        `Yes? Ask me anything about **${campaign.name}** and I'll look it up in the stacks.`,
      );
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

    let previous: Message = message;
    for (const part of splitReply(answer.ok ? answer.text : answer.message)) {
      previous = await reply(previous, part, previous === message);
    }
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

// The message this one replies to, when it is Libby's. Only then does it
// matter whether it was one of her answers, so other replies cost no fetch.
// Discord sends the replied-to message along, so the fetch is usually cached.
async function repliedMessage(message: Message, botId: string): Promise<RepliedMessage | null> {
  if (!message.reference?.messageId || message.mentions.repliedUser?.id !== botId) return null;
  const parent = await message.fetchReference().catch(() => null);
  if (!parent) return null;
  return { authorId: parent.author.id, isReply: parent.type === MessageType.Reply };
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
