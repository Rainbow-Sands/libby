import { building, dev } from "$app/environment";
import { env } from "$env/dynamic/private";
import {
  aiRequestTimeoutSeconds,
  maxHoldHours,
  parseAdminDiscordIds,
  recordingStallMs,
} from "@rainbot/db";
import { devLoginAllowed } from "./dev-login";
import { paddleConfigFromEnv } from "./billing/config.ts";

function get(name: string, fallback?: string): string {
  const value = env[name];
  if (fallback !== undefined && !value) return fallback;
  if (!value && !building) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value as string;
}

export const DISCORD_APPLICATION_ID = get("DISCORD_APPLICATION_ID");
export const DISCORD_CLIENT_SECRET = get("DISCORD_CLIENT_SECRET");
export const SESSION_SECRET = get("SESSION_SECRET");
export const S3_BUCKET_ARTIFACT = get("S3_BUCKET_ARTIFACT");
export const S3_BUCKET_AUDIO = get("S3_BUCKET_AUDIO");
export const S3_REGION = get("S3_REGION");
// Encrypts the provider API keys saved on the admin page. @rainbot/db reads it
// from process.env; asserting it here fails fast at startup.
export const SECRETS_KEY = get("SECRETS_KEY");
// Discord user IDs made admins when they sign in. Optional; it only grants admin.
export const ADMIN_DISCORD_IDS = parseAdminDiscordIds(env.ADMIN_DISCORD_IDS);
// Optional: how long Ask Libby waits for the model (see @rainbot/db's
// ai-timeouts.ts). Read here so a bad value stops the app at startup.
export const AI_CHAT_TIMEOUT_SECONDS = aiRequestTimeoutSeconds("chat");
// Optional: how long Libby holds work, which the failures page says
// (@rainbot/db's hold-limit.ts). Read here so a bad value stops the app at
// startup.
export const AI_OUTAGE_MAX_HOLD_HOURS = maxHoldHours();
// Optional: how long a recording may go with no clip and no bot heartbeat
// before it reads as Stalled (@rainbot/db's stuck-run-check.ts, which reads it
// again per query). Read here so a bad value stops the app at startup rather
// than failing every page that lists sessions.
export const RECORDING_STALL_MS = recordingStallMs();
// Dev sign-in at /auth/dev: never in a production build (`dev` is false
// there), and in development only with NODE_ENV=development and
// LIBBY_DEV_LOGIN=1. See ./dev-login.ts.
export const DEV_LOGIN =
  dev && devLoginAllowed({ dev, nodeEnv: process.env.NODE_ENV, flag: env.LIBBY_DEV_LOGIN });
// Paddle billing, or null when the PADDLE_* variables are unset (billing off).
// Half a configuration fails here, at startup.
export const BILLING_CONFIG = building ? null : paddleConfigFromEnv(env);
