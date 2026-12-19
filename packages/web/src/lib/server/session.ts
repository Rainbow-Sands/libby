import type { Cookies } from "@sveltejs/kit";
import { SESSION_SECRET } from "./env";
import {
  SESSION_MAX_AGE_SECONDS,
  signSessionToken,
  verifySessionToken,
  type SessionUser,
} from "./session-token";

export { SESSION_MAX_AGE_SECONDS, type SessionUser } from "./session-token";

export function signSession(user: SessionUser): string {
  return signSessionToken(user, SESSION_SECRET);
}

export function verifySession(token: string): SessionUser | null {
  return verifySessionToken(token, SESSION_SECRET);
}

// Logs the browser in as `user`: the one way every sign-in sets the cookie.
export function setSessionCookie(cookies: Cookies, user: SessionUser): void {
  cookies.set("session", signSession(user), {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    maxAge: SESSION_MAX_AGE_SECONDS,
  });
}
