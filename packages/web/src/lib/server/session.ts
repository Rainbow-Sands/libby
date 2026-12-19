import { SESSION_SECRET } from "./env";
import { signSessionToken, verifySessionToken, type SessionUser } from "./session-token";

export { SESSION_MAX_AGE_SECONDS, type SessionUser } from "./session-token";

export function signSession(user: SessionUser): string {
  return signSessionToken(user, SESSION_SECRET);
}

export function verifySession(token: string): SessionUser | null {
  return verifySessionToken(token, SESSION_SECRET);
}
