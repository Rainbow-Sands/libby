// How the worker treats a failed transcription request. A clip that fails
// unrecoverably is dropped from the session, so only statuses that resending
// the same audio cannot fix are unrecoverable.

// 408 Request Timeout, 409 Conflict, 425 Too Early and 429 Too Many Requests
// describe the server's state, not the request, and succeed when repeated.
const RETRYABLE_CLIENT_STATUSES = new Set([408, 409, 425, 429]);

// Every other 4xx, 413 Content Too Large included, is about the request itself:
// the same file sent again gets the same answer. Anything else, such as a 5xx,
// is retried.
export function isRetryableTranscriptionStatus(status: number): boolean {
  if (status >= 400 && status < 500) return RETRYABLE_CLIENT_STATUSES.has(status);
  return true;
}
