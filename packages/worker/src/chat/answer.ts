import { getCampaignAccess } from "@rainbot/db";
import { APICallError, RetryError, generateText, type ModelMessage } from "ai";
import { CHAT_STOP, campaignReadTools } from "./campaign-chat.ts";
import { loadCampaignChat } from "./load.ts";

export type CampaignAnswer = { ok: true; text: string } | { ok: false; message: string };

// Libby's replies when she can't answer, in her own voice: these go straight
// to the person who asked, in Discord.
export const CHAT_REPLIES = {
  forbidden: "I keep this campaign's records for its members only.",
  noCampaign: "I can't find that campaign's shelf in the Mirrorways anymore.",
  noModel:
    "My mirrors are quiet: no AI model is set up for Ask Libby yet, so I can't answer questions. Once one is chosen under Admin › AI providers, ask me again.",
  empty: "I searched the stacks but came back empty-handed. Try asking another way.",
  rateLimited:
    "So many questions at once that my mirrors have fogged over. Give me a minute and ask again.",
  refused:
    "My model provider turned me away, most likely over its API key, so I can't answer right now. Once the key under Admin › AI providers is sorted, ask me again.",
  unreachable:
    "I couldn't reach my model through the mirrors just now. Try again in a little while.",
} as const;

// Answers a conversation about a campaign outside the web app, where wiki
// fixes can't be shown for review: the same prompt, model and reading tools as
// Ask Libby, without proposeChanges, and the same access rule (members and
// admins).
export async function answerCampaignQuestion(options: {
  campaignId: string;
  userId: string;
  messages: ModelMessage[];
}): Promise<CampaignAnswer> {
  const loaded = await loadCampaignChat({
    campaignId: options.campaignId,
    context: { kind: "campaign" },
    surface: "discord",
    canAccess: getCampaignAccess(options.campaignId, options.userId).then(
      (access) => access.canAccess,
    ),
  });
  if (!loaded.ok) {
    const message = {
      forbidden: CHAT_REPLIES.forbidden,
      "no-campaign": CHAT_REPLIES.noCampaign,
      "no-model": CHAT_REPLIES.noModel,
    }[loaded.reason];
    return { ok: false, message };
  }
  const { chat } = loaded;
  try {
    const result = await generateText({
      model: chat.model.model,
      system: chat.system,
      messages: options.messages,
      tools: campaignReadTools({
        campaignId: options.campaignId,
        sessions: chat.sessions,
        loadSession: chat.loadSession,
        cast: chat.cast,
      }),
      stopWhen: CHAT_STOP,
      providerOptions: chat.model.providerOptions,
      temperature: chat.model.temperature,
    });
    const text = result.text.trim();
    if (!text) return { ok: false, message: CHAT_REPLIES.empty };
    return { ok: true, text };
  } catch (error) {
    // Provider errors carry the whole request; their message is enough.
    const logged =
      APICallError.isInstance(error) || RetryError.isInstance(error) ? error.message : error;
    console.error(`[chat] Ask Libby failed for campaign ${options.campaignId}:`, logged);
    return { ok: false, message: chatErrorMessage(error) };
  }
}

// A short reply for a failed model call; the details go to the log.
export function chatErrorMessage(error: unknown): string {
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  if (APICallError.isInstance(cause)) {
    if (cause.statusCode === 429) return CHAT_REPLIES.rateLimited;
    if (cause.statusCode === 401 || cause.statusCode === 403) return CHAT_REPLIES.refused;
  }
  return CHAT_REPLIES.unreachable;
}
