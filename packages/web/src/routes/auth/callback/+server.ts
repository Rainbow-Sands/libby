import { error, redirect } from "@sveltejs/kit";
import { recordUserSignIn } from "@rainbot/db";
import { safeReturnTo } from "$lib/login";
import { exchangeCode, fetchDiscordUser } from "$lib/server/discord";
import { ADMIN_DISCORD_IDS } from "$lib/server/env";
import { SESSION_MAX_AGE_SECONDS, signSession } from "$lib/server/session";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ url, cookies }) => {
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const storedState = cookies.get("oauth_state");

  if (!code || !state || !storedState || state !== storedState) {
    throw error(400, "Libby couldn't finish signing you in. Log in with Discord again.");
  }
  cookies.delete("oauth_state", { path: "/" });

  const redirectUri = `${url.origin}/auth/callback`;
  const { access_token } = await exchangeCode(code, redirectUri);
  const discordUser = await fetchDiscordUser(access_token);
  const user = { id: discordUser.id, username: discordUser.global_name ?? discordUser.username };
  await recordUserSignIn(user, { isAdmin: ADMIN_DISCORD_IDS.has(user.id) });

  cookies.set("session", signSession(user), {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    maxAge: SESSION_MAX_AGE_SECONDS,
  });

  // Checked again here: the cookie is only as safe as whatever set it.
  const returnTo = safeReturnTo(cookies.get("oauth_return"), url.origin);
  cookies.delete("oauth_return", { path: "/" });
  throw redirect(303, returnTo ?? "/");
};
