import { DISCORD_APPLICATION_ID, DISCORD_CLIENT_SECRET } from "./env";

const DISCORD_API = "https://discord.com/api";

export function getAuthorizeUrl(redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: DISCORD_APPLICATION_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "identify",
    state,
  });
  return `https://discord.com/oauth2/authorize?${params.toString()}`;
}

// Discord permission bits the bot asks for when it is added to a server. It
// never speaks in voice, so Speak is left out on purpose.
const DISCORD_PERMISSION = {
  viewChannel: 1n << 10n,
  sendMessages: 1n << 11n,
  embedLinks: 1n << 14n,
  // Following reply chains needs to fetch earlier messages.
  readMessageHistory: 1n << 16n,
  connect: 1n << 20n,
} as const;

// 1133568 in the invite link.
const BOT_PERMISSIONS = Object.values(DISCORD_PERMISSION).reduce((all, bit) => all | bit, 0n);

export function getBotInviteUrl(): string {
  const params = new URLSearchParams({
    client_id: DISCORD_APPLICATION_ID,
    scope: "bot applications.commands",
    permissions: BOT_PERMISSIONS.toString(),
  });
  return `https://discord.com/oauth2/authorize?${params.toString()}`;
}

export async function exchangeCode(
  code: string,
  redirectUri: string,
): Promise<{ access_token: string }> {
  const res = await fetch(`${DISCORD_API}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: DISCORD_APPLICATION_ID,
      client_secret: DISCORD_CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
    }),
  });
  if (!res.ok) throw new Error(`Token exchange failed: ${res.status}`);
  return res.json() as Promise<{ access_token: string }>;
}

export async function fetchDiscordUser(
  accessToken: string,
): Promise<{ id: string; username: string; global_name: string | null }> {
  const res = await fetch(`${DISCORD_API}/users/@me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`Failed to fetch Discord user: ${res.status}`);
  return res.json() as Promise<{
    id: string;
    username: string;
    global_name: string | null;
  }>;
}
