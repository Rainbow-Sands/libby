import { DISCORD_TOKEN, WEB_URL } from "./env.ts";
import { UnrecoverableTaskError } from "./errors.ts";
import {
  sessionMessage,
  sessionMessageNonce,
  sessionUrl,
  type SessionOutcome,
} from "./notification-messages.ts";

interface SessionNotification {
  channelId: string;
  campaignId: string;
  sessionId: string;
}

// Posts a link to the session page: the recap when it is ready, or the page
// that shows why processing failed.
export async function postSessionLink(
  input: SessionNotification,
  outcome: SessionOutcome = "ready",
): Promise<void> {
  const url = sessionUrl(WEB_URL, input.campaignId, input.sessionId);
  const response = await fetch(
    `https://discord.com/api/v10/channels/${encodeURIComponent(input.channelId)}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bot ${DISCORD_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        content: sessionMessage(outcome, url),
        allowed_mentions: { parse: [] },
        nonce: sessionMessageNonce(outcome, input.sessionId),
        enforce_nonce: true,
      }),
    },
  );

  if (response.ok) return;

  const detail = await response.text();
  const message = `Discord rejected the session notification (${response.status}): ${detail}`;
  if (response.status >= 400 && response.status < 500 && response.status !== 429) {
    throw new UnrecoverableTaskError(message);
  }
  throw new Error(message);
}
