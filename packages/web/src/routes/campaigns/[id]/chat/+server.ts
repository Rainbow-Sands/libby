import { error, json } from "@sveltejs/kit";
import {
  askLibbyProposalIds,
  clearAskLibbyConversation,
  getAskLibbyConversation,
  getAskLibbyProposalStatuses,
  getCampaignAccess,
  saveAskLibbyConversation,
  withAskLibbyProposalStatuses,
} from "@rainbot/db";
import {
  APICallError,
  RetryError,
  convertToModelMessages,
  createUIMessageStreamResponse,
  generateId,
  streamText,
  toUIMessageStream,
  type UIMessage,
} from "ai";
import {
  CHAT_MAX_RETRIES,
  CHAT_REPLIES,
  CHAT_STOP,
  campaignChatTools,
  chatErrorMessage,
  loadCampaignChat,
  parseChatContext,
  type ChatReplyCode,
} from "@rainbot/worker/chat";
import { parseTimeZone } from "$lib/time-zone";
import type { RequestHandler } from "./$types";

// The person's conversation in this campaign, as they left it, with where each
// of its proposal cards stands now.
export const GET: RequestHandler = async ({ params, locals }) => {
  if (!locals.user) throw error(401, "You must be logged in.");
  const access = await getCampaignAccess(params.id, locals.user.id);
  if (!access.canAccess) throw error(403, "You cannot view this campaign.");
  const { messages, proposals } = await getAskLibbyConversation(params.id, locals.user.id);
  return json({ messages, proposals });
};

// Starts a new conversation. Anyone signed in may clear their own, even after
// leaving the campaign.
export const DELETE: RequestHandler = async ({ params, locals }) => {
  if (!locals.user) throw error(401, "You must be logged in.");
  await clearAskLibbyConversation(params.id, locals.user.id);
  return new Response(null, { status: 204 });
};
// A failure before the answer starts: Libby's reply and its code, which the
// chat pane shows. Never the underlying error.
function failure(code: ChatReplyCode, status: number): Response {
  return json({ code, message: CHAT_REPLIES[code] }, { status });
}

const LOAD_FAILURES = {
  forbidden: ["forbidden", 403],
  "no-campaign": ["noCampaign", 404],
  "no-model": ["noModel", 503],
} as const satisfies Record<string, readonly [ChatReplyCode, number]>;

export const POST: RequestHandler = async ({ params, locals, request }) => {
  if (!locals.user) throw error(401, "You must be logged in.");
  const userId = locals.user.id;

  const body: { messages?: UIMessage[]; context?: unknown; timeZone?: unknown } | null =
    await request.json().catch(() => null);
  if (!body || !Array.isArray(body.messages)) {
    return json({ error: "Expected a `messages` array." }, { status: 400 });
  }
  const context = parseChatContext(body.context);
  // The zone the pane sends with the question, or the tz cookie's, so the
  // dates Libby gives are the asker's own.
  const timeZone = parseTimeZone(body.timeZone) ?? locals.timeZone ?? undefined;

  const loaded = await loadCampaignChat({
    campaignId: params.id,
    context,
    surface: "web",
    timeZone,
    canAccess: getCampaignAccess(params.id, userId).then((access) => access.canAccess),
  });
  if (!loaded.ok) {
    const [code, status] = LOAD_FAILURES[loaded.reason];
    return failure(code, status);
  }
  const { chat } = loaded;

  const tools = campaignChatTools({
    campaignId: params.id,
    userId,
    sessions: chat.sessions,
    loadSession: chat.loadSession,
    cast: chat.cast,
    times: chat.times,
  });
  // Earlier proposal cards carry where they stand now, so Libby knows which
  // ones the person applied, undid or let go since she made them.
  const statuses = await getAskLibbyProposalStatuses(
    params.id,
    userId,
    askLibbyProposalIds(body.messages),
  );
  // Errors from the model call, as opposed to a tool's: those reach the pane
  // as one of Libby's replies.
  const failed = new WeakSet<object>();
  const result = streamText({
    model: chat.model.model,
    system: chat.system,
    messages: await convertToModelMessages(withAskLibbyProposalStatuses(body.messages, statuses), {
      tools,
    }),
    tools,
    stopWhen: CHAT_STOP,
    maxRetries: CHAT_MAX_RETRIES,
    providerOptions: chat.model.providerOptions,
    temperature: chat.model.temperature,
    // The model call itself failed. The provider's error can carry the whole
    // request, so only its message goes to the log.
    onError: ({ error: cause }) => {
      if (typeof cause === "object" && cause !== null) failed.add(cause);
      const logged =
        APICallError.isInstance(cause) || RetryError.isInstance(cause) ? cause.message : cause;
      console.error(`[chat] Ask Libby failed for campaign ${params.id}:`, logged);
    },
  });

  // The question is kept before Libby answers, so it survives a reload even if
  // the answer fails; the whole exchange is kept once the answer ends.
  await saveAskLibbyConversation(params.id, userId, body.messages);
  return createUIMessageStreamResponse({
    stream: toUIMessageStream({
      stream: result.stream,
      sendReasoning: true,
      originalMessages: body.messages,
      generateMessageId: generateId,
      onEnd: ({ messages }) => saveAskLibbyConversation(params.id, userId, messages),
      // Never an error's own text, which can carry the request or a key: a
      // failed model call gets Libby's reply, a failed tool a plain line.
      onError: (cause) =>
        typeof cause === "object" && cause !== null && failed.has(cause)
          ? chatErrorMessage(cause)
          : "An error occurred.",
    }),
  });
};
