// Whether a failed AI request means the provider is down, as opposed to busy
// (429, a 500 from one bad request) or refusing this request (any other 4xx).

// 502 Bad Gateway, 503 Service Unavailable and 504 Gateway Timeout come from a
// server, or a proxy in front of it, that cannot serve anything right now.
// 521-524 are the same from Cloudflare (origin down, unreachable or timing
// out). 500 is left out: whisper.cpp and llama.cpp answer 500 for a request
// they choke on while serving others fine.
export const OUTAGE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504, 521, 522, 523, 524]);

// Errors that mean no connection could be made at all. A connection that
// drops mid-request (ECONNRESET, EPIPE, undici's "other side closed") is not
// one: a clip or prompt that crashes the server would otherwise be held
// forever instead of spending its attempts. Nor is a slow response (undici's
// headers or body timeout): a busy local GPU can take minutes over a long
// clip while answering everything else. That is held as slow instead
// (isSlowResponse in http.ts).
const CONNECTION_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETUNREACH",
  "ENETDOWN",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function errorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

// True when fetch could not connect to the server: refused, unresolvable,
// unroutable, or no connection within the connect timeout.
// Aborts (a job's own signal or timeout) are never outages.
export function isConnectionFailure(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 6; depth++) {
    if (
      current instanceof Error &&
      (current.name === "AbortError" || current.name === "TimeoutError")
    ) {
      return false;
    }
    const code = errorCode(current);
    if (code && CONNECTION_ERROR_CODES.has(code)) return true;
    // AggregateError from happy eyeballs (IPv4 and IPv6 both refused).
    if (current instanceof AggregateError && current.errors.some(isConnectionFailure)) return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}
