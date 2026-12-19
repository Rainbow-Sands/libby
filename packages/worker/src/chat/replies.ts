// Libby's replies when she can't answer, in her own voice. Both Ask Libby
// surfaces show them: the Discord bot sends them as its reply, and the web
// app's chat route returns them with their code for its chat pane to show.
// Nothing is imported here, so the web app's browser code can use them too.
export const CHAT_REPLIES = {
  forbidden: "I keep this campaign's records for its members only.",
  noCampaign: "I can't find that campaign's shelf in the Mirrorways anymore.",
  noModel:
    "My mirrors are quiet: no AI model is set up for Ask Libby yet, so I can't answer questions. Ask me again once one is.",
  empty: "I searched the stacks but came back empty-handed. Try asking another way.",
  rateLimited:
    "So many questions at once that my mirrors have fogged over. Give me a minute and ask again.",
  refused:
    "My model provider turned me away, most likely over its API key, so I can't answer until that's sorted.",
  // The model took longer than Ask Libby's timeout (AI_CHAT_TIMEOUT_SECONDS).
  slow: "My AI service is answering too slowly right now, so I stopped waiting. Try again in a bit.",
  unreachable:
    "I couldn't reach my model through the mirrors just now. Try again in a little while.",
  // Anything else: a dropped connection, or a failure Libby can't name.
  unknown: "I lost my place in the stacks and couldn't answer that. Ask me again in a moment.",
} as const;

export type ChatReplyCode = keyof typeof CHAT_REPLIES;

export function isChatReplyCode(value: unknown): value is ChatReplyCode {
  return typeof value === "string" && Object.hasOwn(CHAT_REPLIES, value);
}

// What the web chat pane shows for a failed request. Only Libby's own replies
// get through: an error response's `code`, or a stream error whose text is one
// of the replies. Anything else (a network failure, an unexpected body) gets
// the fallback, so no raw error ever reaches the page.
export function chatReplyForError(error: { message: string } | null | undefined): string {
  if (!error) return CHAT_REPLIES.unknown;
  const message = error.message;
  if ((Object.values(CHAT_REPLIES) as string[]).includes(message)) return message;
  try {
    const body: unknown = JSON.parse(message);
    if (body && typeof body === "object" && "code" in body && isChatReplyCode(body.code)) {
      return CHAT_REPLIES[body.code];
    }
  } catch {
    // Not a JSON error body.
  }
  return CHAT_REPLIES.unknown;
}
