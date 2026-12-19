import { aiRequestTimeoutSeconds } from "@rainbot/db";

function get(name: string, fallback?: string): string {
  const value = process.env[name];
  if (fallback !== undefined && !value) return fallback;
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export const DISCORD_TOKEN = get("DISCORD_TOKEN");
export const WEB_URL = get("WEB_URL");
export const S3_BUCKET_ARTIFACT = get("S3_BUCKET_ARTIFACT");
export const S3_BUCKET_AUDIO = get("S3_BUCKET_AUDIO");
export const S3_REGION = get("S3_REGION");
// Decrypts the provider API keys admins save on the web app's admin page.
export const SECRETS_KEY = get("SECRETS_KEY");
// Optional: how long an AI request may go unanswered (see @rainbot/db's
// ai-timeouts.ts). Read here so a bad value stops the worker at startup.
export const AI_REQUEST_TIMEOUT_SECONDS = aiRequestTimeoutSeconds();
export const AI_TRANSCRIPTION_TIMEOUT_SECONDS = aiRequestTimeoutSeconds("transcription");
export const AI_DIARIZATION_TIMEOUT_SECONDS = aiRequestTimeoutSeconds("diarization");
