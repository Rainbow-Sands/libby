import { createHash } from "node:crypto";

export type SessionOutcome = "ready" | "failed";

export function sessionUrl(webUrl: string, campaignId: string, sessionId: string): string {
  return `${webUrl.replace(/\/$/, "")}/campaigns/${encodeURIComponent(campaignId)}/sessions/${encodeURIComponent(sessionId)}`;
}

export function sessionMessage(outcome: SessionOutcome, url: string): string {
  return outcome === "ready"
    ? `The session recap is ready: ${url}`
    : `Libby couldn't finish transcribing or writing up this session and is looking into it.\nThe session page has the details: ${url}`;
}

// Discord drops a repeated message with the same nonce for a few minutes, which
// covers a job redelivered right after posting. Each outcome has its own nonce.
export function sessionMessageNonce(outcome: SessionOutcome, sessionId: string): string {
  const key = outcome === "ready" ? `session:${sessionId}` : `session-failed:${sessionId}`;
  return createHash("sha256").update(key).digest("hex").slice(0, 25);
}
