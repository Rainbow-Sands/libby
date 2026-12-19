import { error, json } from "@sveltejs/kit";
import { getCampaignAccess } from "@rainbot/db";
import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  streamText,
  toUIMessageStream,
  type UIMessage,
} from "ai";
import {
  CHAT_STOP,
  NO_CHAT_MODEL_MESSAGE,
  campaignChatTools,
  loadCampaignChat,
  parseChatContext,
} from "@rainbot/worker/chat";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ params, locals, request }) => {
  if (!locals.user) throw error(401, "You must be logged in.");
  const userId = locals.user.id;

  const body: { messages?: UIMessage[]; context?: unknown } | null = await request
    .json()
    .catch(() => null);
  if (!body || !Array.isArray(body.messages)) {
    return json({ error: "Expected a `messages` array." }, { status: 400 });
  }
  const context = parseChatContext(body.context);

  const loaded = await loadCampaignChat({
    campaignId: params.id,
    context,
    surface: "web",
    canAccess: getCampaignAccess(params.id, userId).then((access) => access.canAccess),
  });
  if (!loaded.ok) {
    if (loaded.reason === "forbidden") throw error(403, "You cannot view this campaign.");
    if (loaded.reason === "no-campaign") throw error(404, "Campaign not found.");
    throw error(503, NO_CHAT_MODEL_MESSAGE);
  }
  const { chat } = loaded;

  const tools = campaignChatTools({
    campaignId: params.id,
    userId,
    sessions: chat.sessions,
    loadSession: chat.loadSession,
    cast: chat.cast,
  });
  const result = streamText({
    model: chat.model.model,
    system: chat.system,
    messages: await convertToModelMessages(body.messages, { tools }),
    tools,
    stopWhen: CHAT_STOP,
    providerOptions: chat.model.providerOptions,
    temperature: chat.model.temperature,
  });

  return createUIMessageStreamResponse({
    stream: toUIMessageStream({ stream: result.stream, sendReasoning: true }),
  });
};
