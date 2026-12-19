import { PADDLE_API_BASES, type PaddleConfig } from "./paddle.ts";

// Billing is on only when the four required Paddle variables are set, so a
// self-hosted install without them keeps admin-granted access only. Setting
// some but not all of them, or mixing sandbox and live credentials, is a
// mistake worth failing loudly for.
const REQUIRED = [
  "PADDLE_API_KEY",
  "PADDLE_CLIENT_TOKEN",
  "PADDLE_WEBHOOK_SECRET",
  "PADDLE_PRICE_ID",
] as const;

export function paddleConfigFromEnv(env: Record<string, string | undefined>): PaddleConfig | null {
  const present = REQUIRED.filter((name) => env[name]?.trim());
  if (present.length === 0) return null;
  if (present.length < REQUIRED.length) {
    const missing = REQUIRED.filter((name) => !present.includes(name));
    throw new Error(
      `Billing is half configured: set ${missing.join(", ")} too, or unset ${present.join(", ")} to turn billing off.`,
    );
  }
  const environment = env.PADDLE_ENVIRONMENT?.trim() || "sandbox";
  if (environment !== "sandbox" && environment !== "production") {
    throw new Error(`PADDLE_ENVIRONMENT must be "sandbox" or "production", not "${environment}".`);
  }
  const apiKey = env.PADDLE_API_KEY!.trim();
  const clientToken = env.PADDLE_CLIENT_TOKEN!.trim();
  // Paddle's own prefixes: pdl_sdbx_apikey_/pdl_live_apikey_ and test_/live_.
  const live = environment === "production";
  if (apiKey.startsWith(live ? "pdl_sdbx_" : "pdl_live_")) {
    throw new Error(
      `PADDLE_API_KEY is a ${live ? "sandbox" : "live"} key but PADDLE_ENVIRONMENT is ${environment}.`,
    );
  }
  if (clientToken.startsWith(live ? "test_" : "live_")) {
    throw new Error(
      `PADDLE_CLIENT_TOKEN is a ${live ? "sandbox" : "live"} token but PADDLE_ENVIRONMENT is ${environment}.`,
    );
  }
  return {
    environment,
    apiKey,
    clientToken,
    webhookSecret: env.PADDLE_WEBHOOK_SECRET!.trim(),
    priceId: env.PADDLE_PRICE_ID!.trim(),
    sponsorPriceId: env.PADDLE_SPONSOR_PRICE_ID?.trim() || null,
    apiBase: env.PADDLE_API_BASE?.trim() || PADDLE_API_BASES[environment],
  };
}
