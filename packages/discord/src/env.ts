import { aiRequestTimeoutSeconds, parseAdminDiscordIds } from "@rainbot/db";
import { emptyChannelGraceMs } from "./voice-channel-watch.ts";

function get(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

// The web app refuses to start on an invalid list. Here it only words one
// reply, and stopping would mean no recording, so the bot goes without it.
function adminDiscordIds(): ReadonlySet<string> {
  try {
    return parseAdminDiscordIds(process.env.ADMIN_DISCORD_IDS);
  } catch (err) {
    console.error(
      `[env] ${err instanceof Error ? err.message : String(err)}. Ignoring ADMIN_DISCORD_IDS and carrying on; the web app won't start with this value.`,
    );
    return new Set();
  }
}

export const DISCORD_TOKEN = get("DISCORD_TOKEN");
export const DISCORD_APPLICATION_ID = get("DISCORD_APPLICATION_ID");
export const WEB_URL = get("WEB_URL");
// Optional: the web app makes these people admins when they sign in, so
// /link-campaign can tell one who hasn't yet that they may create a campaign.
export const ADMIN_DISCORD_IDS = adminDiscordIds();
export const S3_BUCKET_AUDIO = get("S3_BUCKET_AUDIO");
export const S3_REGION = get("S3_REGION");
// Optional: how long an empty voice channel waits before the session ends.
export const EMPTY_CHANNEL_GRACE_MS = emptyChannelGraceMs(process.env.EMPTY_CHANNEL_GRACE_SECONDS);
// Ask Libby in Discord reads session artifacts and decrypts the AI
// provider's key, like the web app's chat pane.
export const S3_BUCKET_ARTIFACT = get("S3_BUCKET_ARTIFACT");
export const SECRETS_KEY = get("SECRETS_KEY");
// Optional: how long Ask Libby waits for the model (see @rainbot/db's
// ai-timeouts.ts). Read here so a bad value stops the bot at startup.
export const AI_CHAT_TIMEOUT_SECONDS = aiRequestTimeoutSeconds("chat");
