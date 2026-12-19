import { redirect } from "@sveltejs/kit";
import { randomBytes } from "node:crypto";
import { safeReturnTo } from "$lib/login";
import { getAuthorizeUrl } from "$lib/server/discord";
import type { RequestHandler } from "./$types";

// Sends the browser to Discord's OAuth screen. Only plain links point here
// (see $lib/login): a form submission redirected here would end at
// discord.com, which the policy's form-action 'self' blocks.
export const GET: RequestHandler = ({ url, cookies }) => {
  const state = randomBytes(16).toString("hex");
  cookies.set("oauth_state", state, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    maxAge: 600,
  });

  const returnTo = safeReturnTo(url.searchParams.get("returnTo"), url.origin);
  if (returnTo) {
    cookies.set("oauth_return", returnTo, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      maxAge: 600,
    });
  } else {
    cookies.delete("oauth_return", { path: "/" });
  }

  const redirectUri = `${url.origin}/auth/callback`;
  throw redirect(302, getAuthorizeUrl(redirectUri, state));
};
