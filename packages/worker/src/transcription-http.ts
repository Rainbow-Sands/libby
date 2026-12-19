// How the worker treats a failed transcription request. A clip that fails
// unrecoverably is dropped from the session, so only statuses that resending
// the same audio cannot fix are unrecoverable.

// 408 Request Timeout, 409 Conflict, 425 Too Early and 429 Too Many Requests
// describe the server's state, not the request, and succeed when repeated.
const RETRYABLE_CLIENT_STATUSES = new Set([408, 409, 425, 429]);

// The longest Retry-After the worker waits out in the job before throwing.
// Longer waits are left to pg-boss's retry backoff so a job never sits idle
// near its heartbeat interval.
export const MAX_RETRY_AFTER_MS = 30_000;

// Every other 4xx, 413 Content Too Large included, is about the request itself:
// the same file sent again gets the same answer.
export function isRetryableTranscriptionStatus(status: number): boolean {
  if (status >= 400 && status < 500) return RETRYABLE_CLIENT_STATUSES.has(status);
  return true;
}

// Milliseconds a Retry-After header asks the client to wait, capped at
// MAX_RETRY_AFTER_MS, or null when absent or unreadable. The header is either
// delay seconds or an HTTP date.
export function retryAfterMs(header: string | null, now: number = Date.now()): number | null {
  const value = header?.trim();
  if (!value) return null;
  let ms: number;
  if (/^\d+$/.test(value)) {
    ms = Number(value) * 1000;
  } else {
    // An HTTP date always names its weekday and month; this rejects "-5",
    // which Date.parse reads as a year.
    if (!/[a-z]/i.test(value)) return null;
    const at = Date.parse(value);
    if (Number.isNaN(at)) return null;
    ms = at - now;
  }
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

// Resolves after ms, or early when the job is aborted.
export function waitFor(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
