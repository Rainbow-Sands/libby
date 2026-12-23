import { aiRequestTimeoutSeconds, parseAdminDiscordIds } from "@rainbot/db";
import { DEFAULT_EMPTY_CHANNEL_GRACE_MS, emptyChannelGraceMs } from "./voice-channel-watch.ts";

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

// As above: with a bad value the bot goes on with the default.
function emptyChannelGrace(): number {
  try {
    return emptyChannelGraceMs(process.env.EMPTY_CHANNEL_GRACE_SECONDS);
  } catch (err) {
    console.error(`[env] ${err instanceof Error ? err.message : String(err)}. Using the default.`);
    return DEFAULT_EMPTY_CHANNEL_GRACE_MS;
  }
}

function askLibbyWorks(): boolean {
  try {
    get("S3_BUCKET_ARTIFACT");
    get("SECRETS_KEY");
    aiRequestTimeoutSeconds("chat");
    return true;
  } catch (err) {
    console.error(
      `[env] ${err instanceof Error ? err.message : String(err)}. Ask Libby is off in Discord; recording works as usual.`,
    );
    return false;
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
export const EMPTY_CHANNEL_GRACE_MS = emptyChannelGrace();
// Ask Libby in Discord reads session artifacts, decrypts the AI provider's key
// and waits a while for the model, like the web app's chat pane. Recording needs
// none of that, so a bad value turns off only this. False when it is off.
export const ASK_LIBBY_WORKS = askLibbyWorks();
