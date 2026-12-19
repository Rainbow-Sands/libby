import { aiRequestTimeoutSeconds, type AiTimeoutKind } from "@rainbot/db";
import { Agent } from "undici";

// fetch for requests to a model server: Node's own fetch, but with a
// dispatcher whose headers and body timeouts are Libby's (see
// aiRequestTimeoutSeconds) instead of undici's 5 minutes. Streaming alone
// would not be enough: a local server sends nothing while it loads a model or
// reads a long prompt, which can outlast either timeout before the first
// token, and a transcription is one request with no stream at all. Passing the
// dispatcher through each provider's fetch works the same for every AI SDK
// provider and for the plain fetch calls (transcription, and any later job
// that calls a model server, such as diarization), and leaves every other
// fetch in the process on the defaults. The connect timeout stays at
// undici's 10 seconds: a server that cannot be connected to is an outage.

const agents = new Map<number, Agent>();

function agentFor(timeoutMs: number): Agent {
  let agent = agents.get(timeoutMs);
  if (!agent) {
    agent = new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
    agents.set(timeoutMs, agent);
  }
  return agent;
}

// Node's fetch takes an undici dispatcher as an extra init field, which the
// DOM RequestInit type does not know about.
type DispatcherInit = RequestInit & { dispatcher?: Agent };

// A fetch whose headers and body timeouts are `timeoutMs`.
export function fetchWithTimeout(timeoutMs: number): typeof fetch {
  const dispatcher = agentFor(timeoutMs);
  return ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    fetch(input, { ...init, dispatcher } as DispatcherInit)) as typeof fetch;
}

// The fetch for AI requests of the given kind, with its configured timeout.
export function aiFetch(kind: AiTimeoutKind = "background"): typeof fetch {
  return fetchWithTimeout(aiRequestTimeoutSeconds(kind) * 1000);
}

// The code of responseTimeoutError, for requests made without fetch.
const RESPONSE_TIMEOUT = "LIBBY_RESPONSE_TIMEOUT";

// undici's codes for a server that was connected to but did not answer in
// time: no headers, or a gap in the body, longer than the timeouts above.
// Requests made with node:http (speaker detection) report the same with
// responseTimeoutError.
const SLOW_RESPONSE_CODES = new Set([
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  RESPONSE_TIMEOUT,
]);

// The error for a node:http request whose connection sat idle longer than its
// timeout, which isSlowResponse recognizes like undici's.
export function responseTimeoutError(message: string): Error {
  return Object.assign(new Error(message), { code: RESPONSE_TIMEOUT });
}

// True when the server had answered (sent its headers) before it went quiet:
// undici's body timeout.
export function answeredThenStalled(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 6; depth++) {
    if ((current as { code?: unknown }).code === "UND_ERR_BODY_TIMEOUT") return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

// True when a request failed because the server was slow to answer, not
// because it could not be reached (a connect timeout is an outage; see
// reachability.ts) or the job aborted it.
export function isSlowResponse(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 6; depth++) {
    if (current instanceof Error && current.name === "AbortError") return false;
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && SLOW_RESPONSE_CODES.has(code)) return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}
