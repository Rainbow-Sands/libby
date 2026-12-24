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
  // The session's title, named in a recap link posted after a failure notice.
  title?: string | null;
}

const DISCORD_API = "https://discord.com/api/v10";

export function sessionPage(campaignId: string, sessionId: string): string {
  return sessionUrl(WEB_URL, campaignId, sessionId);
}

// Looks through the channel's latest messages for a link this bot already
// posted, so a retry after a send whose reply was lost does not post twice.
// Discord's nonce only catches a repeat within a few minutes, and retries back
// off further than that. A bot without Read Message History cannot look, so
// that reads as "not posted" and the nonce is all that guards the retry.
export async function sessionLinkPosted(
  input: SessionNotification,
  outcome: SessionOutcome = "ready",
): Promise<boolean> {
  const url = sessionUrl(WEB_URL, input.campaignId, input.sessionId);
  // A recap link is worded by whether a failure notice went out, which can
  // change between attempts, so either wording counts as posted.
  const contents = new Set(
    outcome === "failed"
      ? [sessionMessage(outcome, url)]
      : outcome === "no-speech"
        ? [sessionMessage(outcome, url)]
        : [sessionMessage("ready", url), sessionMessage("recovered", url, input.title)],
  );
  const messages = await recentMessages(input.channelId);
  return messages.some((content) => contents.has(content));
}

// What bots wrote in the channel lately. Empty when this one may not look.
export async function recentMessages(channelId: string): Promise<string[]> {
  const response = await fetch(
    `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages?limit=100`,
    { headers: { Authorization: `Bot ${DISCORD_TOKEN}` } },
  );
  if (response.status === 403 || response.status === 404) return [];
  if (!response.ok) {
    const detail = await response.text();
    const message = `Discord refused to list the channel's messages (${response.status}): ${detail}`;
    // A bad token or request fails every attempt the same way.
    if (response.status >= 400 && response.status < 500 && response.status !== 429) {
      throw new UnrecoverableTaskError(message);
    }
    throw new Error(message);
  }
  const messages = (await response.json()) as {
    author?: { bot?: boolean };
    content?: string;
  }[];
  return messages.flatMap(({ author, content }) => (author?.bot === true ? [content ?? ""] : []));
}

// Posts a link to the session page: the recap when it is ready, or the page
// that shows why processing failed.
export async function postSessionLink(
  input: SessionNotification,
  outcome: SessionOutcome = "ready",
): Promise<void> {
  const url = sessionUrl(WEB_URL, input.campaignId, input.sessionId);
  await postMessage(
    input.channelId,
    sessionMessage(outcome, url, input.title),
    sessionMessageNonce(outcome, input.sessionId),
  );
}

// Posts a message that pings nobody. Discord drops a repeat with the same nonce
// for a few minutes.
export async function postMessage(
  channelId: string,
  content: string,
  nonce: string,
): Promise<void> {
  const response = await fetch(
    `${DISCORD_API}/channels/${encodeURIComponent(channelId)}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bot ${DISCORD_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        content,
        allowed_mentions: { parse: [] },
        nonce,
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
