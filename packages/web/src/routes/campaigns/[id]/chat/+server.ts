import { error, json } from "@sveltejs/kit";
import {
  ASK_LIBBY_MAX_QUESTION_CHARS,
  askLibbyProposalIds,
  clearAskLibbyConversation,
  isAskLibbyConversationId,
  getAskLibbyConversation,
  getAskLibbyProposalStatuses,
  getCampaignAccess,
  getCampaignDmState,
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
import { CAMPAIGN_PAUSED_CHAT } from "$lib/billing";
import type { RequestHandler } from "./$types";

// The person's conversation in this campaign, as they left it, with where each
// of its proposal cards stands now.
export const GET: RequestHandler = async ({ params, locals }) => {
  if (!locals.user) throw error(401, "You must be logged in.");
  const access = await getCampaignAccess(params.id, locals.user.id);
  if (!access.canAccess) throw error(403, "You cannot view this campaign.");
  const { conversationId, messages, proposals } = await getAskLibbyConversation(
    params.id,
    locals.user.id,
  );
  return json({ conversationId, messages, proposals });
};

// Starts a new conversation, with the id the pane chose for it, so a save
// still on its way for the old one is refused. Anyone signed in may clear
// their own, even after leaving the campaign.
export const DELETE: RequestHandler = async ({ params, locals, request }) => {
  if (!locals.user) throw error(401, "You must be logged in.");
  const body: { conversationId?: unknown } | null = await request.json().catch(() => null);
  if (!isAskLibbyConversationId(body?.conversationId)) {
    return json({ error: "Expected a `conversationId` UUID." }, { status: 400 });
  }
  await clearAskLibbyConversation(params.id, locals.user.id, body.conversationId);
  return new Response(null, { status: 204 });
};

// The most the pane may send in one question. It sends the conversation as it
// holds it, transcripts Libby read included, so this is generous; the stored
// conversation has its own, smaller caps.
const ASK_LIBBY_MAX_REQUEST_BYTES = 32 * 1024 * 1024;

// The request's JSON, or "too-long" once it passes the limit, without reading
// the rest: the server's own body limit is far larger.
async function readJson(request: Request, limit: number): Promise<unknown> {
  const declared = Number(request.headers.get("content-length"));
  if (declared > limit) return "too-long";
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return "too-long";
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

function questionLength(message: UIMessage | undefined): number {
  if (message?.role !== "user" || !Array.isArray(message.parts)) return 0;
  return message.parts.reduce(
    (length, part) => length + (part?.type === "text" ? String(part.text).length : 0),
    0,
  );
}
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

  const read = await readJson(request, ASK_LIBBY_MAX_REQUEST_BYTES);
  if (read === "too-long") return failure("conversationTooLong", 413);
  const body = read as {
    messages?: UIMessage[];
    conversationId?: unknown;
    context?: unknown;
    timeZone?: unknown;
  } | null;
  if (!body || !Array.isArray(body.messages)) {
    return json({ error: "Expected a `messages` array." }, { status: 400 });
  }
  const { conversationId } = body;
  if (!isAskLibbyConversationId(conversationId)) {
    return json({ error: "Expected a `conversationId` UUID." }, { status: 400 });
  }
  if (questionLength(body.messages.at(-1)) > ASK_LIBBY_MAX_QUESTION_CHARS) {
    return failure("questionTooLong", 413);
  }
  const context = parseChatContext(body.context);
  // The zone the pane sends with the question, or the tz cookie's, so the
  // dates Libby gives are the asker's own.
  const timeZone = parseTimeZone(body.timeZone) ?? locals.timeZone ?? undefined;

  const access = getCampaignAccess(params.id, userId);
  const [loaded, { isAdmin }, dmState] = await Promise.all([
    loadCampaignChat({
      campaignId: params.id,
      context,
      surface: "web",
      timeZone,
      canAccess: access.then((result) => result.canAccess),
    }),
    access,
    getCampaignDmState(params.id),
  ]);
  if (!loaded.ok) {
    const [code, status] = LOAD_FAILURES[loaded.reason];
    return failure(code, status);
  }
  // Without active billing a campaign stays readable and still records, but
  // Libby's answers cost AI time the DM's subscription pays for. Admins can still ask.
  if (!dmState.canRun && !isAdmin) throw error(403, CAMPAIGN_PAUSED_CHAT);
  const { chat } = loaded;

  // The question is kept before Libby answers, so it survives a reload even if
  // the answer fails; the whole exchange is kept once the answer ends. What is
  // kept, merged with anything another tab saved, is what Libby reads.
  const saved = await saveAskLibbyConversation(params.id, userId, conversationId, body.messages);
  if (!saved) return failure("conversationReplaced", 409);
  if (saved.at(-1)?.role !== "user") return failure("conversationTooLong", 413);
  const messages = saved as UIMessage[];

  const tools = campaignChatTools({
    campaignId: params.id,
    userId,
    sessions: chat.sessions,
    loadSession: chat.loadSession,
    loadSearchMaterial: chat.loadSearchMaterial,
    cast: chat.cast,
    times: chat.times,
  });
  // Earlier proposal cards carry where they stand now, so Libby knows which
  // ones the person applied, undid or let go since she made them.
  const statuses = await getAskLibbyProposalStatuses(
    params.id,
    userId,
    askLibbyProposalIds(messages),
  );
  // Errors from the model call, as opposed to a tool's: those reach the pane
  // as one of Libby's replies.
  const failed = new WeakSet<object>();
  const result = streamText({
    model: chat.model.model,
    system: chat.system,
    messages: await convertToModelMessages(withAskLibbyProposalStatuses(messages, statuses), {
      tools,
      ignoreIncompleteToolCalls: true,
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

  // Each answer carries the session ids by number, so the pane can link its
  // "(Session N, h:mm:ss)" citations to the transcript.
  const sessions = Object.fromEntries(chat.sessions.map((session) => [session.number, session.id]));
  return createUIMessageStreamResponse({
    stream: toUIMessageStream({
      stream: result.stream,
      sendReasoning: true,
      originalMessages: messages,
      generateMessageId: generateId,
      // Also when the browser goes away mid-answer: what Libby said so far is
      // kept, without a tool call that never finished.
      onEnd: ({ messages: ended }) =>
        saveAskLibbyConversation(params.id, userId, conversationId, ended).then(
          () => undefined,
          (cause: unknown) =>
            console.error(
              `[chat] Couldn't save the conversation for campaign ${params.id}:`,
              cause,
            ),
        ),
      // Never an error's own text, which can carry the request or a key: a
      // failed model call gets Libby's reply, a failed tool a plain line.
      onError: (cause) =>
        typeof cause === "object" && cause !== null && failed.has(cause)
          ? chatErrorMessage(cause)
          : "An error occurred.",
      messageMetadata: ({ part }) => (part.type === "start" ? { sessions } : undefined),
    }),
  });
};
