import { createHmac, timingSafeEqual } from "node:crypto";

export interface SessionUser {
  id: string;
  username: string;
}

// How long a login lasts. The cookie's maxAge and the signed exp both use it,
// so the server stops accepting a token when the browser would drop it.
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

interface SessionPayload extends SessionUser {
  iat: number;
  exp: number;
}

function sign(data: string, secret: string): string {
  return createHmac("sha256", secret).update(data).digest("base64url");
}

// Stateless session token: base64url(payload).hmac — no server-side store.
// The payload carries iat/exp (seconds) so an expired token is rejected even
// if the cookie outlives its maxAge.
export function signSessionToken(user: SessionUser, secret: string, now = Date.now()): string {
  const iat = Math.floor(now / 1000);
  const body: SessionPayload = {
    id: user.id,
    username: user.username,
    iat,
    exp: iat + SESSION_MAX_AGE_SECONDS,
  };
  const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

// Returns the user for a valid, unexpired token. Tokens signed before exp was
// added have none and are rejected, which sends those users back to login.
export function verifySessionToken(
  token: string,
  secret: string,
  now = Date.now(),
): SessionUser | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  if (!payload || !signature) return null;

  const a = Buffer.from(signature);
  const b = Buffer.from(sign(payload, secret));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  let body: Partial<SessionPayload>;
  try {
    body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null) return null;
  const { id, username, exp } = body;
  if (typeof id !== "string" || typeof username !== "string") return null;
  if (typeof exp !== "number" || !Number.isFinite(exp)) return null;
  if (Math.floor(now / 1000) >= exp) return null;
  return { id, username };
}
