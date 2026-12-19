import { OUTAGE_STATUSES } from "./ai/reachability.ts";

// How the worker treats a failed transcription request. A clip that fails
// unrecoverably is dropped from the session, so only statuses that resending
// the same audio cannot fix are unrecoverable. A response that says the AI
// settings are wrong is neither: no clip would transcribe, so the clips wait
// for an admin to fix the settings instead of being dropped one by one.

export type TranscriptionFailure =
  // Retried with the queue's backoff: the server may be loading or busy.
  | "retry"
  // About this clip: the same file sent again gets the same answer.
  | "unrecoverable"
  // The model or endpoint cannot transcribe audio: 501 Not Implemented, a 404
  // (no such model, or no /audio/transcriptions at that address), 405, or a
  // 400/422 whose body blames the model.
  | "unsupported"
  // The provider refuses Libby's key: 401 Unauthorized or 403 Forbidden.
  | "refused"
  // The server is down behind a gateway: 502, 503, 504 (and Cloudflare's
  // 521-524). The clip is held until a probe finds it answering.
  | "outage"
  // 429 Too Many Requests: the server is up but has no room. A lone 429 is
  // retried with the queue's backoff; a sustained one, or one with
  // Retry-After, holds the clip until the server has room (busy.ts).
  | "busy";

// 408 Request Timeout, 409 Conflict and 425 Too Early describe the server's
// state, not the request, and succeed when repeated.
const RETRYABLE_CLIENT_STATUSES = new Set([408, 409, 425]);

const UNSUPPORTED_STATUSES = new Set([404, 405, 501]);
const REFUSED_STATUSES = new Set([401, 403]);

// Error codes and wording OpenAI-compatible servers use when the model id is
// wrong or the model cannot transcribe, as opposed to a bad audio file. Only
// the error's own code and message are read, never other fields of the body
// (which may echo the model id next to an unrelated error).
const MODEL_ERROR_CODES = new Set(["model_not_found", "invalid_model", "unsupported_model"]);
const MODEL_ERROR_TEXT =
  /\bmodel\b[^.\n]{0,80}?\b(not found|does not exist|doesn't exist|does not support|doesn't support)\b|\b(unknown|invalid|unsupported) model\b/i;

function errorFields(body: string): { code: string | null; message: string } {
  try {
    const parsed = JSON.parse(body) as unknown;
    const error = parsed && typeof parsed === "object" && "error" in parsed ? parsed.error : parsed;
    if (typeof error === "string") return { code: null, message: error };
    if (error && typeof error === "object") {
      const { code, message, detail } = error as Record<string, unknown>;
      return {
        code: typeof code === "string" ? code : null,
        message: typeof message === "string" ? message : typeof detail === "string" ? detail : "",
      };
    }
    return { code: null, message: "" };
  } catch {
    return { code: null, message: body };
  }
}

function blamesModel(body: string): boolean {
  const { code, message } = errorFields(body);
  return (code !== null && MODEL_ERROR_CODES.has(code)) || MODEL_ERROR_TEXT.test(message);
}

export function classifyTranscriptionFailure(status: number, body = ""): TranscriptionFailure {
  if (OUTAGE_STATUSES.has(status)) return "outage";
  if (status === 429) return "busy";
  if (UNSUPPORTED_STATUSES.has(status)) return "unsupported";
  if (REFUSED_STATUSES.has(status)) return "refused";
  if (status >= 400 && status < 500) {
    if (RETRYABLE_CLIENT_STATUSES.has(status)) return "retry";
    // Every other 4xx, 413 Content Too Large included, is about the request
    // itself, unless the body says the model is the problem.
    if ((status === 400 || status === 422) && blamesModel(body)) return "unsupported";
    return "unrecoverable";
  }
  // Anything else, such as a 500, is retried.
  return "retry";
}
