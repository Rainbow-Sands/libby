import { createHash } from "node:crypto";

// "recovered" is a recap link posted after an earlier run's failure notice.
// "no-speech" is a finished session without a recap, since nobody spoke.
export type SessionOutcome = "ready" | "recovered" | "no-speech" | "failed";

export function sessionUrl(webUrl: string, campaignId: string, sessionId: string): string {
  return `${webUrl.replace(/\/$/, "")}/campaigns/${encodeURIComponent(campaignId)}/sessions/${encodeURIComponent(sessionId)}`;
}

export function sessionMessage(
  outcome: SessionOutcome,
  url: string,
  title?: string | null,
): string {
  switch (outcome) {
    case "ready":
      return `The session recap is ready: ${url}`;
    case "recovered":
      return `Libby finished the recap for ${title ? `“${title}”` : "this session"} after all: ${url}`;
    case "no-speech":
      return `Libby didn't find any speech in this recording, so there won't be a recap: ${url}`;
    case "failed":
      return `Libby couldn't finish transcribing or writing up this session and is looking into it.\nSession page: ${url}`;
  }
}

// Discord drops a repeated message with the same nonce for a few minutes, which
// covers a job redelivered right after posting. A failure has its own nonce;
// a session's recap link has one whichever way it is worded.
export function sessionMessageNonce(outcome: SessionOutcome, sessionId: string): string {
  const key = outcome === "failed" ? `session-failed:${sessionId}` : `session:${sessionId}`;
  return createHash("sha256").update(key).digest("hex").slice(0, 25);
}
