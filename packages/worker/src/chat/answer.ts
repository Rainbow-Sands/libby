import { getCampaignAccess } from "@rainbot/db";
import { APICallError, RetryError, generateText, type ModelMessage } from "ai";
import { isSlowResponse } from "../ai/http.ts";
import { CHAT_MAX_RETRIES, CHAT_STOP, campaignReadTools } from "./campaign-chat.ts";
import { tidyDiscordTimestamps } from "./discord-times.ts";
import { loadCampaignChat } from "./load.ts";
import { CHAT_REPLIES } from "./replies.ts";

export type CampaignAnswer = { ok: true; text: string } | { ok: false; message: string };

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
        loadSearchMaterial: chat.loadSearchMaterial,
        cast: chat.cast,
        times: chat.times,
      }),
      stopWhen: CHAT_STOP,
      maxRetries: CHAT_MAX_RETRIES,
      providerOptions: chat.model.providerOptions,
      temperature: chat.model.temperature,
    });
    const text = tidyDiscordTimestamps(
      result.text,
      chat.sessions.map((session) => session.startedAt),
    ).trim();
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
  if (isSlowResponse(cause)) return CHAT_REPLIES.slow;
  if (APICallError.isInstance(cause)) {
    if (cause.statusCode === 429) return CHAT_REPLIES.rateLimited;
    if (cause.statusCode === 401 || cause.statusCode === 403) return CHAT_REPLIES.refused;
  }
  return CHAT_REPLIES.unreachable;
}
