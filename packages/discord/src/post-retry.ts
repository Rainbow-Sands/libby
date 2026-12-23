import type { Client } from "discord.js";

// Delays between tries, the last one repeating.
const POST_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];
// A message about a session is of no use to anyone a day later.
const POST_GIVE_UP_MS = 24 * 60 * 60_000;

export interface PostUntilSentOptions {
  // Whether the message is still worth posting.
  wanted?: () => boolean;
  // Whether to stop trying after this error.
  hopeless?: (error: unknown) => boolean;
  delaysMs?: readonly number[];
}

// Posts a message people need to see, trying again until Discord takes it:
// the outage it is about may not be quite over. Never rejects.
export async function postUntilSent(
  label: string,
  post: () => Promise<unknown> | unknown,
  options?: PostUntilSentOptions,
): Promise<void> {
  await retryForADay(`post ${label}`, post, options);
}

// Says whether it was done. Never rejects.
export async function retryForADay(
  what: string,
  work: () => Promise<unknown> | unknown,
  {
    wanted = () => true,
    hopeless = () => false,
    delaysMs = POST_RETRY_DELAYS_MS,
  }: PostUntilSentOptions = {},
): Promise<boolean> {
  const giveUpAt = Date.now() + POST_GIVE_UP_MS;
  for (let attempt = 0; wanted() && Date.now() < giveUpAt; attempt++) {
    try {
      await work();
      return true;
    } catch (error) {
      if (hopeless(error)) {
        console.error(`[session] could not ${what}:`, error);
        return false;
      }
      console.error(`[session] could not ${what}, trying again:`, error);
    }
    const delay = delaysMs[Math.min(attempt, delaysMs.length - 1)] ?? 60_000;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  return false;
}

// Resolves to a function that deletes the message again, or to nothing if there
// is no channel to post in.
export async function postToChannel(
  client: Client,
  channelId: string | null,
  message: string,
): Promise<(() => Promise<unknown>) | undefined> {
  if (!channelId) return;
  const channel = await client.channels.fetch(channelId);
  if (!channel?.isSendable()) return;
  const posted = await channel.send({ content: message, allowedMentions: { parse: [] } });
  return () => posted.delete();
}

// Discord answered that the bot may not post there, or that the channel or
// server is gone, rather than failing to answer.
export function isRefusedByDiscord(error: unknown): boolean {
  const status = typeof error === "object" && error !== null && Reflect.get(error, "status");
  return status === 403 || status === 404;
}
